<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
       ░██          ░██                                    ░██
       ░██          ░██                                    ░██
 ░████████ ░███████ ░██ ░██████ ░██    ░██ ░███████  ░████████
░██    ░██░██    ░██░██      ░██░██    ░██░██    ░██░██    ░██
░██    ░██░█████████░██ ░███████░██    ░██░█████████░██    ░██
░██   ░███░██       ░██░██   ░██░██   ░███░██       ░██   ░███
 ░█████░██ ░███████ ░██ ░█████░██░█████░██ ░███████  ░█████░██
                                       ░██
                                 ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/delayed

One-off jobs that run at a time ("in 3 hours", "on 2026-11-26 at 09:00"). A job waits in a store the
application attaches, survives restarts, is run by one pod at a time (delayed-t81, delayed-t82, delayed-t87),
at least once, and is tried again when it fails.
Short waits (a retry backoff, a debounce) belong to `@leyyo/queue`; jobs on a pattern in code to
`@leyyo/scheduler`. The design is in `docs/design.md` of the repository.

## Setup

```ts
import { delayedJobs } from '@leyyo/delayed';
import { DelayedRecords } from '@leyyo/delayed-records';

DelayedRecords.create().configure({ store: 'main' }).attach(); // once, before the application starts
```

The jobs wait in the store `main` (`delayedJobs.getStore()`); `delayedJobs.attach(name, store)` is what
the setups call. Without an attached `main`, a memory store is made when the jobs first need it:
in `development` and `test` with the developer warning `leyyo.delayed.memory`, elsewhere refused
(`leyyo.delayed.memory-refused`) unless a reason is given (`delayedJobs.attachMemory('main',
{ memory: { reason } })` or `DELAYED_MEMORY_REASON`). It is checked once, at the start of the
runner or, in a process that never starts it, at the first use of the store (`schedule`, `runDue`,
...), which then fails and keeps nothing.

`@leyyo/delayed-records` keeps the jobs in the system records of a record store
(`@leyyo/record`), so they run on every database the record stores run on (PostgreSQL,
MySQL, SQL Server, Oracle, MongoDB, Couchbase, Cosmos DB, Firestore, DynamoDB); it replaced
`@leyyo/delayed-sql` and `@leyyo/delayed-document` in 2.0 (its README says how jobs of 0.x move).

