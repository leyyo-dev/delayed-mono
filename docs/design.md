# Design

Designed on 2026-11-25. Built: `@leyyo/delayed` (sections 3 and 4) and `@leyyo/delayed-entity`
(section 5, changed while it was built), 2026-11-25. The stores `@leyyo/delayed-sql` and
`@leyyo/delayed-document` were replaced on 2026-12-02 by `@leyyo/delayed-records`, on the system
record layer (section 11).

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

| Workspace            | Package                  | Role                                                                                  |
| -------------------- | ------------------------ | ------------------------------------------------------------------------------------- |
| `workspaces/base`    | `@leyyo/delayed`         | scheduling, cancel, the runner, the store contract; a memory store under `/testing`   |
| `workspaces/testing` | `@leyyo/delayed-testing` | `delayedStoreSuite`, the shared store tests on Vitest; a dev dependency of tests only |
| `workspaces/records` | `@leyyo/delayed-records` | the store on the system records of `@leyyo/record` (section 11)                       |
| `workspaces/entity`  | `@leyyo/delayed-entity`  | jobs tied to records of `@leyyo/entity` (section 5)                                   |

The store follows the store convention of leyyo/common-mono (`docs/stores.md`, decided by the user
on 2026-12-07): the setup `DelayedRecords.create(name?).configure({ store: 'billing' }).attach()`
names the record store the records live in and hands the store to
`delayedJobs.attach(name, store)`; the runner reads `main` (`delayedJobs.getStore()`). Without an
attached `main` a memory store is made at the first use: with the developer warning
`leyyo.delayed.memory` in `development` and `test`, refused elsewhere
(`leyyo.delayed.memory-refused`) unless a reason is given (`memory: { reason }` of `attachMemory`,
`DELAYED_MEMORY_REASON`). The check runs at the start of the runner; a process that never starts
it (no `DelayedHost`, only `delayedJobs.schedule` and the like) has no start to fail at, so there
the first use of the memory `main` checks it (the user, 2026-12-23): refused, the call fails and
keeps nothing; allowed, the line `leyyo.delayed.memory.exception` is logged then (now with a
`hint`). Each store is checked and logged once, whichever path comes first; a later use costs one
flag. A use before the config stage is not checked yet (the variable cannot be read there); the
start or the next use is. An empty option no longer hides the variable (before,
`memory: { reason: '' }` was refused although `DELAYED_MEMORY_REASON` was set). A store taken with
`delayedJobs.getStore()` and written by hand is not checked there. `delayedJobs.use(...)` and the export `recordsDelayedStore` were
removed in the same change (delayed-107). No Redis store: a lost job is a job that never runs,
and a lost tie is a job that runs although its record is gone.

## 3. A job

