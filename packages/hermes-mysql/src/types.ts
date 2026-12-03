import { type Duration, type PollingOutboxLag, type PollingOutboxPoll, type RetryPolicy } from '@chassisjs/hermes'
import { type Pool, type PoolOptions } from 'mysql2/promise'

/**
 * A value that can be stored as JSON.
 */
type JSONValue =
  | null
  | string
  | number
  | boolean
  | Date // serialized as `string`
  | readonly JSONValue[]
  | { toJSON(): any }
  | {
      readonly [prop: string | number]: undefined | JSONValue | ((...args: any) => any)
    }

/**
 * Runs a SQL query with `?` placeholders.
 *
 * A connection of `mysql2` is a `QueryExecutor` as it is. Wrap the transactions of other libraries, e.g. Kysely:
 *
 * ```typescript
 * await db.transaction().execute(async (trx) => {
 *   await outbox.queue(message, {
 *     tx: { query: (text, params) => trx.executeQuery(CompiledQuery.raw(text, params)) },
 *   })
 * })
 * ```
 */
type QueryExecutor = {
  query(text: string, params: unknown[]): Promise<unknown>
}

/**
 * A transaction of the application that the messages are stored in: a `mysql2` connection with an open transaction,
 * or any {@link QueryExecutor}.
 */
type OutboxTransaction = QueryExecutor

/**
 * A message to store in the outbox.
 */
type MessageEnvelope<Message extends JSONValue> = {
  /** The unique identifier of the message, e.g. for the idempotency of its handlers (at most 250 characters). */
  messageId: string
  /** The type of the message (at most 250 characters). */
  messageType: string
  /** The payload of the message. */
  message: Message
}

/**
 * A message given to `publish`.
 */
type HermesMessageEnvelope<Message extends JSONValue> = {
  /** The auto-increment position of the message in the `hermes_outbox` table. */
  position: string
  /** The partition of the message. */
  partitionKey: string
  /** The unique identifier of the message. */
  messageId: string
  /** The type of the message. */
  messageType: string
  /** The number of failed attempts to publish the message (0 for the first one). */
  redeliveryCount: number
  /** The payload of the message. */
  message: Message
}

type PublishOptions = {
  /** The transaction of the application to store the messages in. Without it, the messages are stored at once. */
  tx?: OutboxTransaction
  /** The partition of the messages (at most 250 characters). @defaultValue the `partitionKey` of the consumer, or `'default'` */
  partitionKey?: string
}

type Stop = () => Promise<void>

