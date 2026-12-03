import { assert, createPollingOutbox, useNoOrderingPolicy, usePartitionOrderingPolicy } from '@chassisjs/hermes'
import { createPool, type Pool } from 'mysql2/promise'
import { setTimeout } from 'node:timers/promises'
import { createPollingStore, deleteDeliveredMessages } from './createPollingStore.js'
import { migrate } from './migrate.js'
import { createPollingPool, insertRowsAtomically, OutboxTable } from './sql.js'
import { type ConsumerCreationParams, type JSONValue, type OutboxConsumer } from './types.js'

/**
 * Creates an outbox for MySQL 8.0+ (and Aurora MySQL 3).
 *
 * The application stores messages in the `hermes_outbox` table in its own transactions (`queue`), and the consumer
 * polls the table and publishes them. It does not keep a position like "the last published position", so a message is
 * not skipped when its transaction commits after a transaction with a greater `AUTO_INCREMENT` position.
 *
 * Many instances of the application can run the consumer. By default (`ordering: 'partition'`), every partition is
 * published by one instance at a time, in the order of the positions, and the instances share the partitions.
 *
 * Delivery is at-least-once, so make the handlers of the messages idempotent, e.g. with the `messageId`.
 *
 * `start()` polls with its own small pool ({@link createPollingPool}), which runs in `READ COMMITTED`, and `stop()`
 * closes it. `queue()` without `tx` and `getDbConnection()` create another pool on their first use. `stop()` does not
 * close it, because the application may still use it, so close it with `getDbConnection().end()`, or the open
 * connections keep the process running. `queue()` with `tx` does not create it.
 *
 * @template Message - The type of the messages
 *
 * @example
 * ```typescript
 * import { createOutboxConsumer } from '@chassisjs/hermes-mysql'
 *
 * const outbox = createOutboxConsumer<DomainEvent>({
 *   getOptions: () => ({ host: 'localhost', port: 3306, user: 'app', password: 'secret', database: 'app' }),
 *   publish: async (envelope) => {
 *     await broker.publish(envelope.messageType, envelope.message)
 *   },
 *   consumerName: 'app',
 * })
 *
 * const stop = await outbox.start()
 *
 * const connection = await pool.getConnection()
 * await connection.beginTransaction()
 * await connection.query('INSERT INTO patient (id) VALUES (?)', [patientId])
 * await outbox.queue(
 *   { messageId: patientId, messageType: 'PatientRegistered', message: { patientId } },
 *   { tx: connection, partitionKey: tenantId },
 * )
 * await connection.commit()
 * ```
 */
const DefaultLagCountLimit = 10_000
/** The longest delay of a timer of Node; a longer one fires at once. */
const MaxTimerDelayMs = 2 ** 31 - 1

/** Waits `ms`, also longer than a timer of Node can, until `signal` aborts. */
const wait = async (ms: number, signal: AbortSignal) => {
  for (let left = ms; left > 0 && !signal.aborted; left -= MaxTimerDelayMs) {
    await setTimeout(Math.min(left, MaxTimerDelayMs), undefined, { signal }).catch(() => {})
  }
}

const createOutboxConsumer = <Message extends JSONValue>(
  params: ConsumerCreationParams<Message>,
): OutboxConsumer<Message> => {
  const { consumerName, partitionKey, deleteDeliveredAfter } = params
  let pool: Pool | null = null
  let isStarted = false
  const getPool = () => {
    pool ??= createPool({ ...params.getOptions(), supportBigNumbers: true, bigNumberStrings: true })

    return pool
  }

  return {
    async start() {
      assert(!isStarted, 'The outbox consumer is already started.')
      assert(
        deleteDeliveredAfter === undefined || deleteDeliveredAfter.ms > 0,
        '`deleteDeliveredAfter` has to be positive.',
      )

      const pollingPool = createPollingPool(params.getOptions(), params.pollingConnectionLimit)
      let stopPolling: () => Promise<void>

      isStarted = true

      try {
        const store = createPollingStore<Message>(() => pollingPool, { consumerName, partitionKey })
        const pollingOutbox = createPollingOutbox<Message>({
          policy:
            params.ordering === 'none'
              ? useNoOrderingPolicy(store)
              : usePartitionOrderingPolicy(store, { maxPartitions: params.maxPartitions }),
          publish: async (message) => {
            await params.publish({
              position: String(message.id),
              partitionKey: message.partitionKey,
              messageId: message.messageId,
              messageType: message.messageType,
              redeliveryCount: message.attempts,
              message: message.message,
            })
          },
          pollInterval: params.pollInterval,
          batchSize: params.batchSize,
          lease: params.lease,
          retry: params.retry,
          onFailedPublish: params.onFailedPublish,
          onDbError: params.onDbError,
          onPoll: params.onPoll,
        })

        if (params.migrate !== false) {
          await migrate(pollingPool)
        }

        stopPolling = pollingOutbox.start()
      } catch (error) {
        isStarted = false
        await pollingPool.end().catch(() => {})

        throw error
      }

      const deleting = new AbortController()
      const deletingLoop = (async () => {
        while (deleteDeliveredAfter && !deleting.signal.aborted) {
          try {
            await deleteDeliveredMessages(
              pollingPool,
              { consumerName, partitionKey },
              deleteDeliveredAfter,
              deleting.signal,
            )
          } catch (error) {
            try {
              params.onDbError?.(error)
            } catch {
              // an error of the handler of the application does not stop deleting
            }
          }

          await wait(deleteDeliveredAfter.ms, deleting.signal)
        }
      })()
      let stopping: Promise<void> | undefined

      return () => {
        stopping ??= (async () => {
          try {
            deleting.abort()
            await deletingLoop
            await stopPolling()
            await pollingPool.end()
          } finally {
            isStarted = false
          }
        })()

        return stopping
      }
    },

    async queue(message, options) {
      const messages = Array.isArray(message) ? message : [message]

      await insertRowsAtomically(
        getPool,
        options?.tx,
        OutboxTable,
        [
          { name: 'consumer_name' },
          { name: 'partition_key' },
          { name: 'message_id' },
          { name: 'message_type' },
          { name: 'data', placeholder: 'CAST(? AS JSON)' },
        ],
        messages.map((m) => [
          consumerName,
          options?.partitionKey || partitionKey || 'default',
          m.messageId,
          m.messageType,
          JSON.stringify(m.message),
        ]),
      )
    },

    getDbConnection: getPool,

    async getLag(options) {
      const countLimit = options?.countLimit ?? DefaultLagCountLimit

      assert(Number.isInteger(countLimit) && countLimit >= 1, '`countLimit` has to be a positive integer.')

      return createPollingStore<Message>(getPool, { consumerName, partitionKey }).getLag({ countLimit })
    },

    async deleteDelivered({ olderThan }) {
      assert(olderThan.ms >= 0, '`olderThan` cannot be negative.')

      return deleteDeliveredMessages(getPool(), { consumerName, partitionKey }, olderThan)
    },
  }
}

export { createOutboxConsumer }