The runner starts when the application is ready and stops when it drains (`DelayedHost`): it
aborts the running jobs' `ctx.signal` and waits for them within the drain hook's budget (5 s, within
the default force exit of the shutdown) less a tenth of it, at most 1 s, so the hook ends in time; a
direct `stop()`, or a budget of `0`, waits with no time limit (delayed-t119 to delayed-t121). A job
that did not end is claimed again after its claim ends. Without a
store and without a job class nothing starts, and no drain time is asked for; a job class without
a store runs on a memory `main` (see above); a `main` that comes after such a start, while the
application runs (attached, or made in memory by a first use such as `schedule`), is opened (its
table first where the schema is made at start) and its runner started then, with the same drain
budget, a failure logged as an error and never thrown into `attach()` (delayed-t134 to
delayed-t139). Only `main` holds jobs: a store attached under another name is for the code that
takes it with `delayedJobs.getStore(name)`, and that code opens it. The rounds of the runner's timer are deferred work of
`backgroundWork` (`@leyyo/core`), so the stop of the application waits for a round's last writes
(at most a hook's time) before the shutdown hooks close the store. The renew of a running job's
claim stays a timer of its own: it lives only while the job runs, and must keep renewing inside
the invocation of a platform cron on an edge isolate, where a loop of `backgroundWork` runs only at
the next tick.

## The schema

The store's table or collection and its index are the schema step `delayed` of `@leyyo/core`:
`leyyo run core.schema` (a deploy Job or an init container in staging and production) makes them
with the other packages' steps, `--dry-run` prints the plan. The store of `@leyyo/delayed-records`
is also in the step of its collections, `records.delayed.{store}` (`records.delayed.main`), which
the record layer registers; the command runs both, and making them twice is harmless. Deploy with
plain `leyyo run core.schema`; to run one step, name `records.delayed.main`, since the step
`delayed` works on the store `delayedJobs` has, which a `leyyo run` may not.

At the start the runner makes them itself before it opens the store when `schemaSteps.isOnStart`
says so: `DELAYED_SCHEMA_ON_START`, else `SCHEMA_ON_START`, else on in `development` and `test`
only. Opening the records store then checks that they exist (and makes them first by the same
keys, so `DELAYED_SCHEMA_ON_START=false` keeps it from making them too): in staging and production a service started
before the schema step stops there with the developer error
`leyyo.record.missing-collection`, instead of failing at its first claim. A store made with
`shouldCreateCollections` makes them whenever it opens.

## A job

```ts
import { BaseDelayedJob, DelayedJob, type DelayedJobContext } from '@leyyo/delayed';

@DelayedJob({ maxAttempts: 5 })
export class InvoiceReminderJob extends BaseDelayedJob<{ invoiceId: string }> {
  override async run(ctx: DelayedJobContext<{ invoiceId: string }>): Promise<void> {
    // ctx.jobId is the same on every try: use it as the idempotency key of the work
  }

  override async findSkipReason(ctx: DelayedJobContext<{ invoiceId: string }>) {
    return (await invoices.exists(ctx.data.invoiceId)) ? undefined : 'invoice-gone';
  }
}
```

A job is known by its class's FQN and runs in a `delayed` context, apart from a broker's `event` (`messaging.system` is
`delayed`, `destination` the job, `messageId` the job id).

## Scheduling

```ts
const { id } = await delayedJobs.schedule(InvoiceReminderJob, {
  delayMs: 3 * 60 * 60 * 1000, // or runAt: '2026-11-26T09:00:00Z'
  data: { invoiceId },
  key: `invoice-reminder:${invoiceId}`, // optional: one job per key, the same id on every pod
  onExists: 'replace', // 'keep' by default
});
await delayedJobs.reschedule(id, { runAt: '2026-11-27T09:00:00+03:00' });
await delayedJobs.cancel(id); // 'done', 'running' or 'missing'
```

- Exactly one of `runAt` and `delayMs`. `runAt` is ISO 8601 **with a zone** (`Z` or an offset) and
  kept in UTC; a time without a zone is `InvalidRunAtError`.
- `data` is JSON: `run` gets it as JSON gives it back.
- A job that started (its claim holds) is never replaced, moved or cancelled; it finishes (delayed-t13, delayed-t29).
- `reschedule` of a parked job lets it wait again, with its tries back at 0.

## The tenant of a job

A job runs in a round of the runner, where no call carries the tenant. With an isolation attached,
`schedule` keeps the isolation values of its call with the job (never the caller's identity) and
the job runs in them, wherever and whenever a round runs it (delayed-t84):

```ts
import { entityJobIsolation } from '@leyyo/delayed-entity';

delayedJobs.useIsolation(entityJobIsolation); // at startup, in every pod that runs jobs
```

- `DelayedIsolation` is two functions: `capture()` reads the isolation values of the active call,
  `runIn(values, work)` runs work in them; `entityJobIsolation` answers them from `entityContext`.
- `find` and `listParked` give a job's values as `isolation`, and `ctx.isolation` the job's.
- A key is one per tenant: two tenants scheduling one key get a job each, so a tenant never keeps,
  replaces or cancels another tenant's job by its key (delayed-t85), and neither does a call without
  a tenant, whatever its key says (delayed-t154). A job without isolation values keeps the id it had
  before, except one whose key could read as a tenant's (it ends with `#`, or has `=` after its last `#`).
- The values ride in the data a store keeps (`{ leyyoIsolated: { isolation, data } }`): every store
  keeps them, no schema changes. Data of a job without a tenant that has this very shape is wrapped
  too, without values: it comes back as it was given and never names a tenant (delayed-t153).

  **Behaviour change (2026-12-25):** before, such data ran in the tenant it named, and a key such as
  `x#tenant=acme` reached the job `x` of that tenant. A waiting job with such a key and no tenant has
  its old id: a `schedule` after the update adds a second job.

- A job of a tenant claimed by a pod that never called `useIsolation` is parked with a
  `DeveloperError` and logged, never run as no tenant (delayed-t85); `reschedule` lets it wait again
  once the pod is fixed.
- Without `useIsolation` a job keeps no isolation values and runs in the round's context, as before.

## Running

Every pod runs a runner: every `intervalMs` it runs a round of at most `batchSize` due jobs. It
claims only as many as it has free workers (`concurrency`) and claims again as workers free up, so a
claimed job starts at once and never waits in a queue while its claim runs out (delayed-t82). Each claim holds for
`leaseMs` and carries a token of its own (the pod and the claim); right before a job runs, the
runner holds its claim again, which only that token can do and only before the claim ended: a job
whose claim ran out and was taken by another pod (or another round) is left to it, not run. The
claim is held again every third of `leaseMs` while the job runs, and how a try ended is written
only under its token, so a pod whose claim was taken writes nothing. Before `run` it asks
`findSkipReason`: a reason skips the job for good. A failed try is tried again after a wait that
doubles from `retryMs` up to 5 minutes; after `maxAttempts` the job is parked and logged as an error.
A try that fails with the caller's own error (a 4xx but 408, 409 and 429: a wrong message, a
validation error) parks the job at once, since no later try mends it. A job of a class this
process does not know is parked at once, with the developer error `leyyo.delayed.unknown-job` in the
log. A class that a unit lists (`defineUnit('app.jobs', { entries: { 'velo.InvoiceJob': () =>
import('./invoice.job.ts') } })`) is loaded when its first job is due; a load that fails counts as a
failed try (delayed-t140). The runner knows the `@DelayedJob` classes of the
application's container (`containerOf` of `DelayedHost`; `delayedJobs.start({ container })`),
not every job class loaded in the process, as the HTTP server mounts its controllers
(delayed-t128).

A claim counts its try before the job runs (`attempt` goes up in the claim's own write), so a job that
ends its process (a crash, an out-of-memory kill) uses up its tries too: when a claim finds the
tries spent, the job is parked with `DelayedJobLostError` instead of running again and again.

Delivery is at least once: a pod that dies holds its jobs until their claims end, then another pod
runs them again (delayed-t101). A run is never stopped by a cancel; `ctx.signal` is aborted when the pod loses the
claim or stops (delayed-t102).

The times of the runner are the store's clock when the store has one (`DelayedStore.now`; the
records store reads the database's), so pods whose clocks differ agree on what is due and when a
claim ends: the `now` of a round and of its claims, the end of a claim, a `delayMs` of `schedule`
and `reschedule`, and the `now` that tells a running job from a waiting one (delayed-t92). A store
without one (the memory store) uses the process clock.

### A job that never ends

A round waits for its jobs no longer than `intervalMs`; a job that takes longer goes on in its place
of `concurrency` while the next rounds run the others (delayed-t151), and the stop waits for it
(delayed-t152).

A try runs at most `jobTimeoutMs` (15 minutes, as a job of `@leyyo/queue`; `0` for no limit), its
`findSkipReason` included. Past it, the job's `ctx.signal` and its outgoing calls (`callSignal`) are aborted with
`HandlerTimeoutError`, and the try fails and is tried again like any other failure (delayed-t159). The job has 5 % of the
limit, at least a second, to end; one that ignores its signal is given up then and its place is free. It
may still run beside its next try, so pass `ctx.signal` on and keep the work idempotent (`ctx.jobId`).

- `@Timeout(ms)` on `run` or on the class gives one job another limit, shorter or longer than
  `jobTimeoutMs` (delayed-t160).
- Outgoing calls also end when the claim is lost, never because the runner stops: a deploy cuts no
  request in flight (delayed-t161).

**Behaviour change (2026-12-26):** a try had no time limit, and its outgoing calls went on after its
claim was lost. A job that takes longer than 15 minutes needs `@Timeout`, or a larger `jobTimeoutMs`.

**Behaviour change (2026-12-25):** before, the next round waited for every job of the last one, so one job
that never ended stopped the runner of its pod.

### When the store does not answer

- Every call of the store ends within `storeTimeoutMs` (15 seconds; `0` for no limit) with
  `DelayedStoreTimeoutError`: the calls of the runner, and `schedule`, `reschedule`, `cancel`, `find`
  and `listParked` too. So a connection that broke without a word (a load balancer, NAT, a failover)
  costs the runner a round, not all of them (delayed-t142, delayed-t145). Only the opening of the
  store and its schema have no limit here. Jobs of a claim that still comes after its time are given
  back (delayed-t146). A timed-out `schedule` may have kept its job; give it a `key` to call it again
  safely.
- While rounds fail, the wait between them doubles from `intervalMs` up to 30 seconds. The first
  failure is logged as a warning, the further ones as `debug`, and the first round that ends well
  as `info` (delayed-t143).
- The runner registers the health check `delayed` (not critical): `DOWN` while its rounds fail, with
  `failedRounds` and `lastRoundAt` (delayed-t144).

- The end of a job that ran (its removal, its next try, its parking) is written again when the store
  fails, up to 4 times over about 8 seconds while the claim is held; a runner that stops writes it
  once, also when it stops during a wait between two tries (delayed-t148, delayed-t157).

**Behaviour change (2026-12-25):** before, one failed write was enough to run a finished job again.

**Behaviour change (2026-12-24):** these limits are new. Before, a call the store never answered
stopped the runner without a log line or a health check, and failing rounds were tried again, and
warned about, every `intervalMs`. A store whose calls need more than 15 seconds sets
`storeTimeoutMs`.

`delayedJobs.runDue(at?)` runs one round by hand, in tests; `at` replaces the store's clock.

## Handing a job to a queue

A job that should run on the workers of a queue (their concurrency, their retries, another
service) adds a queue job in its `run`; nothing else is needed:

```ts
@DelayedJob()
export class InvoiceReminderJob extends BaseDelayedJob<{ invoiceId: string }> {
  private readonly _mails = inject(MailDispatcher); // a @Dispatcher of @leyyo/queue

  override async run(ctx: DelayedJobContext<{ invoiceId: string }>): Promise<void> {
    await this._mails.reminder({ invoiceId: ctx.data.invoiceId }, { key: ctx.jobId });
  }
}
```

The delayed job's id as the queue job's `key` keeps a second try from adding a second queue job
while the first one waits or runs (`AddInput.key` of `@leyyo/queue`); once the queue job finished,
the key is free again, so the queue job itself is idempotent too.

## Without a long-running process

On a platform that keeps no process running (a function, an edge isolate) the runner keeps no
timer: set `DelayedSettings.isTimed` to `false`. The platform's cron then runs the jobs through
`@leyyo/core`.

### A platform cron

`DelayedHost` adds the round `leyyo.delayed` to `scheduledRounds` of `@leyyo/core` at bootstrap
(and removes it at shutdown). A Workers `scheduled` handler or the entry of a Kubernetes CronJob
calls only `scheduledRounds.run(...)`, which runs the rounds of every package (the README of
`@leyyo/core`, "Scheduled entry point"):

```ts
export default {
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (!config.isLoaded) {
      config.load({ env });
    }
    await lifecycle.startOnce();
    await scheduledRounds.run({
      at: new Date(controller.scheduledTime),
      cron: controller.cron,
      deadline: new Date(Date.now() + 25_000), // within the trigger's time
      waitUntil: ctx.waitUntil.bind(ctx),
    });
  },
};
```

- The round runs `delayedJobs.tick({ deadline })` only with `isTimed: false`, and only from the
  start of the runner until its drain; with `isTimed: true` (the default) the runner's own timer
  runs the rounds and the round does nothing.
- The claims use the time the round runs, not the planned time of the tick: a job due between the
  two runs now.
- `tick` runs rounds until one finds less than a batch or the deadline passes, and gives what they
  did. The jobs that come due after it wait for the next tick, so the trigger's period is the
  precision (often a minute).

## Settings

`{ "leyyo.delayed.DelayedSettings": { ... } }`, changeable while it runs:

| Field            | Default | Meaning                                                                     |
| ---------------- | ------- | --------------------------------------------------------------------------- |
| `isTimed`        | true    | the runner keeps its own timer; `false`: a platform cron runs it (above)    |
| `intervalMs`     | 1000    | the wait between rounds that found less than a batch                        |
| `batchSize`      | 100     | the jobs one round runs at most                                             |
| `concurrency`    | 10      | the jobs one pod runs at the same time; a claim takes no more than free     |
| `leaseMs`        | 60000   | how long a claim holds                                                      |
| `jobTimeoutMs`   | 900000  | the longest a try of a job may run; `0`: no limit; a longer `@Timeout` wins |
| `maxAttempts`    | 10      | the tries before a job is parked; a job's own option wins                   |
| `retryMs`        | 1000    | the first wait before a failed job is tried again                           |
| `storeTimeoutMs` | 15000   | the longest a call of the store may take; `0`: no limit                     |

## Hooks and metrics

```ts
delayedJobs.hook({ finished: (e) => audit.write(e) }); // every try: ran, skipped (with its reason), failed, parked, cancelled
```

| Metric                     | Labels           |
| -------------------------- | ---------------- |
| `delayed_jobs_total`       | `job`, `outcome` |
| `delayed_jobs_lag_seconds` | `job`            |

## Errors

| Class                      | Status | When                                                                                               |
| -------------------------- | ------ | -------------------------------------------------------------------------------------------------- |
| `DelayedJobNotFoundError`  | 404    | `reschedule` of an id that is not there                                                            |
| `DelayedJobRunningError`   | 409    | `reschedule` of a job that started                                                                 |
| `DelayedStoreTimeoutError` | 503    | the store did not answer a call within `storeTimeoutMs`; whether it did the work is not known      |
| `InvalidRunAtError`        | 400    | a `runAt` that is not ISO 8601 with a zone                                                         |
| `DelayedJobLostError`      | 500    | kept as `lastError` of a job parked because its tries ended without a result (the process stopped) |

Developer errors: `leyyo.delayed.name-taken`, `invalid-name`, `unknown`, `memory-refused`,
`not-a-job`, `duplicate-job`, `invalid-job`, `invalid-time`, `invalid-key`, `run-not-written`.

## Testing

```ts
import { delayedJobs } from '@leyyo/delayed';
import { memoryDelayedStore } from '@leyyo/delayed/testing';
import { delayedStoreSuite } from '@leyyo/delayed-testing'; // loads Vitest

delayedJobs.attachMemory(); // or leave it out: a test makes the memory `main` by itself
await delayedJobs.schedule(InvoiceReminderJob, { delayMs: 3_600_000, data: { invoiceId: 'i1' } });
await delayedJobs.runDue(new Date(Date.now() + 3_600_001)); // no waiting for the time

delayedStoreSuite('memory', () => Promise.resolve(memoryDelayedStore())); // the tests every store passes
```

The memory store keeps one process's jobs and loses them on restart; it is for tests only.
