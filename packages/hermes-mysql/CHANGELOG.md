# Change Log

All notable changes to this project will be documented in this file.
See [Conventional Commits](https://conventionalcommits.org) for commit guidelines.

# [1.0.0-alpha.32](https://github.com/chassisjs/hermes/compare/v1.0.0-alpha.31...v1.0.0-alpha.32) (2026-12-03)

### Features

- `deleteDeliveredAfter` of `createOutboxConsumer` deletes the messages delivered more than that long ago: when `start()` starts polling, and then `deleteDeliveredAfter` after the previous run ended (e.g. `Duration.ofHours(8)`), so while the consumer runs, a delivered message stays about twice as long. Without it, Hermes still never deletes a message.
- `outbox.deleteDelivered({ olderThan })` does the same once, e.g. in a scheduled job, without `start()`.
- Both delete 1000 messages at a time: they find them with a plain `SELECT` on `idx_hermes_outbox_pending` (`idx_hermes_outbox_partition` for a consumer with `partitionKey`), which locks nothing and reads only the messages to delete (0.4 ms per 1000 of 300,000 delivered messages), and delete them by their primary keys in `READ COMMITTED` transactions, so they never lock a gap or wait for the inserts of the application. Undelivered messages stay, however old.

# [1.0.0-alpha.31](https://github.com/chassisjs/hermes/compare/v1.0.0-alpha.30...v1.0.0-alpha.31) (2026-12-03)

### Performance Improvements

- A poll of the consumers of the event store (`createEventStoreConsumer`, `createProjectionConsumer`, `createReactionConsumer`) costs what changed, not the number of streams. Before, every poll read every stream (to register the new ones) and every subscription of the consumer (`changedStreamsQuery`), e.g. about 1 s for 395,000 streams even when nothing changed. Now it reads the new events by a range of `hermes_events.global_position`, checks their streams by their primary keys and keeps the unprocessed ones in memory until they are processed: 3 ms for that idle poll. No new index and no migration.
  - `global_position` is taken when an append runs, not when it commits, so a poll looks up a missing position again until it shows up or `gapTimeout` passes (a new option of the consumers, 5 minutes by default): set it longer than the longest transaction that appends.
  - The first poll of an instance reads all the streams once (0.9 s for 395,000 streams), and once more `gapTimeout` later, for the appends that were open when it started. It does so also `gapTimeout` after it had to stop waiting for some missing positions (more than 1000 at once). Every other poll reads 1000 more streams by their primary key, all of them in turn, so that an append that commits after `gapTimeout` is still found, later.
  - A stream that waits for a retry, or for the claim of another instance to expire, is checked again only when its time comes, and does not keep the poll from reading new events (up to 100,000 such streams per instance).
  - With `maxPendingStreams` or more streams to check (10,000; an option of `createEventStorePollingStore`), a poll still reads one page of new events and one page of the pass over all the streams, so that other streams get their turn; with ten times as many, it reads none until it catches up. A poll reads at most 10 pages of new events.
  - With `auto_increment_increment` above 1 (e.g. Group Replication in multi-primary mode), most positions are never used: with more than 1000 of them missing within `gapTimeout`, the store reads all the streams again every `gapTimeout`; with fewer, an append that commits after its position expired is found by the slow pass.
- A consumer of the event store releases the streams it processed (`owner` and `lease_until` back to `NULL`) at its next poll, and `stop()` releases only the streams of its last claim. Before, every stream a consumer ever processed kept its `owner`, and `stop()` read all the subscriptions of the consumer.
- The outbox claim (`claimPartitionsQuery`) reads the first undelivered message of every partition with `idx_hermes_outbox_partition`, forced. MySQL picked `idx_hermes_outbox_pending` on some servers, which reads all the undelivered messages of the consumer for every partition: 4.6 s per claim instead of 20 ms with 20,000 undelivered messages in 300 partitions, every poll, in a transaction that locks the partitions.
- `pendingPartitionsQuery` forces `idx_hermes_outbox_pending_partitions`, a covering index; on some servers MySQL picked `idx_hermes_outbox_pending`, which reads every undelivered row.
- `changedStreamsQuery` is deprecated: the consumers no longer use it.

# [1.0.0-alpha.30](https://github.com/chassisjs/hermes/compare/v1.0.0-alpha.29...v1.0.0-alpha.30) (2026-12-02)

### Bug Fixes

- `migrate` works on a database whose name is longer than 46 characters. The name of its lock (`hermes_migrations.<database>`) went over the 64 characters that MySQL allows for `GET_LOCK`, so the migration failed. A longer name now becomes its beginning and a hash of the whole of it, like the names of `createMutex`; a shorter one stays the same, so the instances of older versions still wait for the new ones.

# [1.0.0-alpha.29](https://github.com/chassisjs/hermes/compare/v1.0.0-alpha.28...v1.0.0-alpha.29) (2026-11-23)

### Features

- `getLag()` of the outbox consumer reads how far it is behind, also without `start()`: the age of its oldest undelivered message, the undelivered and failing messages (counted up to `countLimit`, 10 000 by default) and the partitions with undelivered messages. `onPoll` reports every poll. `createOutboxMetrics` records both with OpenTelemetry.
- Needs `@chassisjs/hermes` `~1.0.0-alpha.29` (`onPoll`, `PollingOutboxLag`).

# [1.0.0-alpha.28](https://github.com/chassisjs/hermes/compare/v1.0.0-alpha.27...v1.0.0-alpha.28) (2026-11-23)

### Bug Fixes

- `claimPartitions` finds the partitions with undelivered messages with a loose index scan of `idx_hermes_outbox_pending_partitions` (one index lookup per partition). The recursive CTE before it scanned all the undelivered messages for every partition in MySQL, e.g. 27 s for 28,000 messages in 1,800 partitions, so the outbox published almost nothing on a large backlog.
- Needs `@chassisjs/hermes` `~1.0.0-alpha.28`, which publishes after a claim that took more than two thirds of the lease.

# [1.0.0-alpha.27](https://github.com/chassisjs/hermes/compare/v1.0.0-alpha.26...v1.0.0-alpha.27) (2026-11-18)

### Features

- `createProjectionConsumer` takes `maxAttempts` and `onGiveUp`, like `createReactionConsumer`: the last failing attempt writes the event to `hermes_dead_letters` and skips it, in the transaction that moves the checkpoint, so an event whose `evolve` keeps failing no longer stops its stream forever. The documents never get the skipped event (a single-stream document records it as applied, so that its catch-up does not run it again; a document without a version first catches up on the events before it, and when one of those fails, the stream waits instead of losing its history), so rebuild the projection once the bug is fixed. `onGiveUp` can throw to keep the stream waiting. Without `maxAttempts`, a failing event is retried forever, as before.
- `onFailedPublish` of the consumers of the event store gets the message too: `message.message` is the event and `message.attempts` the number of its failed attempts before this one, e.g. to raise an alarm after a few attempts.

# [1.0.0-alpha.26](https://github.com/chassisjs/hermes/compare/v1.0.0-alpha.25...v1.0.0-alpha.26) (2026-11-10)

### Features

- The checkpoint of a projection or reaction consumer moves only forward, in the transaction of the event: when another instance handled the event meanwhile (e.g. it took over the stream after the lease expired), the transaction is rolled back and the event is not handled again. So the documents of a projection and the work a reaction does in `tx` are never done twice, without versions kept per document. The checkpoint is also read (without a lock) before the handler, so in most such cases the handler, with its work outside of `tx`, does not run at all. A stream without a checkpoint row (e.g. removed by hand while the consumer ran) fails the event, so it is retried instead of skipped.
- A table of a projection carries a comment with the name and the kind of its projection (`Hermes projection <name> (single-stream)` / `(multi-stream)`). Creating the tables fails when a table of that name exists with another comment: a table of the application, or the table of a projection that changed its kind.
- Event store migration 1 no longer creates `hermes_projections` and `hermes_projection_versions`, which migration 3 drops.

### BREAKING CHANGES

- The table of a projection is named after it, without a prefix: `projectionTable(projection)` (instead of `projectionTables(projection).documents`) returns e.g. `open_occurrences`. A name that is not lowercase `[a-z0-9_]` (up to 64 characters, not starting with `hermes_` and not ending in `__` and 8 hexadecimal digits) gets `__` and 8 characters of its SHA-256. Event store migration 4 drops the tables `hermes_projection_*` of `1.0.0-alpha.25` (only those with the comment of alpha.25) and the checkpoints of all the async projections (`projection:*`), so that their consumers build them again in the new tables, which are still empty then: a consumer runs the migrations before it polls. No rolling deploy across this version.
- A multi-stream projection (`ofId`) has no `_versions` table any more. Moving the checkpoint of its consumer back (e.g. to 0) applies the events again. To rebuild a projection, stop every instance of its consumer, and in one transaction empty its table and remove its checkpoints (`DELETE FROM hermes_subscriptions WHERE consumer_name = 'projection:<name>'`); a running instance would apply events between the two steps again.

# [1.0.0-alpha.25](https://github.com/chassisjs/hermes/compare/v1.0.0-alpha.24...v1.0.0-alpha.25) (2026-11-06)

### Features

- **Every projection has its own tables**, instead of the shared `hermes_projections` and `hermes_projection_versions`: `hermes_projection_<name>` for the documents (`id`, `data`, `created_at`, `updated_at`). A single-stream projection keeps the version of its stream in the same row (`version`), so one lock covers the document and its version, and a deleted document stays as a row with `data` `NULL`; a multi-stream projection (`ofId`) has `hermes_projection_<name>_versions` for the version of every stream that fed a document. Turning a single-stream projection into a multi-stream one needs a new name. `projectionTables(projection)` returns their names; a name that is not lowercase `[a-z0-9_]` (up to 37 characters, not ending in `_versions` or in `__` and 8 hexadecimal digits) gets `__` and 8 characters of its SHA-256, so that two projections never share a table.
- The tables are created when they are missing, with `CREATE TABLE IF NOT EXISTS` on a connection of their own (DDL commits, so never in a transaction), and never changed: `eventStore.init()` creates the tables of all the projections given to `createEventStore`, the first append creates those of the inline projections, `createProjectionConsumer` creates those of its projection on start (unless `migrate: false`), and `migrate(pool, { eventStore: true, projections })` creates them in a deployment pipeline. Call `init()` on start when you append in a transaction of the application (`tx`): a table created after that transaction began cannot be read in it (`ER_TABLE_DEF_CHANGED`).
- `readProjection` returns `null` when the tables of the projection do not exist yet.
- An append in a transaction of the application (`tx`) never creates tables: it throws when the tables of the inline projections are missing, with a hint to call `init()` on start. An append without `tx` creates them again after they were dropped.
- A single-stream inline projection gets every event of every stream, so it keeps a row for every stream (with `data` `NULL` when it has no handled events), and every append updates the version in that row; when a batch has no handled events, only the version is updated, without rewriting the JSON or `updated_at`. A handled event always writes the document, also when `evolve` changes the state in place.
- The consumer names `projection:*` and `reaction:*` are reserved for the consumers of projections and reactions: `createEventStoreConsumer` rejects them.

### BREAKING CHANGES

- **No rolling deploy across this version**: stop every instance of `1.0.0-alpha.22`–`24` that uses the event store before you deploy it. Once migration 3 runs, the old instances fail on every append with an inline projection, every `readProjection` (and so every `fromInlineProjection` command handler) and every async projection consumer.
- Event store migration 3 drops `hermes_projections` and `hermes_projection_versions` with their documents, and removes the checkpoints of the async projections (`projection:*`), so that their consumers build them again from the first event. A single-stream inline projection catches up on the next append to a stream; the documents of a multi-stream inline projection are not built again.

# [1.0.0-alpha.24](https://github.com/chassisjs/hermes/compare/v1.0.0-alpha.23...v1.0.0-alpha.24) (2026-11-05)

It needs `@chassisjs/hermes` `~1.0.0-alpha.24` (`defineHermesReaction`).

### Features

- `createReactionConsumer`: runs a reaction (`defineHermesReaction` / `reactOn` of `@chassisjs/hermes`) on the events it handles, one by one per stream, in their order, by one instance at a time. The handler and the checkpoint share one transaction (`READ COMMITTED`), so what the handler does in `tx`, e.g. an append to a stream of another module, is done once; work outside of `tx` is done at least once. A failing handler rolls back and is retried; the events after it in its stream wait. The events the reaction does not handle only move its checkpoint, without a transaction.
- Dead letters of reactions: with `maxAttempts`, the last failing attempt writes the event to `hermes_dead_letters` (consumer, stream, position, event id and type, attempts, error) and skips it, in the transaction that moves the checkpoint. `onGiveUp(event, error, { tx })` runs in that transaction too: return to go on with the next events, or throw to keep the stream waiting (nothing is written, and the handler is retried) until the bug is fixed. Without `maxAttempts`, a failing event is retried forever, as before.
- Event store migration 2 adds `hermes_dead_letters`.

# [1.0.0-alpha.23](https://github.com/chassisjs/hermes/compare/v1.0.0-alpha.22...v1.0.0-alpha.23) (2026-11-03)

`1.0.0-alpha.22` shipped the first version of the event store without an entry here; this section covers both. It needs `@chassisjs/hermes` `~1.0.0-alpha.23`.

### Features

- **Event store**, opt-in: `migrate(pool, { eventStore: true })` adds `hermes_streams`, `hermes_events`, `hermes_subscriptions`, `hermes_projections` and `hermes_projection_versions`, on their own track of migrations (`hermes_event_store_migrations`). An application that uses only the outbox gets none of them.
- `createEventStore(pool, { projections })`: an append locks its stream, checks the expected version, stores the events and updates the inline projections in one transaction: its own, or the one of the application (`tx`), inside a savepoint, so a rejected append leaves nothing and the transaction stays usable.
- `fromInlineProjection`: a state-stored decider reads its state from the document of a single-stream inline projection.
- `createEventStoreConsumer` (e.g. a relay to a message broker) and `createProjectionConsumer` (async projections), on the polling outbox: one instance publishes a stream at a time, in order, and the checkpoint and the claim of every stream live in `hermes_subscriptions`. `startFrom: 'end'` starts a new consumer after the existing events; a single-stream projection started from the end still builds a new document from all the events of its stream. Every projection document keeps the version of every stream that fed it, so replays and redeliveries are idempotent.
- `createMutex`: a named lock of MySQL (`GET_LOCK`), e.g. for a scheduler that runs on one instance; `lock(signal)` can be aborted.
- `changedStreamsQuery` is exported.

### Limits

- Every poll of every consumer instance reads all the streams, so its cost grows with their number; tested up to 5,000 streams.
- `hermes_projection_versions` keeps one row per document and stream, and is never cleaned.
- An inline projection whose document is fed by many streams serializes the appends that feed it.

### Fixes since 1.0.0-alpha.22

- An append in a `REPEATABLE READ` transaction of the application whose snapshot was older than the documents of its stream failed with `ER_DUP_ENTRY`.
- A projection added to a running application built documents from the new events only, so a state-stored decider decided on an empty state. A new document now catches up from all the events of its stream, once.
- A decider whose document was deleted by `evolve` got `null` instead of the initial state.
- Streams early in the key order could starve the others; the consumers now take turns.
- Appends or projections creating the same stream or document at once could deadlock in the transactions of Hermes. In a transaction of the application a deadlock is still possible, and it is thrown, because MySQL rolls the whole transaction back.
- `readStream` without `tx` could return a `currentVersion` below its last event; it is now the greater of the two.
- `startFrom: 'end'` loaded all of `hermes_streams` into memory; it now pages through it by the primary key.
- `createMutex`: concurrent `tryLock` calls could take the reentrant lock of MySQL twice; they are now deduplicated.

# [1.0.0-alpha.20](https://github.com/chassisjs/hermes/compare/v1.0.0-alpha.19...v1.0.0-alpha.20) (2026-11-03)

The first release of the outbox for MySQL 8.0+ and Aurora MySQL 3, built on the polling outbox of `@chassisjs/hermes`.

### Features

- `createOutboxConsumer`: the application stores messages in `hermes_outbox` in its own transactions (`queue(message, { tx, partitionKey })`, with a `mysql2` connection or any object with `query(text, params)`), and the consumer polls the table and publishes them.
- Ordering per partition by default (`ordering: 'partition'`), or `'none'`. Many instances share the partitions.
- Versioned migrations under `GET_LOCK` (`migrate`), run by `start()` unless `migrate: false`.
- Hermes polls with its own small pool (`createPollingPool`, `pollingConnectionLimit`, 3 by default) in `READ COMMITTED`, so its claims do not lock gaps and do not block the inserts of the application. `stop()` closes only that pool; close the pool of `getDbConnection()` yourself.
