# Design

Designed on 2026-11-25. Built: `@leyyo/delayed` (sections 3 and 4) and `@leyyo/delayed-sql` (PostgreSQL,
CockroachDB, YugabyteDB, SQLite, MySQL, TiDB, SQL Server, Oracle), 2026-11-25, `@leyyo/delayed-document` and `@leyyo/delayed-entity` (section 5, changed while it was built).

## 1. What it is

A one-off job that runs at a time: "in 3 hours", "on 2026-11-26 at 09:00". It waits in a store the
application attaches, survives restarts, runs once across pods and can be tied to records, so that
deleting a record stops its jobs.

| Need                                                      | Where                       |
| --------------------------------------------------------- | --------------------------- |
| A short wait: a retry backoff, a debounce, a few minutes  | leyyo/queue-mono, `delayMs` |
| A long wait, a time of day, a job tied to records         | this monorepo               |
| Jobs declared in code that run on a pattern (every night) | leyyo/scheduler-mono        |

Why not a queue: SQS delays at most 15 minutes (`leyyo.queue.aws.delay-too-long`), BullMQ keeps its
delayed jobs in a Redis that must be kept for it (the cache Redis loses them on a restart, `g:cas.1.3`),
and no queue knows the records a job is about. Why not the entity outbox (the earlier entity-560):
the relay keeps the order of a record's events, so an item due in three days would hold back every
later event of its record, and every round of the relay would scan the waiting items.

## 2. Packages

| Workspace             | Package                   | Role                                                                                                           |
| --------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `workspaces/base`     | `@leyyo/delayed`          | scheduling, cancel, the runner, the store contract; a memory store and the shared store suite under `/testing` |
| `workspaces/sql`      | `@leyyo/delayed-sql`      | the store on a connection of `@leyyo/sql`                                                                      |
| `workspaces/document` | `@leyyo/delayed-document` | the store on a store of `@leyyo/document`                                                                      |
| `workspaces/entity`   | `@leyyo/delayed-entity`   | jobs tied to records of `@leyyo/entity` (section 5)                                                            |

The stores follow scheduler-mono: the application attaches its connection and names it,
`sqlDelayedStore('billing')`, a name, a token or the connection itself (`g:prv.6.3`). No Redis
store: a lost job is a job that never runs, and a lost tie is a job that runs although its record is
gone.

## 3. A job

```ts
@DelayedJob({ maxAttempts: 5 })
class InvoiceReminderJob extends BaseDelayedJob<{ invoiceId: string }> {
  override async run(ctx: DelayedJobContext<{ invoiceId: string }>): Promise<void> { ... }
  override async findSkipReason(ctx: DelayedJobContext<{ invoiceId: string }>) { ... }
}

delayedJobs.use(sqlDelayedStore('main')); // once, before the start
const { id } = await delayedJobs.schedule(InvoiceReminderJob, {
  runAt: '2026-11-26T09:00:00Z', // or delayMs; one of them
  data: { invoiceId },
  key: `invoice-reminder:${invoiceId}`, // optional
  onExists: 'replace', // 'keep' by default
});
await delayedJobs.reschedule(id, { runAt: '2026-11-27T09:00:00Z' });
await delayedJobs.cancel(id); // 'done', 'running' or 'missing'
```

- **Time.** ISO 8601 with a zone (`Z` or an offset), kept in UTC; a time without a zone is
  `InvalidRunAtError`, since it would mean another moment on every pod. A caller with "tomorrow at
  noon" in a user's zone gives the user's offset. `delayMs` is turned into `runAt` when scheduled.
- **Key.** A key makes the id: a second `schedule` with the key keeps the waiting job (`keep`) or
  replaces its time and data (`replace`). A job that started is never replaced.
- **Cancel.** Removes a job that has not started; a job that started finishes; an unknown id is
  skipped.
- **Repeating work** for one record ("every Monday for this customer") is a job that schedules the
  next one; patterns in code stay in scheduler-mono.

## 4. The runner

- Every pod may run one. Every `intervalMs` (1000) it reads the due jobs (`runAt <= now`, not
  claimed, not parked) by `runAt`, at most `batchSize`, through an index on `runAt`, and claims each
  under the store's CAS (`claimedBy`, `claimedUntil`, held for `leaseMs`) like the outbox relay.
- **At least once.** A pod that dies holds its job until the claim ends; then another pod runs it
  again. `ctx.jobId` is the idempotency key, `ctx.attempt` the try.
- **Failures.** A failed run is tried again with a backoff; after `maxAttempts` it is parked
  (`parkedAt`, logged as an error) and stays for a developer, like the outbox.
- **Checked before it runs.** The claim reads the job from the store and a claimed job can no longer
  be cancelled, moved or replaced; a record it is about may still go after it was scheduled, so the
  runner asks `findSkipReason(ctx)` of the job right before `run` (`@leyyo/delayed-entity` answers
  it from the record, section 5); a reason skips the job for good.
- **A skip is told**: the round counts it as `skipped`, and the hook (`delayedJobs.hook({ finished })`)
  hears `skipped` with the reason (leyyo/flow-mono needs it, flow-18).
- **Ends.** A job that ran, was skipped or was cancelled is removed. A job of a class this process
  does not know (an older or a newer deploy) is parked at once, never claimed again and again.