```ts
@DelayedJob({ maxAttempts: 5 })
class InvoiceReminderJob extends BaseDelayedJob<{ invoiceId: string }> {
  override async run(ctx: DelayedJobContext<{ invoiceId: string }>): Promise<void> { ... }
  override async findSkipReason(ctx: DelayedJobContext<{ invoiceId: string }>) { ... }
}

DelayedRecords.create().configure({ store: 'main' }).attach(); // once, before the start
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
  claimed, not parked) by `runAt`, at most `batchSize` a round, through an index on `runAt`, and claims each
  under the store's CAS (`claimedBy`, `claimedUntil`, held for `leaseMs`) like the outbox relay.
- **A claim takes only free workers** (review 19-01, 2026-12-02). A round used to claim a whole
  batch (100) and run it 10 at a time, holding again only the claims of jobs that had started: past
  about 6 seconds a job, the claims of the last waves ran out, another pod took the same jobs, and
  the first pod still ran them when their turn came, with no error and no log. Now a round claims
  only as many jobs as it has free workers and claims again as they free up (up to `batchSize`), so
  every claimed job starts at once and its claim is held from the start.
- A refill claim error stops the round from claiming new work. It waits for active jobs
  before reporting the failure. If the Records adapter fails to count a returned batch, it
  tries to restore the previous attempt counts and release the claims still owned by that batch.
- **A fenced claim.** Every claim has a token of its own, `{pod}/{uuid}` in `claimedBy`, so a
  second claim of the same job (another pod, or another round of the same pod) has another token.
  Right before `run` the runner holds the claim again (`extend`), which succeeds only for that
  token and only before the claim ended; a job whose claim was taken is left to its new holder. The
  renew while it runs, `remove`, `retry` and `park` are conditional on the token too, so a pod that
  lost the claim writes nothing. The times are the store's clock where the store has one
  (`DelayedStore.now`, 2026-12-02: the records store reads the database's through the record
  layer), else the pods' clocks; the token makes the writes safe whatever the clocks say, and with
  pods' clocks two pods start the same job only when their clocks differ by more than `leaseMs`.
  `runDue(at)` keeps its own time for tests.
- **Tries count at the claim** (review 19-24, 2026-12-02). `attempt` goes up in the claim's own
  write, before the job runs. It used to go up only when a try wrote its end, so a job that ended
  its process (a crash, an out-of-memory kill) never used up a try and was claimed again without
  end. Now a claim that finds the tries spent (`attempt > maxAttempts`) parks the job with
  `DelayedJobLostError` and does not run it. A claim lost before the job ran counts a try too.
- **At least once.** A pod that dies holds its job until the claim ends; then another pod runs it
  again. `ctx.jobId` is the idempotency key, `ctx.attempt` the try (counted at the claim).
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
  both run rounds. The tick's claims use the time the round runs. An expired deadline prevents
  new claims and handler starts. Work already started can finish and count in the tick result.
  Below a second, use a queue.
- **The stop** (common-1549): the wait between rounds is `backgroundWork.retryLater` and the round
  is deferred work, so `lifecycle.stop()` waits for its last writes before the shutdown hooks close
  the store. Lease renewal uses a plain `setInterval` with at most one renewal in flight.
  The timer stops when the job ends or its signal is aborted. An already-submitted renewal may
  still settle. A plain timer also renews jobs run under a platform cron on an isolate.
- A round whose claim or first lease extension returns during drain skips the handler. Memory
  and Records stores release still-owned unstarted claims and restore the previous attempt count.
  A custom store without this operation leaves those claims to expire.
- A precondition that returns after the job signal is aborted does not start the handler.
  The host bounds its wait for timed rounds using a share of the actual drain budget.
  An already-running handler can finish, and its final write still requires claim ownership.
- **Where the work goes.** By default the runner calls `run` in its pod, with a concurrency limit;
  a job may be handed to a queue of leyyo/queue-mono instead when it is due (todo).
- **Metrics**: `delayed_jobs_lag_seconds` (now minus `runAt` at the start), `delayed_jobs_total`
  by result (`ran`, `skipped`, `failed`, `parked`, `cancelled`).
- **A `main` attached after the start** (record-39, built 2026-12-23). `DelayedHost.start`
  (`serve`) starts nothing without a `main` and without a job class. Before, a `main` attached
  after that was neither opened nor reported: its table was never made in `development` and
  `test`, its first use opened it alone (or failed on the missing collection), and no runner ever
  claimed its jobs. Now `delayedJobs` keeps the options of such a start and starts with them when
  `main` is attached (`attach`, `attachMemory`): the schema where `DELAYED_SCHEMA_ON_START` /
  `SCHEMA_ON_START` says so, the open, the timer, as the start does. A use of the store that comes
  meanwhile waits for it, so it never opens before the table is made. What fails is logged as an
  error (`the delayed jobs of a store attached after the start could not start`) and never thrown
  into the caller of `attach()`: `serve` is the last stage, so no later hook could stop the start
  on it; the next use starts the runner again (since 2026-12-24). The host's tick
  asks `delayedJobs.isStarted`, and its drain stops such a runner too. With job classes and no store
  the start makes the memory `main`, so a `main` attached later is refused
  (`leyyo.delayed.name-taken`). The record and entity stores go through the record store of their
  name and keep no connection of their own (delayed-t134 to delayed-t136).
- **What the first round left** (record-39, 2026-12-24; decided by proposal (2026-12-24)).
  - _The drain budget._ `drainNeeds.need('delayed', 5000)` is stated when a runner starts
    (`onStarted` of `delayedJobs.start`, which the host passes and a waiting start keeps), early or
    late, and never without one: core takes a need at any time (the shutdown package checks it
    against `INFRA_FORCE_EXIT_AFTER_MS` as it comes, once the config is loaded), so no core change
    was needed. Not stated at every start of the host on purpose: an application that loads the
    package and keeps no job would ask for drain time it never uses (delayed-t137).
  - _The memory `main` of a first use after the start_ gets its runner the same late way
    (delayed-t138). It is not a mistake by design: section 2 makes a memory `main` at the first use
    and checks it there (prd.12), and `schedule` compiles the job class it is given, so the job can
    run in this pod; without a runner it was kept and never claimed. The use that made the store
    waits for that start, so the store is opened once. A refused one (outside `development` and
    `test`, no reason) fails the call before anything starts (delayed-t139). A process without
    `DelayedHost` starts nothing, as before: nobody would stop the runner.
  - _After the drain_ the host now forgets a start that found nothing. Before, a `main` attached
    or made after the drain started a runner that no hook stopped (found with delayed-t139).
  - _A store of another name_ is by design, not a defect: no job class names a store
    (`DelayedJobOptions` has none), and `schedule` and the runner read `main`. Another name exists
    only for the code that takes it with `delayedJobs.getStore(name)` and drives it by hand, and
    that code opens it; the host opening it would connect to a store nothing of leyyo reads. Its
    schema is still made by the deploy step (`applySchema` covers every durable store).
  - _A late start that failed_ (decided by proposal (2026-12-24)). The next use of the store
    opened it and scheduled into it, but no runner ever started in the pod, so the job waited with
    nothing more in the log. The options of the start are kept on a failure, and the next use
    (`schedule`, `find`, ...) starts the runner again, without a timer (delayed-t135, delayed-t141).
- **A job class loaded after the start** (record-39, decided by proposal (2026-12-24)). The runner
  asks its container at every claim, so a class loaded later is found once its module is
  imported: the global container sees every class, one with `classes` of its own those a unit
  brings. What was left is a due job whose class nobody imported yet. When a unit of `@leyyo/core`
  lists its FQN (`defineUnit`, `catalog.unitOf`), the runner loads the unit into its container and
  runs the job; a failed load is a failed try (tried again, parked after the last one). Without a
  unit the job is parked at once, as before, now with the developer error
  `leyyo.delayed.unknown-job`, which says whether the class is missing in the process or only
  unseen by the runner's container, and how to let the job wait again. Never put back to wait
  silently: a class that was removed would spin for ever (delayed-t140).
- **A round does not wait for its slow jobs** (delayed-mono-base-1, 2026-12-25). It waits `intervalMs`
  for them, so the counts and failures of quick jobs are still its own; the rest go on in their places,
  which all timed rounds share. ⚠ A default time limit for a job (`jobTimeoutMs`) is open for the
  user: it would fail long jobs that work today.
- **The end of a job is written again** (2026-12-25). A blip of the store after the handler ended ran
  the job a second time; its write is now tried again while the claim is held. An outage longer than
  that still runs it again: delivery stays at least once.
- **A store that does not answer** (delayed-mono-base-7, 2026-12-24). Every call on the jobs of the
  store ends within `storeTimeoutMs` (15 s, a setting: `store-limit.ts` wraps the store once, so no
  store has to do it), since one half-open connection held the round, and the next round is planned
  only when it ends. Failing rounds wait longer (`intervalMs` doubled up to 30 s) and warn once, and
  the health check `delayed` is `DOWN` meanwhile (delayed-t142 to delayed-t146). The limit gives up
  waiting, it does not free the connection: that is the driver's (TCP keepalive, a query timeout).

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
- **Due while in the trash: skipped** (the user, 2026-11-25), and the skip is final.
- **No recovery (2026-12-23).** `@leyyo/entity` 2.0.130 removed `repo.recover` and the trash list:
  a trashed record never comes back, and its purge removes it for good after `trashRetentionMs`
  (5 minutes by default). Gone here: "a record recovered before the time lets the job run"
  (delayed-t51) and the recover of delayed-t50. Nothing else changed, **decided by proposal, by the
  session that works the todo, not by the user yet; 2026-12-23**: the jobs of a trashed record are
  still not cancelled at the trash, only skipped at their time (`record-trashed`) or cancelled at
  the remove of the purge (section 9, delayed-t130). Cancelling at `record-trashed` too was
  weighed and left out: it would make every trash of a followed entity write a second lifecycle
  event to free a job's room at most one purge wait earlier, and the canceller only ever saves
  room; the check before `run` is what keeps a job of a deleted record from running. A product
  that sets a long `trashRetentionMs` has its jobs wait that long, or until their time.
- **What it expects** (leyyo/flow-mono, flow-18): a revision or a field with its values; a record
  that moved on skips the job, so a timed move of a state machine is a no-op once the record left
  that state. The hooks hear `skipped` with the reason.
- **Why not an entity with `cascade` and `mark` relations**, as first designed: the check gives the
  same results (trashed, removed) with no reverse index, no worker, no store of its own
  and any store of `@leyyo/delayed`, and it also sees a record that is live but moved on, which
  relations cannot. The cost: a job of a deleted record waits until its time, then it is skipped.
- A record of another service is read through its remote (`lookupSources`) as its live ref:
  removed or in the trash is `record-removed`, a field of the ref can be expected, a revision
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
`shouldCreateCollections` stays: it makes them whenever the store opens.

## 9. Cancelling at once (2026-11-26)

A job keeps the references of its records (`refs`, from `refsOf` of its class; `{entity}|
{isolation}|{id}` for `EntityDelayedJob`), and a store finds the jobs of a reference
(`findByRef`: the collection `leyyo_delayed_job_refs` of `@leyyo/delayed-records`).
`RecordRemovedCanceller` of `@leyyo/delayed-entity` hears `{entity}.record-removed` (hub, mode
`shared`, or the outbox relay) and cancels them with `delayedJobs.cancelByRef`. Optional: the check
before `run` skips them anyway; it only saves the room they take. A trashed record keeps its jobs
until the purge of `@leyyo/entity` removes it: that remove writes `record-removed` like any other,
so they are cancelled then (delayed-t130; 2026-12-23, see section 5).

**The canceller declares its reader (2026-12-23).** Since `@leyyo/entity` 2.0.129 a write leaves a
lifecycle event only when something reads it, and a relay handler or a hub need is not known to the
repository. So `_follow` declares `record-removed` with `entities.$leyyo.needLifecycle(fqn, {
events: ['record-removed'] })` for every followed entity whose lookup source is local
(`lookupSources.find(fqn)?.isLocal`), and `stop` drops them. The need is kept by FQN and asked at
every write, so it does not depend on the repository existing; it is still declared only for a
local repository, and `_follow` runs again at every source added (`lookupSources.onAdded` fires for
every repository made), so an entity first known by its remote is declared once its repository is
made (delayed-t129, and delayed-t70 now starts the canceller). Decided by the session that did the
work, not by the user: the declaration is tied to `start`, so a canceller only handed to the relay
declares nothing (before, such a handler still got the events every write left). The writer in
another service cannot be reached from here: its application declares
`entities.hook({ lifecycle: { events: ['record-removed'] } }, { models })`.

## 10. The tenant of a job (review 2, common-1594, 2026-12-02)

A job runs in a round of the runner, where no call carries the tenant. Before, a package that
scheduled tenant work put the isolation into its job's data and ran in it itself (the timeouts of
`@leyyo/flow-entity`, the ties of `@leyyo/delayed-entity`); any other job ran as no tenant, or as
the tenant of whatever call ran the round.

- `delayedJobs.useIsolation(isolation)` (`DelayedIsolation`: `capture()`, `runIn(values, work)`,
  the same shape as `FlowIsolation` of `@leyyo/flow-engine`) makes `schedule` keep the isolation
  values of its call with the job and run the job's check and work in them. Only the isolation
  values, never the identity: a job runs later, when the user's rights may be gone, so it never
  acts as that user. `entityJobIsolation` of `@leyyo/delayed-entity` reads them from
  `entityContext` (the isolation names of the repositories of the process). The base does not
  depend on `@leyyo/entity`.
- Where they are kept: inside the data the store keeps, `{ leyyoIsolated: { isolation, data } }`,
  wrapped and unwrapped by `delayedJobs` only (`find`, `listParked` and `ctx.data` give the plain
  data, the values as `isolation`). A column of its own would need a schema change in the SQL
  store (eight dialects, and existing tables lack it, so the start check would stop every service
  on upgrade) and in every store written outside; inside the data every store keeps them as they
  are, and a job without values is stored as before. `refsOf` gets the plain data.
- A key is one per isolation: the id of a keyed job hashes the isolation key too
  (`job@key#name=value;...`), so tenant B's `schedule` with tenant A's key never keeps, replaces or
  runs A's job. Without values the id is the one of before. A keyed job of a tenant scheduled
  before the release has the old id: a schedule after it adds a second job (the check before `run`
  of a tied job skips the stale one; the timeouts of `@leyyo/flow-entity` carry the tenant in their
  key already).
