import {
  Duration,
  type MessageClaimingStore,
  type PartitionClaimingStore,
  type PolledMessage,
  type PollingOutboxLagStore,
} from '@chassisjs/hermes'
import { type Pool, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise'
import { inTransaction, MaxRowsPerStatement, OutboxTable, PartitionTable, retryOnLockWaitTimeout } from './sql.js'

type OutboxRow<Message> = RowDataPacket & {
  position: string | number
  partition_key: string
  message_id: string
  message_type: string
  attempts: number
  data: Message
}

type PollingStoreScope = {
  /** Only the messages of this consumer. */
  consumerName: string
  /** Only the messages of this partition. All the partitions of the consumer when not given. */
  partitionKey?: string
}

const Columns = '`position`, `partition_key`, `message_id`, `message_type`, `attempts`, `data`'

const microseconds = (duration: Duration) => Math.round(duration.ms * 1000)

/**
 * Finds the partitions with undelivered messages from `idx_hermes_outbox_pending_partitions` (`consumer_name`,
 * `delivered_at`, `partition_key`), a covering index, so it never reads the delivered messages. When a partition has
 * many undelivered messages, MySQL reads it with a skip scan (one index lookup per partition); otherwise it reads the
 * undelivered messages of the consumer and groups them. The `GROUP BY` names all the columns of the index, because
 * MySQL uses the skip scan only for a leftmost prefix of it. The index is forced: MySQL picked
 * `idx_hermes_outbox_pending` on some servers, which is not covering and reads every undelivered row.
 *
 * A recursive CTE with a correlated `MIN(partition_key) ... > previous` does not work here: MySQL does not use a range
 * on `partition_key` in it and scans all the undelivered messages for every partition.
 *
 * @param scope - The consumer and, optionally, the partition
 */
const pendingPartitionsQuery = ({ consumerName, partitionKey }: PollingStoreScope) => ({
  text: `SELECT m.\`partition_key\` FROM \`${OutboxTable}\` m FORCE INDEX (\`idx_hermes_outbox_pending_partitions\`)
    WHERE m.\`consumer_name\` = ?${partitionKey === undefined ? '' : ' AND m.`partition_key` = ?'}
      AND m.\`delivered_at\` IS NULL
    GROUP BY m.\`consumer_name\`, m.\`delivered_at\`, m.\`partition_key\``,
  params: partitionKey === undefined ? [consumerName] : [consumerName, partitionKey],
})

/**
 * Claims the free partitions whose first undelivered message is due, with `FOR UPDATE SKIP LOCKED`. It reads the first
 * undelivered message of every partition with `idx_hermes_outbox_partition`, forced: MySQL picked
 * `idx_hermes_outbox_pending` on some servers, which reads all the undelivered messages of the consumer for every
 * partition (4.6 s instead of 20 ms for 20,000 messages in 300 partitions).
 *
 * @param params - The consumer, optionally the partition, the instance that claims and the maximum number of partitions
 */
const claimPartitionsQuery = ({
  consumerName,
  partitionKey,
  owner,
  limit,
}: PollingStoreScope & { owner: string; limit: number }) => ({
  text: `SELECT p.\`partition_key\` FROM \`${PartitionTable}\` p
    WHERE p.\`consumer_name\` = ?${partitionKey === undefined ? '' : ' AND p.`partition_key` = ?'}
      AND (p.\`claimed_by\` = ? OR p.\`claimed_until\` IS NULL OR p.\`claimed_until\` < NOW(6))
      AND (
        SELECT m.\`next_attempt_at\` IS NULL OR m.\`next_attempt_at\` <= NOW(6)
        FROM \`${OutboxTable}\` m FORCE INDEX (\`idx_hermes_outbox_partition\`)
        WHERE m.\`consumer_name\` = p.\`consumer_name\`
          AND m.\`partition_key\` = p.\`partition_key\`
          AND m.\`delivered_at\` IS NULL
        ORDER BY m.\`position\`
        LIMIT 1
      )
    ORDER BY p.\`claimed_until\`
    LIMIT ?
    FOR UPDATE OF p SKIP LOCKED`,
  params: [...(partitionKey === undefined ? [consumerName] : [consumerName, partitionKey]), owner, limit] as unknown[],
})

/**
 * Creates the store of the `hermes_outbox` table for `createPollingOutbox` from `@chassisjs/hermes`. It works with
 * `usePartitionOrderingPolicy` and `useNoOrderingPolicy`.
 *
 * The claims use `SELECT ... FOR UPDATE SKIP LOCKED` (MySQL 8.0+), and all the times are computed with the clock of
 * MySQL. The claims run in `READ COMMITTED` transactions whatever the isolation level of the pool is, so that they do
 * not lock the gaps between the rows and do not block the inserts of the application. The other statements change the
 * rows of `hermes_outbox` by their primary key, which locks only those rows in `REPEATABLE READ` too. Still, use a
 * pool of {@link createPollingPool}, whose connections run in `READ COMMITTED`.
 *
 * `claimPartitions` first finds the partitions with undelivered messages (see {@link pendingPartitionsQuery}), so the
 * cost of a poll does not grow with the delivered messages. It adds the new ones to `hermes_outbox_partition` and
 * removes the free partitions without undelivered messages. Then it claims them ({@link claimPartitionsQuery}). It reads the messages with
 * plain `SELECT`s: in MySQL, a subquery of `INSERT ... SELECT` or `DELETE` locks the rows it reads, so it would wait
 * for the open transactions of the application. It does it before the claim, in other statements, so it does not hold
 * the locks of the partitions while it claims them. The next poll adds a removed partition again when it gets new
 * messages, so a message that commits during the removal is not lost. The statements change rows found by their
 * primary key (found first with a plain `SELECT` when needed): an `UPDATE` that scans a secondary index waits for the
 * rows that the application inserted and did not commit yet, even in `READ COMMITTED`.
 *
 * `markFailed` changes a message only when `owner` still has the claim of the message, or of its partition when the
 * message itself is not claimed (`usePartitionOrderingPolicy`).
 *
 * `markDelivered` and the renewals try again when they wait for a lock of a row too long (`innodb_lock_wait_timeout`
 * of {@link createPollingPool}).
 *
 * `markDelivered` does not check the claim on purpose: the message is already published, so it is delivered whoever
 * published it. Checking the claim would only leave a published message undelivered, to be published again.
 *
 * @param getPool - Returns the `mysql2` pool, preferably of {@link createPollingPool}
 * @param scope - The consumer and, optionally, the partition whose messages the store reads
 */
const createPollingStore = <Message>(
  getPool: () => Pool,
  scope: PollingStoreScope,
): MessageClaimingStore<Message> & PartitionClaimingStore<Message> & PollingOutboxLagStore => {
  const { consumerName, partitionKey } = scope
  const inScope = (alias: string) =>
    partitionKey === undefined
      ? { where: `${alias}.\`consumer_name\` = ?`, params: [consumerName] }
      : {
          where: `${alias}.\`consumer_name\` = ? AND ${alias}.\`partition_key\` = ?`,
          params: [consumerName, partitionKey],
        }
  const toMessage = (row: OutboxRow<Message>): PolledMessage<Message> => ({
    id: String(row.position),
    partitionKey: row.partition_key,
    messageId: row.message_id,
    messageType: row.message_type,
    attempts: row.attempts,
    message: row.data,
  })

  return {
    async markDelivered(message) {
      await retryOnLockWaitTimeout(() =>
        getPool().query(
          `UPDATE \`${OutboxTable}\`
         SET \`delivered_at\` = NOW(6), \`claimed_by\` = NULL, \`claimed_until\` = NULL
         WHERE \`position\` = ? AND \`delivered_at\` IS NULL`,
          [message.id],
        ),
      )
    },

    async markFailed(message, { retryAfter, owner }) {
      await getPool().query(
        `UPDATE \`${OutboxTable}\`
         SET \`attempts\` = \`attempts\` + 1,
             \`next_attempt_at\` = DATE_ADD(NOW(6), INTERVAL ? MICROSECOND),
             \`claimed_by\` = NULL,
             \`claimed_until\` = NULL
         WHERE \`position\` = ?
           AND \`delivered_at\` IS NULL
           AND (
             \`claimed_by\` = ?
             OR (
               \`claimed_by\` IS NULL
               AND EXISTS (
                 SELECT 1 FROM \`${PartitionTable}\` p
                 WHERE p.\`consumer_name\` = \`${OutboxTable}\`.\`consumer_name\`
                   AND p.\`partition_key\` = \`${OutboxTable}\`.\`partition_key\`
                   AND p.\`claimed_by\` = ?
               )
             )
           )`,
        [microseconds(retryAfter), message.id, owner, owner],
      )
    },

    async claimMessages({ owner, lease, limit }) {
      const { where, params } = inScope('m')

      return inTransaction(
        getPool(),
        async (connection) => {
          const [rows] = await connection.query<OutboxRow<Message>[]>(
            `SELECT ${Columns} FROM \`${OutboxTable}\` m
           WHERE ${where}
             AND m.\`delivered_at\` IS NULL
             AND (m.\`next_attempt_at\` IS NULL OR m.\`next_attempt_at\` <= NOW(6))
             AND (m.\`claimed_until\` IS NULL OR m.\`claimed_until\` < NOW(6))
           ORDER BY m.\`position\`
           LIMIT ?
           FOR UPDATE SKIP LOCKED`,
            [...params, limit],
          )

          if (rows.length) {
            await connection.query(
              `UPDATE \`${OutboxTable}\`
             SET \`claimed_by\` = ?, \`claimed_until\` = DATE_ADD(NOW(6), INTERVAL ? MICROSECOND)
             WHERE \`position\` IN (?)`,
              [owner, microseconds(lease), rows.map(({ position }) => position)],
            )
          }

          return rows.map(toMessage)
        },
        { readCommitted: true },
      )
    },

    async renewMessages({ owner, lease, messages }) {
      await retryOnLockWaitTimeout(() =>
        getPool().query(
          `UPDATE \`${OutboxTable}\`
         SET \`claimed_until\` = DATE_ADD(NOW(6), INTERVAL ? MICROSECOND)
         WHERE \`position\` IN (?) AND \`claimed_by\` = ? AND \`delivered_at\` IS NULL`,
          [microseconds(lease), messages.map(({ id }) => id), owner],
        ),
      )
    },

    async releaseMessages({ owner }) {
      const { where, params } = inScope('m')
      const [rows] = await getPool().query<RowDataPacket[]>(
        `SELECT m.\`position\` FROM \`${OutboxTable}\` m
         WHERE ${where} AND m.\`claimed_by\` = ? AND m.\`delivered_at\` IS NULL`,
        [...params, owner],
      )

      if (rows.length) {
        await getPool().query(
          `UPDATE \`${OutboxTable}\`
           SET \`claimed_by\` = NULL, \`claimed_until\` = NULL
           WHERE \`position\` IN (?) AND \`claimed_by\` = ? AND \`delivered_at\` IS NULL`,
          [rows.map(({ position }) => position), owner],
        )
      }
    },

    async claimPartitions({ owner, lease, limit }) {
      const pool = getPool()
      const { where: partitionWhere, params: partitionParams } = inScope('p')
      const pendingPartitions = pendingPartitionsQuery(scope)
      const [pending] = await pool.query<RowDataPacket[]>(pendingPartitions.text, pendingPartitions.params)
      const [registered] = await pool.query<RowDataPacket[]>(
        `SELECT p.\`partition_key\`, p.\`claimed_until\` IS NULL OR p.\`claimed_until\` < NOW(6) AS is_free
         FROM \`${PartitionTable}\` p
         WHERE ${partitionWhere}`,
        partitionParams,
      )
      const pendingKeys = new Set(pending.map((row) => String(row.partition_key)))
      const registeredKeys = new Set(registered.map((row) => String(row.partition_key)))
      const missing = [...pendingKeys].filter((key) => !registeredKeys.has(key)).sort()
      const empty = registered
        .filter((row) => Number(row.is_free) === 1 && !pendingKeys.has(String(row.partition_key)))
        .map((row) => String(row.partition_key))
        .sort()

      if (missing.length) {
        await pool.query(`INSERT IGNORE INTO \`${PartitionTable}\` (\`consumer_name\`, \`partition_key\`) VALUES ?`, [
          missing.map((key) => [consumerName, key]),
        ])
      }

      if (empty.length) {
        await pool.query(
          `DELETE FROM \`${PartitionTable}\`
           WHERE \`consumer_name\` = ?
             AND \`partition_key\` IN (?)
             AND (\`claimed_until\` IS NULL OR \`claimed_until\` < NOW(6))`,
          [consumerName, empty],
        )
      }

      return inTransaction(
        pool,
        async (connection) => {
          const { text, params } = claimPartitionsQuery({ ...scope, owner, limit })
          const [rows] = await connection.query<RowDataPacket[]>(text, params)
          const partitionKeys = rows.map((row) => String(row.partition_key))

          if (partitionKeys.length) {
            await connection.query(
              `UPDATE \`${PartitionTable}\`
             SET \`claimed_by\` = ?, \`claimed_until\` = DATE_ADD(NOW(6), INTERVAL ? MICROSECOND)
             WHERE \`consumer_name\` = ? AND \`partition_key\` IN (?)`,
              [owner, microseconds(lease), consumerName, partitionKeys],
            )
          }

          return partitionKeys
        },
        { readCommitted: true },
      )
    },

    async readPartition({ partitionKey, limit }) {
      const [rows] = await getPool().query<OutboxRow<Message>[]>(
        `SELECT ${Columns} FROM \`${OutboxTable}\`
         WHERE \`consumer_name\` = ? AND \`partition_key\` = ? AND \`delivered_at\` IS NULL
         ORDER BY \`position\`
         LIMIT ?`,
        [consumerName, partitionKey, limit],
      )

      return rows.map(toMessage)
    },

    async renewPartitions({ owner, lease, partitionKeys }) {
      const [result] = await retryOnLockWaitTimeout(() =>
        getPool().query<ResultSetHeader>(
          `UPDATE \`${PartitionTable}\`
         SET \`claimed_until\` = DATE_ADD(NOW(6), INTERVAL ? MICROSECOND)
         WHERE \`consumer_name\` = ? AND \`partition_key\` IN (?) AND \`claimed_by\` = ?`,
          [microseconds(lease), consumerName, partitionKeys, owner],
        ),
      )

      return result.affectedRows
    },

    async getLag({ countLimit }) {
      const pool = getPool()
      const { where, params } = inScope('m')
      const pendingPartitions = pendingPartitionsQuery(scope)
      const [[oldest], [[counted]], [[partitions]]] = await Promise.all([
        pool.query<RowDataPacket[]>(
          `SELECT TIMESTAMPDIFF(MICROSECOND, m.\`added_at\`, NOW(6)) AS age FROM \`${OutboxTable}\` m
           WHERE ${where} AND m.\`delivered_at\` IS NULL
           ORDER BY m.\`position\`
           LIMIT 1`,
          params,
        ),
        pool.query<RowDataPacket[]>(
          `SELECT COUNT(*) AS pending, COALESCE(SUM(t.\`attempts\` > 0), 0) AS failing
           FROM (
             SELECT m.\`attempts\` FROM \`${OutboxTable}\` m
             WHERE ${where} AND m.\`delivered_at\` IS NULL
             LIMIT ?
           ) t`,
          [...params, countLimit + 1],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT COUNT(*) AS partitions FROM (${pendingPartitions.text}) p`,
          pendingPartitions.params,
        ),
      ])
      const pending = Number(counted.pending)

      return {
        oldestPendingAge: oldest.length ? Duration.ofMiliseconds(Math.max(Number(oldest[0].age), 0) / 1000) : null,
        pending: Math.min(pending, countLimit),
        isPendingExact: pending <= countLimit,
        failing: Math.min(Number(counted.failing), countLimit),
        partitions: Number(partitions.partitions),
      }
    },

    async releasePartitions({ owner }) {
      const { where, params } = inScope('p')

      await getPool().query(
        `UPDATE \`${PartitionTable}\` p
         SET p.\`claimed_by\` = NULL, p.\`claimed_until\` = NULL
         WHERE ${where} AND p.\`claimed_by\` = ?`,
        [...params, owner],
      )
    },
  }
}

/**
 * Finds up to `limit` messages of the consumer (and of its partition, when it has one) delivered more than `olderThan`
 * ago, the oldest first, by a range of `idx_hermes_outbox_pending` (`consumer_name`, `delivered_at`, `position`), or of
 * `idx_hermes_outbox_partition` for a partition. Both cover the query, and the undelivered messages (`delivered_at`
 * `NULL`) are outside the range, so it reads only the messages it returns.
 *
 * @param params - The consumer, optionally the partition, the age and the maximum number of messages
 */
const deliveredMessagesQuery = ({
  consumerName,
  partitionKey,
  olderThan,
  limit,
}: PollingStoreScope & { olderThan: Duration; limit: number }) => ({
  text: `SELECT m.\`position\` FROM \`${OutboxTable}\` m FORCE INDEX (\`${
    partitionKey === undefined ? 'idx_hermes_outbox_pending' : 'idx_hermes_outbox_partition'
  }\`)
    WHERE m.\`consumer_name\` = ?${partitionKey === undefined ? '' : ' AND m.`partition_key` = ?'}
      AND m.\`delivered_at\` < DATE_SUB(NOW(6), INTERVAL ? MICROSECOND)
    ORDER BY m.\`delivered_at\`
    LIMIT ?`,
  params: [
    ...(partitionKey === undefined ? [consumerName] : [consumerName, partitionKey]),
    microseconds(olderThan),
    limit,
  ] as unknown[],
})

/**
 * Deletes the messages of the consumer (and of its partition, when it has one) delivered more than `olderThan` ago,
 * 1000 at a time: it finds them with a plain `SELECT` ({@link deliveredMessagesQuery}), which locks nothing, and
 * deletes them by their primary key in a `READ COMMITTED` transaction, whatever the isolation level of the pool, so it
 * never locks a gap or waits for the inserts of the application.
 *
 * @param pool - A `mysql2` pool
 * @param scope - The consumer and, optionally, the partition
 * @param olderThan - How long ago the messages were delivered, at least
 * @param signal - Stops between two batches when it aborts
 * @returns The number of deleted messages
 */
const deleteDeliveredMessages = async (
  pool: Pool,
  scope: PollingStoreScope,
  olderThan: Duration,
  signal?: AbortSignal,
) => {
  let deleted = 0

  while (!signal?.aborted) {
    const { text, params } = deliveredMessagesQuery({ ...scope, olderThan, limit: MaxRowsPerStatement })
    const [rows] = await pool.query<RowDataPacket[]>(text, params)

    if (rows.length) {
      // in READ COMMITTED: in REPEATABLE READ, rows deleted meanwhile by another instance would lock the gaps after them
      deleted += await retryOnLockWaitTimeout(() =>
        inTransaction(
          pool,
          async (connection) => {
            const [result] = await connection.query<ResultSetHeader>(
              `DELETE FROM \`${OutboxTable}\` WHERE \`position\` IN (?) AND \`delivered_at\` IS NOT NULL`,
              [rows.map(({ position }) => String(position))],
            )

            return result.affectedRows
          },
          { readCommitted: true },
        ),
      )
    }

    if (rows.length < MaxRowsPerStatement) {
      break
    }
  }

  return deleted
}

export {
  claimPartitionsQuery,
  createPollingStore,
  deleteDeliveredMessages,
  deliveredMessagesQuery,
  pendingPartitionsQuery,
  type PollingStoreScope,
}