- **Precision** is the interval: a second by default. Where no process keeps running
  (`DelayedSettings.isTimed: false`), the round `leyyo.delayed` of core's `scheduledRounds`
  (added by `DelayedHost` at bootstrap, removed at shutdown) calls `delayedJobs.tick({ deadline })`
  at every tick of the platform's cron, from the start until the drain, and the precision is its
  period (a minute). With `isTimed: true` the round does nothing, so a pod's timer and a tick never
  both run rounds. The tick's claims use the time the round runs, not the tick's planned time.
  Below a second, use a queue.
- **The stop** (common-1549): the wait between rounds is `backgroundWork.retryLater` and the round
  is deferred work, so `lifecycle.stop()` waits for its last writes before the shutdown hooks close
  the store. The claim renew of a running job stays a plain `setInterval`: it lives only while the
  job runs, which the round awaits, and on an isolate a loop of `backgroundWork.every` would run
  only at the next tick, so the claim would end under a job run by a platform cron.
- **Where the work goes.** By default the runner calls `run` in its pod, with a concurrency limit;
  a job may be handed to a queue of leyyo/queue-mono instead when it is due (todo).
- **Metrics**: `delayed_jobs_lag_seconds` (now minus `runAt` at the start), `delayed_jobs_total`
  by result (`ran`, `skipped`, `failed`, `parked`, `cancelled`).

## 5. Tied to records (`@leyyo/delayed-entity`)

Changed on 2026-11-25 while it was built, accepted by the user the same day: the job is **not** an
entity. Its data names its records
(`recordTies.of(Invoice, id, { field, values, revision })`), and `EntityDelayedJob` reads them from
their store right before the job runs (`findSkipReason`, `Repo.stateIn` and `Repo.readIn`, past the
cache):

| The record at the job's time | Reason            |
| ---------------------------- | ----------------- |
| removed for good             | `record-removed`  |
| in the trash                 | `record-trashed`  |
| written since (`revision`)   | `record-changed`  |
| its field left the `values`  | `record-moved-on` |

- **"Any" or "all".** `skipWhen: 'any'` (the default) skips the job at the first record that is not
  as expected; `'all'` only when none is (`records-gone`).
- **Due while in the trash: skipped** (the user, 2026-11-25), and the skip is final: a recover after
  the job's time does not bring it back. A record recovered before the time lets the job run.
- **What it expects** (leyyo/flow-mono, flow-18): a revision or a field with its values; a record
  that moved on skips the job, so a timed move of a state machine is a no-op once the record left
  that state. The hooks hear `skipped` with the reason.
- **Why not an entity with `cascade` and `mark` relations**, as first designed: the check gives the
  same results (trashed, recovered, removed) with no reverse index, no worker, no store of its own
  and any store of `@leyyo/delayed`, and it also sees a record that is live but moved on, which
  relations cannot. The cost: a job of a deleted record waits until its time, then it is skipped.
- A record of another service is read through its remote (`pairSources`) as its live portion:
  removed or in the trash is `record-removed`, a field of the portion can be expected, a revision
  cannot (2026-11-26).

## 6. Who uses it

- leyyo/flow-mono: the timed moves of a state and the waits of the engine (flow-18); the deadlines
  of a saga of `@leyyo/flow-saga` (flow-28, flow-29).
- leyyo/sms-mono and leyyo/email-mono (built 2026-11-26): `smsSchedule.send` of `@leyyo/sms/delayed`
  and `emailSchedule.send` of `@leyyo/email/delayed` send a message at a time through the
  connection of its name, whatever driver it has then (the user: agnostic, the developer installs
  the drivers), optionally tied to records. `@leyyo/delayed` is an optional peer of their bases.
- A job that should run on a queue's workers adds the queue job in its `run` (README of
  `@leyyo/delayed`, "Handing a job to a queue"); no feature of its own (the user, 2026-11-26).
- impala: the write journal, the access refreshes and the webhook deliveries of iam-mono (the
  former entity-560).

## 7. Failures that no try mends

A try that fails with the caller's own error (a 4xx status but 408, 409 and 429: a wrong message, a
validation error) parks the job at once instead of trying it `maxAttempts` times (2026-11-26).

## 8. The schema (2026-11-26)

The table or collection of the store is the schema step `delayed` of `@leyyo/core` 2.0.95
(`schemaSteps`): one deploy step, `leyyo run core.schema`, makes it with the steps of the other
packages (impala/iam-mono asked for it). A store has `planSchema` and `applySchema`; the runner
applies it before it opens the store at the start when `schemaSteps.isOnStart` says so
(`DELAYED_SCHEMA_ON_START`, else `SCHEMA_ON_START`, else in `development` and `test`).
`shouldCreateTables` / `shouldCreateCollections` stay: they make it whenever the store opens.

## 9. Cancelling at once (2026-11-26)

A job keeps the references of its records (`refs`, from `refsOf` of its class; `{entity}|
{isolation}|{id}` for `EntityDelayedJob`), and a store finds the jobs of a reference
(`findByRef`: the table `delayed_job_refs` in SQL, an indexed list field in a document store).
`RecordRemovedCanceller` of `@leyyo/delayed-entity` hears `{entity}.record-removed` (hub, mode
`shared`, or the outbox relay) and cancels them with `delayedJobs.cancelByRef`. Optional: the check
before `run` skips them anyway; it only saves the room they take. A trashed record keeps its jobs.
