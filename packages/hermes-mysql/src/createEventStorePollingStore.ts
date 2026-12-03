import {
  assert,
  Duration,
  type PartitionClaimingStore,
  type PolledMessage,
  type RecordedEvent,
} from '@chassisjs/hermes'
import { type Pool, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise'
import {
  EventsTable,
  newEventsQuery,
  StartedMarker,
  streamsPageQuery,
  StreamsTable,
  streamsToCheckQuery,
  SubscriptionsTable,
} from './eventStoreSql.js'
import { toBigInt } from './projections.js'
import { inTransaction, MaxRowsPerStatement, retryOnLockWaitTimeout } from './sql.js'

type EventStorePollingStoreScope = {
  /** The consumer whose checkpoints and claims the store keeps. */
  consumerName: string
  /**
   * Where a consumer without checkpoints starts: at the first event of every stream, or after the last event of every
   * stream that exists when it starts for the first time. Streams created later are read from their first event.
   *
   * A single-stream projection started from the end still builds a new document from all the events of its stream.
   *
   * @defaultValue `'beginning'`
   */
  startFrom?: 'beginning' | 'end'
  /**
   * How long a poll waits for a missing `global_position` of `hermes_events`: the position of an append that has not
   * committed yet (or was rolled back). Set it longer than the longest transaction that appends. An append that
   * commits later is still found, by the pass over all the streams that follows `gapTimeout` after the start of the
   * store or after it lost track of some missing positions, or by the slow pass that goes on all the time.
   *
   * @defaultValue 5 minutes
   */
  gapTimeout?: Duration
  /**
   * The most streams with events to process that a store keeps in memory to check. While it has more, a poll reads
   * only one page of new events and one page of the pass over all the streams, and with ten times more none; nothing
   * is lost, they are read later. The streams that wait for a retry or are claimed by another instance are kept apart
   * and do not count.
   *
   * @defaultValue `10000`
   */
  maxPendingStreams?: number
}

type EventStorePollingStore = PartitionClaimingStore<RecordedEvent> & {
  /** Prepares the checkpoints of a new consumer (`startFrom`). Call it before polling. */
  initialize(): Promise<void>
}

const microseconds = (duration: Duration) => Math.round(duration.ms * 1000)

/**
 * The most streams a store keeps that wait for a retry or for the claim of another instance to expire. The streams
 * over it are left to the pass over all the streams that follows `gapTimeout` later.
 */
const MaxWaitingStreams = 100 * MaxRowsPerStatement
/**
 * The most missing positions a store waits for (one lookup of 1000 positions per poll). It keeps the newest ones; the
 * older ones are left to the pass over all the streams that follows `gapTimeout` later.
 */
const MaxGaps = MaxRowsPerStatement
/** The most pages of new events a poll reads, so that a poll after a long stop stays short. */
const MaxPagesPerPoll = 10

/**
 * Creates the store of the event store for `createPollingOutbox` with `usePartitionOrderingPolicy`: a partition is a
 * stream, so the events of a stream are published one by one, in their order, by one instance at a time.
 *
 * Every consumer has one row per stream in `hermes_subscriptions`, which keeps both its checkpoint (the version of
 * the stream it processed) and its claim (`owner`, `lease_until`), and the retry of a failed event (`attempts`,
 * `retry_at`). It never locks `hermes_streams`, so it does not block appends.
 *
 * A poll costs what changed, not the number of streams. It finds the streams to check in three ways:
 * - the new events, by a range of the primary key of `hermes_events` (`global_position`) after the last one it read.
 *   A missing position is an append that has not committed yet (positions are taken when the statement runs, not when
 *   the transaction commits), so the poll looks it up again until it shows up or `gapTimeout` passes;
 * - a pass over all the streams in the order of their ids, whole on the first poll and again `gapTimeout` later (for
 *   the appends that were open when the store started, or when it lost track of some missing positions), and else one
 *   page of 1000 streams per poll, so that a stream missed above (e.g. after a longer transaction) is found eventually;
 * - the streams it found before and that still have events to process. It keeps them in memory until they are
 *   processed, whoever processes them. The ones that wait for a retry or for the claim of another instance to expire
 *   are kept apart, and checked again only when their time comes.
 *
 * It checks those streams by their primary keys, registers the new ones in `hermes_subscriptions`, and claims the
 * changed ones with `FOR UPDATE SKIP LOCKED`. The streams it claimed in the previous poll and does not claim again are
 * released at once, so `owner` and `lease_until` are set only while a stream is processed.
 *
 * The version of a stream changes in the same transaction as its events, so a consumer sees a version only together
 * with all the events up to it: an append that commits after a later one is not skipped.
 *
 * While it has `maxPendingStreams` streams to check, a poll reads only one page of new events and one page of the pass
 * over all the streams, so that the other streams still get their turn; with ten times more, none. A stream claimed by
 * another instance is checked again when that claim expires (at most `lease`), or at once when it gets new events.
 * The times are measured with the monotonic clock of the process (`performance.now()`).
 *
 * With `auto_increment_increment` above 1 (e.g. Group Replication in multi-primary mode), most positions are never
 * used. With more than 1000 of them missing within `gapTimeout`, the store drops some and reads all the streams again
 * every `gapTimeout`; with fewer, an append that commits after its position expired is found by the slow pass.
 *
 * @param getPool - Returns the pool, preferably of `createPollingPool` (`READ COMMITTED`)
 * @param scope - The consumer
 */
const createEventStorePollingStore = (
  getPool: () => Pool,
  scope: EventStorePollingStoreScope,
): EventStorePollingStore => {
  const { consumerName } = scope
  const gapTimeout = scope.gapTimeout ?? Duration.ofMinutes(5)
  const maxPendingStreams = scope.maxPendingStreams ?? 10 * MaxRowsPerStatement
  const clock = () => performance.now()

  assert(gapTimeout.ms >= 0, '`gapTimeout` cannot be negative.')
  assert(
    Number.isInteger(maxPendingStreams) && maxPendingStreams >= 1,
    '`maxPendingStreams` has to be a positive integer.',
  )
  // The streams to check, in the order they were found. A stream it claims goes to the end.
  const pending = new Set<string>()
  // The streams that wait for a retry or for the claim of another instance to expire (`lease`), with the time to check
  // them again.
  const waiting = new Map<string, { at: number; lease: boolean }>()
  // The missing positions up to `readUpTo`, with the time they were found missing.
  const gaps = new Map<bigint, number>()
  let readUpTo: bigint | undefined
  // Where the pass over all the streams goes on. It runs page after page until it reaches the end the first time.
  let sweepAfter = ''
  let sweepingAll = true
  // Whether another whole pass starts when the running one ends.
  let passAgain = false
  // When the next whole pass starts: it finds the streams of the appends the store could not wait for.
  let wholePassAt: number | undefined
  let lostAt: number | undefined
  let claimed: string[] = []

  const lostTrack = (now: number) => {
    lostAt = now
    wholePassAt ??= now + gapTimeout.ms
  }

  // A stream that waits for a retry stays aside; one that waits for the claim of another instance is checked again,
  // because that instance may have released it.
  const found = (streamId: string) => {
    const wait = waiting.get(streamId)

    if (wait?.lease) {
      waiting.delete(streamId)
    }

    if (!wait || wait.lease) {
      pending.add(streamId)
    }
  }

  // Keeps the newest missing positions: the oldest ones are the likeliest to be rolled back for good.
  const addGaps = (after: bigint, before: bigint, now: number) => {
    let from = after + 1n

    if (before - from > BigInt(MaxGaps)) {
      from = before - BigInt(MaxGaps)
      lostTrack(now)
    }

    for (let position = from; position < before; position++) {
      if (gaps.size >= MaxGaps) {
        gaps.delete(gaps.keys().next().value!)
        lostTrack(now)
      }

      gaps.set(position, now)
    }
  }

  const startReading = async (pool: Pool) => {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT \`global_position\` FROM \`${EventsTable}\` ORDER BY \`global_position\` DESC LIMIT ?`,
      [MaxRowsPerStatement],
    )
    const positions = rows.map((row) => BigInt(String(row.global_position))).reverse()
    const now = clock()

    positions.forEach((position, i) => i > 0 && addGaps(positions[i - 1], position, now))
    readUpTo = positions.length ? positions[positions.length - 1] : 0n
    // the appends still open now may hold positions before these
    lostTrack(now)
  }

  const readGaps = async (pool: Pool) => {
    const now = clock()

    for (const [position, since] of gaps) {
      if (now - since > gapTimeout.ms) {
        gaps.delete(position)
      }
    }

    const missing = [...gaps.keys()]

    for (let i = 0; i < missing.length; i += MaxRowsPerStatement) {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT \`global_position\`, \`stream_id\` FROM \`${EventsTable}\` WHERE \`global_position\` IN (?)`,
        [missing.slice(i, i + MaxRowsPerStatement)],
      )

      for (const row of rows) {
        gaps.delete(BigInt(String(row.global_position)))
        found(String(row.stream_id))
      }
    }
  }

  const readNewEvents = async (pool: Pool) => {
    for (let page = 0; readUpTo !== undefined && page < MaxPagesPerPoll; page++) {
      if (pending.size >= (page === 0 ? 10 * maxPendingStreams : maxPendingStreams)) {
        return
      }

      const { text, params } = newEventsQuery({ after: String(readUpTo), limit: MaxRowsPerStatement })
      const [rows] = await pool.query<RowDataPacket[]>(text, params)
      const now = clock()

      for (const row of rows) {
        const position = BigInt(String(row.global_position))

        addGaps(readUpTo, position, now)
        readUpTo = position
        found(String(row.stream_id))
      }

      if (rows.length < MaxRowsPerStatement) {
        return
      }
    }
  }

  const sweep = async (pool: Pool) => {
    const now = clock()

    if (wholePassAt !== undefined && now >= wholePassAt) {
      // a position or a stream dropped during the last `gapTimeout` may still commit after this pass
      wholePassAt = lostAt !== undefined && lostAt + gapTimeout.ms > now ? lostAt + gapTimeout.ms : undefined

      // a running whole pass goes on, so that its last streams are reached; another one follows it
      if (sweepingAll) {
        passAgain = true
      } else {
        sweepingAll = true
        sweepAfter = ''
      }
    }

    for (let page = 0; page === 0 || sweepingAll; page++) {
      if (pending.size >= (page === 0 ? 10 * maxPendingStreams : maxPendingStreams)) {
        return
      }

      const { text, params } = streamsPageQuery({ consumerName, after: sweepAfter, limit: MaxRowsPerStatement })
      const [rows] = await pool.query<RowDataPacket[]>(text, params)

      for (const row of rows) {
        if (Number(row.changed) === 1) {
          found(String(row.stream_id))
        }
      }

      if (rows.length < MaxRowsPerStatement) {
        sweepAfter = ''
        sweepingAll = passAgain
        passAgain = false

        return
      }

      sweepAfter = String(rows[rows.length - 1].stream_id)
    }
  }

  const wakeWaiting = () => {
    const now = clock()

    for (const [streamId, { at }] of waiting) {
      if (at <= now) {
        waiting.delete(streamId)
        pending.add(streamId)
      }
    }
  }

  // Checks the pending streams from the oldest, until it has `limit` streams to claim: registers the new ones, forgets
  // the processed ones, puts aside the ones that have to wait, and moves the ones to claim to the end, so that a busy
  // stream does not starve the others.
  const findChanged = async (pool: Pool, owner: string, limit: number) => {
    const toClaim: string[] = []
    const toCheck = [...pending]

    for (let i = 0; i < toCheck.length && toClaim.length < limit; i += MaxRowsPerStatement) {
      const chunk = toCheck.slice(i, i + MaxRowsPerStatement)
      const { text, params } = streamsToCheckQuery({ consumerName, owner, streamIds: chunk })
      const [rows] = await pool.query<RowDataPacket[]>(text, params)
      const byId = new Map(rows.map((row) => [String(row.stream_id), row]))
      const added = rows.filter((row) => Number(row.is_new) === 1).map((row) => String(row.stream_id))

      if (added.length) {
        await pool.query(`INSERT IGNORE INTO \`${SubscriptionsTable}\` (\`consumer_name\`, \`stream_id\`) VALUES ?`, [
          added.map((streamId) => [consumerName, streamId]),
        ])
      }

      const now = clock()

      for (const streamId of chunk) {
        const row = byId.get(streamId)
        const retryMs = row && Number(row.is_new) !== 1 ? Number(row.retry_wait_us) / 1000 : 0
        const leaseMs = row && Number(row.is_new) !== 1 ? Number(row.lease_wait_us) / 1000 : 0
        const waitMs = Math.max(retryMs, leaseMs)

        if (!row || Number(row.changed) !== 1) {
          pending.delete(streamId)
        } else if (waitMs > 0) {
          pending.delete(streamId)

          if (waiting.size < MaxWaitingStreams) {
            waiting.set(streamId, { at: now + waitMs, lease: leaseMs > retryMs })
          } else {
            lostTrack(now)
          }
        } else if (toClaim.length < limit) {
          toClaim.push(streamId)
          pending.delete(streamId)
          pending.add(streamId)
        }
      }
    }

    return toClaim
  }

  const release = async (pool: Pool, owner: string, streamIds: string[]) => {
    for (let i = 0; i < streamIds.length; i += MaxRowsPerStatement) {
      await retryOnLockWaitTimeout(() =>
        pool.query(
          `UPDATE \`${SubscriptionsTable}\`
           SET \`owner\` = NULL, \`lease_until\` = NULL
           WHERE \`consumer_name\` = ? AND \`stream_id\` IN (?) AND \`owner\` = ?`,
          [consumerName, streamIds.slice(i, i + MaxRowsPerStatement), owner],
        ),
      )
    }
  }

  return {
    async initialize() {
      if (scope.startFrom !== 'end') {
        return
      }

      const pool = getPool()
      const [started] = await pool.query<RowDataPacket[]>(
        `SELECT 1 FROM \`${SubscriptionsTable}\` WHERE \`consumer_name\` = ? AND \`stream_id\` = ?`,
        [consumerName, StartedMarker],
      )

      if (started.length) {
        return
      }

      // page through the streams by their primary key, so that a big event store does not land in memory at once
      for (let after = ''; ;) {
        const [streams] = await pool.query<RowDataPacket[]>(
          `SELECT \`stream_id\`, \`version\` FROM \`${StreamsTable}\`
           WHERE \`stream_id\` > ? ORDER BY \`stream_id\` LIMIT ?`,
          [after, MaxRowsPerStatement],
        )

        if (!streams.length) {
          break
        }

        await pool.query(
          `INSERT IGNORE INTO \`${SubscriptionsTable}\` (\`consumer_name\`, \`stream_id\`, \`version\`) VALUES ?`,
          [streams.map((row) => [consumerName, String(row.stream_id), String(row.version)])],
        )
        after = String(streams[streams.length - 1].stream_id)
      }

      await pool.query(
        `INSERT IGNORE INTO \`${SubscriptionsTable}\` (\`consumer_name\`, \`stream_id\`, \`version\`) VALUES (?, ?, 0)`,
        [consumerName, StartedMarker],
      )
    },

    async claimPartitions({ owner, lease, limit }) {
      const pool = getPool()

      if (readUpTo === undefined) {
        await startReading(pool)
      }

      wakeWaiting()
      await readGaps(pool)
      await readNewEvents(pool)
      await sweep(pool)

      const changed = await findChanged(pool, owner, limit)
      const streamIds = changed.length
        ? await inTransaction(
            pool,
            async (connection) => {
              const [rows] = await connection.query<RowDataPacket[]>(
                `SELECT \`stream_id\` FROM \`${SubscriptionsTable}\`
                 WHERE \`consumer_name\` = ? AND \`stream_id\` IN (?)
                   AND (\`owner\` = ? OR \`lease_until\` IS NULL OR \`lease_until\` < NOW(6))
                   AND (\`retry_at\` IS NULL OR \`retry_at\` <= NOW(6))
                 FOR UPDATE SKIP LOCKED`,
                [consumerName, changed, owner],
              )
              const claimable = rows.map((row) => String(row.stream_id))

              if (claimable.length) {
                await connection.query(
                  `UPDATE \`${SubscriptionsTable}\`
                   SET \`owner\` = ?, \`lease_until\` = DATE_ADD(NOW(6), INTERVAL ? MICROSECOND)
                   WHERE \`consumer_name\` = ? AND \`stream_id\` IN (?)`,
                  [owner, microseconds(lease), consumerName, claimable],
                )
              }

              return claimable
            },
            { readCommitted: true },
          )
        : []
      const previous = claimed

      // until the release succeeds, `stop()` releases both
      claimed = [...new Set([...previous, ...streamIds])]
      await release(
        pool,
        owner,
        previous.filter((streamId) => !streamIds.includes(streamId)),
      )
      claimed = streamIds

      return streamIds
    },

    async readPartition({ partitionKey: streamId, limit }) {
      const pool = getPool()
      const [[subscription]] = await pool.query<RowDataPacket[]>(
        `SELECT \`version\`, \`attempts\` FROM \`${SubscriptionsTable}\` WHERE \`consumer_name\` = ? AND \`stream_id\` = ?`,
        [consumerName, streamId],
      )
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT \`stream_position\`, \`event_id\`, \`type\`, \`data\`, \`metadata\`, \`recorded_at\`
         FROM \`${EventsTable}\`
         WHERE \`stream_id\` = ? AND \`stream_position\` > ?
         ORDER BY \`stream_position\`
         LIMIT ?`,
        [streamId, subscription ? String(subscription.version) : '0', limit],
      )

      return rows.map((row, i): PolledMessage<RecordedEvent> => ({
        id: String(row.stream_position),
        partitionKey: streamId,
        messageId: String(row.event_id),
        messageType: String(row.type),
        attempts: i === 0 && subscription ? Number(subscription.attempts) : 0,
        message: {
          type: row.type,
          data: row.data,
          metadata: row.metadata ?? {},
          streamId,
          streamPosition: toBigInt(row.stream_position),
          eventId: String(row.event_id),
          recordedAt: row.recorded_at,
        },
      }))
    },

    // No check of the claim, on purpose: the event is already published, whoever published it, and `GREATEST` never
    // moves the checkpoint back, so a late call of an instance that lost its claim is harmless.
    async markDelivered(message) {
      await retryOnLockWaitTimeout(() =>
        getPool().query(
          `UPDATE \`${SubscriptionsTable}\`
           SET \`attempts\` = IF(\`version\` < CAST(? AS UNSIGNED), 0, \`attempts\`),
               \`retry_at\` = IF(\`version\` < CAST(? AS UNSIGNED), NULL, \`retry_at\`),
               \`version\` = GREATEST(\`version\`, CAST(? AS UNSIGNED))
           WHERE \`consumer_name\` = ? AND \`stream_id\` = ?`,
          [message.id, message.id, message.id, consumerName, message.partitionKey],
        ),
      )
    },

    async markFailed(message, { retryAfter, owner }) {
      await getPool().query(
        `UPDATE \`${SubscriptionsTable}\`
         SET \`attempts\` = \`attempts\` + 1,
             \`retry_at\` = DATE_ADD(NOW(6), INTERVAL ? MICROSECOND),
             \`owner\` = NULL,
             \`lease_until\` = NULL
         WHERE \`consumer_name\` = ? AND \`stream_id\` = ? AND \`owner\` = ? AND \`version\` < CAST(? AS UNSIGNED)`,
        [microseconds(retryAfter), consumerName, message.partitionKey, owner, message.id],
      )
    },

    async renewPartitions({ owner, lease, partitionKeys }) {
      const [result] = await retryOnLockWaitTimeout(() =>
        getPool().query<ResultSetHeader>(
          `UPDATE \`${SubscriptionsTable}\`
           SET \`lease_until\` = DATE_ADD(NOW(6), INTERVAL ? MICROSECOND)
           WHERE \`consumer_name\` = ? AND \`stream_id\` IN (?) AND \`owner\` = ?`,
          [microseconds(lease), consumerName, partitionKeys, owner],
        ),
      )

      return result.affectedRows
    },

    async releasePartitions({ owner }) {
      const streamIds = claimed

      claimed = []
      await release(getPool(), owner, streamIds)
    },
  }
}

export { createEventStorePollingStore, type EventStorePollingStore, type EventStorePollingStoreScope }