- Neither the data nor the key of a job without values can name a tenant (delayed-mono-base-2,
  2026-12-25): data shaped like the wrapper is wrapped without values, and a key that could read as
  `key#name=value` gets a `#` at its end before it is hashed. Every other id stays as it was.
- A pod without `useIsolation` that claims a job with values parks it (`DeveloperError`, logged)
  instead of running it as no tenant; it is a setup mistake of that pod, and `reschedule` lets the
  job wait again.
- The packages that put the isolation into their data themselves keep doing so; it is the same
  values, and they keep working in a process that does not attach an isolation.

Tests: delayed-t84, delayed-t85, delayed-t86.

## 11. On the system record layer (entity-681, 2026-12-02)

`@leyyo/delayed-records` (2.0.0, experimental) replaced `@leyyo/delayed-sql` (eight SQL dialects
of its own) and `@leyyo/delayed-document` (a CAS loop on `@leyyo/document`), as
`@leyyo/scheduler-records` and `@leyyo/webhook-records` did: the jobs run on every record store
(PostgreSQL, MySQL, SQL Server, Oracle, MongoDB, Couchbase, Cosmos DB, Firestore, DynamoDB) with no
driver of their own. Its README has the mapping of every store method.

- **Names.** The namespace `delayed`: `leyyo_delayed_jobs` and `leyyo_delayed_job_refs` (the prefix
  `RECORD_TABLE_PREFIX`). The old tables were unprefixed (`delayed_jobs`, `delayed_job_refs`).
