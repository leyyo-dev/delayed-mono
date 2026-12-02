# Use cases

The reasons behind features, written down when they were decided, so the examples, the tutorials
and the getting-started guide (Phase 6 of leyyo/common-mono's `todo.md`) can tell the story behind
each API. One section per feature: the situation, what NestJS does, what Leyyo offers, what it
brings to a team, and why it is shaped this way.

## Delayed jobs in the database the service already has (2026-12-02)

**Situation.** A service sends an invoice reminder three days after the invoice, on three pods. Its
data lives in MongoDB today; another service of the team keeps PostgreSQL. Both want the reminders
to survive a deploy, to go out once, and to wait where the rest of their data is.

**In NestJS.** There is no delayed job of its own: the usual way is a BullMQ delayed job
(`@nestjs/bullmq`), which keeps its jobs in a Redis that must not lose them, or a cron that scans a
table the team writes and locks by hand, once per database.

**What Leyyo offers.** One store on the system record layer, whatever the entity store is:

```ts
delayedJobs.use(recordsDelayedStore({ store: 'main' })); // PostgreSQL, MySQL, MongoDB, Couchbase, ...

await delayedJobs.schedule(InvoiceReminderJob, {
  delayMs: 3 * 24 * 3_600_000,
  data: { invoiceId },
  key: `invoice-reminder:${invoiceId}`,
});
```

**What it brings.**

- The jobs wait in `leyyo_delayed_jobs` of the database the service has; no Redis to keep, no
  driver per database.
- Pods that run rounds at once never take the same job, and a job whose pod died is taken again
  when its claim ends.
- The times come from the database's clock, so a pod whose clock drifts neither runs a job early
  nor takes a claim that still holds.
- A job keeps the tenant of the call that scheduled it, in every store.

**Why it is shaped this way.** The claim, the try count, the hold and the end of a try are writes of
the job's own record by revision, fenced by the claim's token, so no second record (a lock) can part
from the job. The claim is the record layer's (`FOR UPDATE SKIP LOCKED` where the database has it,
else a loop by revision), shared with the scheduler, the webhooks and the locks.

**delayed-u94** delayed-t11, delayed-t12, delayed-t14, delayed-t15, delayed-t17, delayed-t19, delayed-t20, delayed-t67, delayed-t79, delayed-t80, delayed-t87, delayed-t88

**delayed-e95** delayed-t87 — two pods that claim at once never get the same job, and every due job goes to one of them

**delayed-e96** delayed-t89 — pods that start together and create the collections (`shouldCreateCollections`) all start: an object another pod made meanwhile counts as made

**delayed-e97** delayed-t92 — the store's clock is ahead of the pod's: a job due by the database runs, and a `delayMs` counts from the database's time

**delayed-e98** delayed-t93 — shop B schedules with shop A's key: its job is its own, the tenant rides in the record, and each job runs in its tenant even when another tenant's call runs the round
