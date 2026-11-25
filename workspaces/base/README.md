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

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/delayed

One-off jobs that run at a time ("in 3 hours", "on 2026-11-26 at 09:00"). A job waits in a store the
application attaches, survives restarts, runs once across pods and is tried again when it fails.
Short waits (a retry backoff, a debounce) belong to `@leyyo/queue`; jobs on a pattern in code to
`@leyyo/scheduler`. The design is in `docs/design.md` of the repository.

## Setup

```ts
import { delayedJobs } from '@leyyo/delayed';
import { sqlDelayedStore } from '@leyyo/delayed-sql'; // or @leyyo/delayed-document

delayedJobs.use(sqlDelayedStore('main')); // once, before the application starts
```

The runner starts when the application is ready and stops when it drains (`DelayedHost`): it
aborts the running jobs' `ctx.signal` and waits for them at most 5 s, within the default force
exit of the shutdown; a job that did not end is claimed again after its claim ends. Without a
store and without a job class nothing starts; a job class without a store stops the start
(`leyyo.delayed.no-store`).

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

A job is known by its class's FQN and runs in an `event` context (`messaging.system` is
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
- A job that started (its claim holds) is never replaced, moved or cancelled; it finishes.
- `reschedule` of a parked job lets it wait again, with its tries back at 0.

## Running

Every pod runs a runner: every `intervalMs` it claims the due jobs (at most `batchSize`), holds each
claim for `leaseMs` and holds it again every third of it while the job runs. Before `run` it asks
`findSkipReason`: a reason skips the job for good. A failed try is tried again after a wait that
doubles from `retryMs` up to 5 minutes; after `maxAttempts` the job is parked and logged as an error.
A try that fails with the caller's own error (a 4xx but 408 and 429: a wrong message, a
validation error) parks the job at once, since no later try mends it. A job of a class this
process does not know is parked at once.

Delivery is at least once: a pod that dies holds its jobs until their claims end, then another pod
runs them again. A run is never stopped by a cancel; `ctx.signal` is aborted when the pod loses the
claim or stops.

`delayedJobs.runDue(at?)` runs one round by hand: in tests, and on a platform without a long-running
process (a scheduled entry point).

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

The delayed job's id as the queue job's `key` keeps one queue job per delayed job when a try runs
twice (`AddInput.key` of `@leyyo/queue`).

## Settings

`{ "leyyo.delayed.DelayedSettings": { ... } }`, changeable while it runs:

| Field         | Default | Meaning                                                   |
| ------------- | ------- | --------------------------------------------------------- |
| `intervalMs`  | 1000    | the wait between rounds that found less than a batch      |
| `batchSize`   | 100     | the jobs one round claims                                 |
| `concurrency` | 10      | the jobs one pod runs at the same time                    |
| `leaseMs`     | 60000   | how long a claim holds                                    |
| `maxAttempts` | 10      | the tries before a job is parked; a job's own option wins |
| `retryMs`     | 1000    | the first wait before a failed job is tried again         |

## Hooks and metrics

```ts
delayedJobs.hook({ finished: (e) => audit.write(e) }); // every try: ran, skipped (with its reason), failed, parked, cancelled
```

| Metric                     | Labels           |
| -------------------------- | ---------------- |
| `delayed_jobs_total`       | `job`, `outcome` |
| `delayed_jobs_lag_seconds` | `job`            |

## Errors

| Class                     | Status | When                                       |
| ------------------------- | ------ | ------------------------------------------ |
| `DelayedJobNotFoundError` | 404    | `reschedule` of an id that is not there    |
| `DelayedJobRunningError`  | 409    | `reschedule` of a job that started         |
| `InvalidRunAtError`       | 400    | a `runAt` that is not ISO 8601 with a zone |

Developer errors: `leyyo.delayed.no-store`, `store-set`, `not-a-job`, `duplicate-job`,
`invalid-job`, `invalid-time`, `invalid-key`, `run-not-written`.

## Testing

```ts
import { delayedJobs } from '@leyyo/delayed';
import { memoryDelayedStore } from '@leyyo/delayed/testing';
import { delayedStoreSuite } from '@leyyo/delayed/testing/suite'; // loads Vitest

delayedJobs.use(memoryDelayedStore());
await delayedJobs.schedule(InvoiceReminderJob, { delayMs: 3_600_000, data: { invoiceId: 'i1' } });
await delayedJobs.runDue(new Date(Date.now() + 3_600_001)); // no waiting for the time

delayedStoreSuite('sql', () => openedStore()); // the tests every store passes
```

The memory store keeps one process's jobs and loses them on restart; it is for tests only.