type ConsumerCreationParams<Message extends JSONValue> = {
  /**
   * Returns the options of the `mysql2` pool that Hermes creates for itself.
   */
  getOptions: () => PoolOptions

  /**
   * Publishes a message, e.g. to a message broker. Throw to publish it again later.
   */
  publish: (message: HermesMessageEnvelope<Message>) => Promise<void> | void

  /**
   * The name of the consumer. Messages are stored for a consumer and published by the consumers of the same name.
   * At most 250 characters.
   */
  consumerName: string

  /**
   * Publish only the messages of this partition. All the partitions of the consumer when not given: the instances of
   * your application share them.
   */
  partitionKey?: string

  /**
   * How the messages are ordered and shared between many instances of the application.
   *
   * - `'partition'`: the messages of a partition are published one by one, in the order they were stored, by one
   *   instance at a time. A message that cannot be published stops its partition until it is published.
   * - `'none'`: the messages are published in any order, many instances share the messages of one partition, and a
   *   message that cannot be published does not stop other messages.
   *
   * @defaultValue `'partition'`
   */
  ordering?: 'partition' | 'none'

  /**
   * How long to wait between polls when there was nothing more to publish.
   *
   * @defaultValue `Duration.ofSeconds(1)`
   */
  pollInterval?: Duration

  /**
   * The maximum number of messages of a partition published per poll.
   *
   * @defaultValue `100`
   */
  batchSize?: number

  /**
   * The maximum number of partitions an instance publishes at the same time (`ordering: 'partition'`).
   *
   * @defaultValue `10`
   */
  maxPartitions?: number

  /**
   * How long a claim of a partition (or of a message) lasts. Another instance takes over the messages of an instance
   * that died after this time.
   *
   * @defaultValue `Duration.ofSeconds(30)`
   */
  lease?: Duration

  /**
   * How long to wait before publishing a failed message again.
   *
   * @defaultValue `useExponentialRetryPolicy()`: 1 second, doubled after every attempt, at most 1 minute
   */
  retry?: RetryPolicy

  /**
   * The maximum number of connections of the pool that Hermes polls with. It is apart from the pool of
   * {@link OutboxConsumer.getDbConnection}, so count both against `max_connections` of MySQL.
   *
   * @defaultValue `3`
   */
  pollingConnectionLimit?: number

  /**
   * Whether `start()` runs the migrations of the Hermes tables. Turn it off when you run {@link migrate} yourself,
   * e.g. in a deployment pipeline.
   *
   * @defaultValue `true`
   */
  migrate?: boolean

  /**
   * Called when a message cannot be published.
   */
  onFailedPublish?: (error: unknown) => void

  /**
   * Called when a query fails, e.g. when the database is not available.
   */
  onDbError?: (error: unknown) => void

  /**
   * Called after every poll that did not fail, also when there was nothing to publish, e.g. for the counters and
   * histograms of a metrics library. An error it throws is ignored.
   */
  onPoll?: (poll: PollingOutboxPoll) => void

  /**
   * Deletes the messages delivered more than this long ago: when `start()` starts polling, and then
   * `deleteDeliveredAfter` after the previous run ended, so while the consumer runs, a delivered message stays about
   * twice as long (longer when a run fails, see `onDbError`). Without it, Hermes never deletes a message. See
   * {@link OutboxConsumer.deleteDelivered}.
   */
  deleteDeliveredAfter?: Duration
}

type OutboxConsumer<Message extends JSONValue> = {
  /**
   * Runs the migrations (unless `migrate` is `false`) and starts polling the outbox.
   *
   * @returns A function that stops polling, waits for the message being published, releases the claims and closes
   * the pool that Hermes polls with. It does not close the pool of {@link getDbConnection}.
   */
  start(): Promise<Stop>

  /**
   * Stores one or many messages in the outbox, all or none.
   *
   * Pass `tx` to store them in the transaction of your application, so that they are stored only when it commits.
   */
  queue(message: MessageEnvelope<Message> | MessageEnvelope<Message>[], options?: PublishOptions): Promise<void>

  /**
   * Returns the pool that `queue()` uses without `tx`. It is created on the first call and stays open after `stop()`,
   * so the application can keep using it; close it with `end()` when the application shuts down. Hermes polls with
   * another pool.
   */
  getDbConnection(): Pool

  /**
   * Reads how far the consumer is behind: the age of its oldest undelivered message (by the clock of MySQL), the number
   * of undelivered messages (counted up to `countLimit`), how many of them failed, and the number of partitions with
   * undelivered messages. It reads the messages of `partitionKey` only when the consumer has one.
   *
   * It is the same for every instance of the consumer, so aggregate it with `max`. It does not need `start()` and
   * uses the pool of {@link getDbConnection}. The age is of the undelivered message with the lowest position.
   *
   * @param options.countLimit - Count at most this many undelivered messages (default: `10000`)
   */
  getLag(options?: { countLimit?: number }): Promise<PollingOutboxLag>

  /**
   * Deletes the messages of the consumer delivered more than `olderThan` ago (of `partitionKey` only, when the consumer
   * has one), 1000 at a time, by their primary keys in `READ COMMITTED` transactions, so it never blocks the inserts of
   * the application. The
   * undelivered messages stay, however old. It does not need `start()` and uses the pool of {@link getDbConnection},
   * e.g. for a scheduled job; `deleteDeliveredAfter` runs it while the consumer polls.
   *
   * @param options.olderThan - How long ago the messages were delivered, at least
   * @returns The number of deleted messages
   */
  deleteDelivered(options: { olderThan: Duration }): Promise<number>
}

export type {
  ConsumerCreationParams,
  HermesMessageEnvelope,
  JSONValue,
  MessageEnvelope,
  OutboxConsumer,
  OutboxTransaction,
  PublishOptions,
  QueryExecutor,
  Stop,
}