- **A job's fields.** The record is the `DelayedJobRecord` with `state`, `dueAt` (only while it
  waits, so a parked job is never claimed and the claim needs no other condition), `parkedMs` and
  `claimUntil` in milliseconds. The references stay a collection of their own, as the SQL store's
  table was: the record layer indexes no list field on every database.
- **The claim** is `claimDue` of the record layer (`FOR UPDATE SKIP LOCKED`, `READPAST`, else a
  loop by revision) at the runner's time with the runner's token. The layer writes only the token
  and the end, so the try is counted by a write at the revision the claim returned, before any job
  of the round runs; a pod that dies between the two writes leaves the try uncounted but never ran
  the job. Two pods that claim at once never get the same job (delayed-t87).
- **Every other change** is a write or a remove at the revision read (`extend`, `retry`, `park`,
  `remove` only for the claim's token), read again after a lost race.
- **The store's clock.** `DelayedStore.now?()` is new in the contract: `delayedJobs` takes the time
  of its rounds, its claims, `delayMs` and the running check from it (delayed-t92); a store without
  it (the memory store, a store written outside) keeps the process clock.
- **The tenant** of a job (section 10) rides in `data`; the store keeps it as it is, and keyed ids
  with the tenant are unchanged (delayed-t84 to delayed-t86 on memory, delayed-t93 on records).
- **Races of the database,** as scheduler-records found them: two pods creating the schema at once
  on PostgreSQL (delayed-t89), and an insert that MySQL stops as a deadlock. The record layer
  retries both itself since todo entity-711 of leyyo/common-mono (2026-12-02), and gives `claimDue`
  a given time and `find` an offset and a count, so the store reads the record store's collection
  nowhere.
- **Locks (lock-2).** The claim is not moved onto `@leyyo/lock`: a job's claim is part of the job's
  own record, so claiming, counting the try, holding it and writing the end are writes of that one
  record by revision, fenced by the claim's token (the "claims, fixed 19-01" of lock-2). A lock of
  `@leyyo/lock` is a second record per job: a claim would need two writes that can part (a lock
  without its job, a job claimed without a lock) and a lock per due job, and its fence would guard
  nothing the token does not already. `claimDue` of the record layer is the shared code lock-2
  asked for; the clock rule is the store's clock (`now()`), as in `@leyyo/lock`.
- **Moving from 0.x.** The jobs of the old tables are not carried over by themselves, and no table
  is ever dropped by the package: a service with waiting jobs copies them once with `add(record,
'keep', now)` (ids kept, so a second run adds nothing), then drops the old tables by hand; the
  README of `@leyyo/delayed-records` has the steps and a script. Without the copy the old jobs never
  run.

Tests: the shared suite (delayed-t11 to delayed-t20, delayed-t59, delayed-t67, delayed-t79,
delayed-t80, delayed-t87) and delayed-t89 on the memory record store, PostgreSQL, MySQL, MongoDB
and Couchbase; delayed-t88, delayed-t90 to delayed-t93 on memory.
