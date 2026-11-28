import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  backgroundWork,
  BadRequestError,
  ConflictError,
  settings,
  DeveloperError,
  nameOf,
  scheduledRounds,
  ServiceUnavailableError,
} from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  BaseDelayedJob,
  DelayedJob,
  DelayedJobNotFoundError,
  DelayedHost,
  DelayedJobRunningError,
  DelayedSettings,
  delayedJobs,
  InvalidRunAtError,
  type DelayedJobContext,
  type DelayedJobFinished,
} from '@leyyo/delayed';
import { memoryDelayedStore } from '@leyyo/delayed/testing';

const ran: string[] = [];
const contexts: DelayedJobContext<{ name: string }>[] = [];

@DelayedJob({ description: 'Greets someone' })
class GreetJob extends BaseDelayedJob<{ name: string }> {
  override run(ctx: DelayedJobContext<{ name: string }>): Promise<void> {
    ran.push(ctx.data.name);
    contexts.push(ctx);
    return Promise.resolve();
  }

  override findSkipReason(ctx: DelayedJobContext<{ name: string }>): Promise<string | undefined> {
    return Promise.resolve(ctx.data.name === 'gone' ? 'record-gone' : undefined);
  }
}

@DelayedJob({ maxAttempts: 2 })
class FailingJob extends BaseDelayedJob<{ n: number }> {
  override run(): Promise<void> {
    return Promise.reject(new ServiceUnavailableError('Not now'));
  }
}

@DelayedJob({ maxAttempts: 5 })
class WrongDataJob extends BaseDelayedJob<{ n: number }> {
  override run(): Promise<void> {
    return Promise.reject(new BadRequestError('Wrong data'));
  }
}

@DelayedJob()
class OrderReminderJob extends BaseDelayedJob<{ order: string }> {
  override refsOf(data: { order: string }): readonly string[] {
    return [`shop.Order||${data.order}`];
  }

  override run(): Promise<void> {
    return Promise.resolve();
  }
}

@DelayedJob()
class ConflictJob extends BaseDelayedJob<{ n: number }> {
  override run(): Promise<void> {
    return Promise.reject(new ConflictError('The revision moved'));
  }
}

class NotAJob extends BaseDelayedJob {}

const HOUR = 3_600_000;
const finished: DelayedJobFinished[] = [];
const later = (ms: number): Date => new Date(Date.now() + ms);

beforeEach(() => {
  delayedJobs.use(memoryDelayedStore());
  delayedJobs.hook({ finished: (e) => void finished.push(e) });
});

afterEach(() => {
  scheduledRounds.$testReset();
  backgroundWork.$testReset();
  settings.$testReset();
  delayedJobs.$testReset();
  ran.length = 0;
  contexts.length = 0;
  finished.length = 0;
});

/** Sets delayed settings for a test; the first read loads them, so it comes before the set. */
const setSettings = (values: Partial<DelayedSettings>): void => {
  settings.get(DelayedSettings);
  settings.$testSet(DelayedSettings, values);
};

/** Waits until the hooks heard `count` events; they are sent without waiting. */
const heard = async (count: number): Promise<void> => {
  for (let index = 0; index < 50 && finished.length < count; index++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe('delayed jobs', () => {
  test('[delayed-t21] runs a job at its time, not before, with its context, and removes it', async () => {
    const scheduled = await delayedJobs.schedule(GreetJob, {
      delayMs: 3 * HOUR,
      data: { name: 'ada' },
    });
    assert.equal(scheduled.outcome, 'added');
    assert.deepEqual(await delayedJobs.runDue(later(HOUR)), {
      ran: 0,
      skipped: 0,
      failed: 0,
      parked: 0,
      cancelled: 0,
    });
    const round = await delayedJobs.runDue(later(3 * HOUR + 1000));
    assert.equal(round.ran, 1);
    assert.deepEqual(ran, ['ada']);
    const [ctx] = contexts;
    assert.equal(ctx?.jobId, scheduled.id);
    assert.equal(ctx.attempt, 1);
    assert.equal(ctx.runAt.toISOString(), scheduled.runAt);
    assert.equal(ctx.job, nameOf(GreetJob));
    assert.equal(await delayedJobs.find(scheduled.id), undefined);
  });

  test('[delayed-t22] takes runAt only as ISO 8601 with a zone, and one of runAt and delayMs', async () => {
    const at = await delayedJobs.schedule(GreetJob, {
      runAt: '2026-11-26T12:00:00+03:00',
      data: { name: 'x' },
    });
    assert.equal(at.runAt, '2026-11-26T09:00:00.000Z');
    for (const runAt of ['2026-11-26T12:00:00', 'tomorrow', '2026-13-45T00:00:00Z']) {
      const error = await testTool.rejectionOf(
        delayedJobs.schedule(GreetJob, { runAt, data: { name: 'x' } }),
      );
      assert.ok(error instanceof InvalidRunAtError, runAt);
    }
    const both = await testTool.rejectionOf(
      delayedJobs.schedule(GreetJob, {
        runAt: '2026-11-26T12:00:00Z',
        delayMs: 1,
        data: { name: 'x' },
      } as never),
    );
    assert.equal((both as DeveloperError).code, 'leyyo.delayed.invalid-time');
    const negative = await testTool.rejectionOf(
      delayedJobs.schedule(GreetJob, { delayMs: -1, data: { name: 'x' } }),
    );
    assert.equal((negative as DeveloperError).code, 'leyyo.delayed.invalid-time');
  });

  test('[delayed-t23] a key gives one job per key on every pod: kept by default, replaced on demand', async () => {
    const first = await delayedJobs.schedule(GreetJob, {
      delayMs: HOUR,
      data: { name: 'a' },
      key: 'invoice:1',
    });
    const kept = await delayedJobs.schedule(GreetJob, {
      delayMs: 2 * HOUR,
      data: { name: 'b' },
      key: 'invoice:1',
    });
    assert.equal(kept.id, first.id);
    assert.equal(kept.outcome, 'kept');
    assert.equal(kept.runAt, first.runAt);
    const replaced = await delayedJobs.schedule(GreetJob, {
      delayMs: 2 * HOUR,
      data: { name: 'c' },
      key: 'invoice:1',
      onExists: 'replace',
    });
    assert.equal(replaced.outcome, 'replaced');
    assert.deepEqual((await delayedJobs.find(first.id))?.data, { name: 'c' });
    const empty = await testTool.rejectionOf(
      delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'x' }, key: ' ' }),
    );
    assert.equal((empty as DeveloperError).code, 'leyyo.delayed.invalid-key');
  });

  test('[delayed-t24] skips a job its check refuses, for good, and tells the hooks why', async () => {
    const scheduled = await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'gone' } });
    const round = await delayedJobs.runDue(later(1000));
    assert.equal(round.skipped, 1);
    assert.deepEqual(ran, []);
    assert.equal(await delayedJobs.find(scheduled.id), undefined);
    await heard(1);
    assert.equal(finished[0]?.outcome, 'skipped');
    assert.equal(finished[0].reason, 'record-gone');
    assert.equal(finished[0].jobId, scheduled.id);
  });

  test('[delayed-t25] tries a failed job again later, then parks it after its last try', async () => {
    const scheduled = await delayedJobs.schedule(FailingJob, { delayMs: 0, data: { n: 1 } });
    const first = await delayedJobs.runDue(later(1000));
    assert.equal(first.failed, 1);
    const waiting = await delayedJobs.find(scheduled.id);
    assert.equal(waiting?.attempt, 1);
    assert.equal(waiting.lastError?.name, 'ServiceUnavailableError');
    assert.equal(waiting.claimedBy, undefined);
    assert.ok(Date.parse(waiting.runAt) > Date.now());
    const second = await delayedJobs.runDue(later(HOUR));
    assert.equal(second.parked, 1);
    const parked = await delayedJobs.find(scheduled.id);
    assert.equal(parked?.attempt, 2);
    assert.notEqual(parked.parkedAt, undefined);
    assert.equal((await delayedJobs.runDue(later(10 * HOUR))).parked, 0);
  });

  test('[delayed-t26] a parked job waits again after a reschedule, with its tries back at 0', async () => {
    const scheduled = await delayedJobs.schedule(FailingJob, { delayMs: 0, data: { n: 1 } });
    await delayedJobs.runDue(later(1000));
    await delayedJobs.runDue(later(HOUR));
    await delayedJobs.reschedule(scheduled.id, { delayMs: 0 });
    const again = await delayedJobs.find(scheduled.id);
    assert.equal(again?.parkedAt, undefined);
    assert.equal(again?.attempt, 0);
  });

  test('[delayed-t27] cancels a waiting job, so it never runs, and tells the hooks', async () => {
    const scheduled = await delayedJobs.schedule(GreetJob, { delayMs: HOUR, data: { name: 'x' } });
    assert.equal(await delayedJobs.cancel(scheduled.id), 'done');
    assert.equal(await delayedJobs.cancel(scheduled.id), 'missing');
    assert.equal((await delayedJobs.runDue(later(2 * HOUR))).ran, 0);
    assert.deepEqual(ran, []);
    await heard(1);
    assert.equal(finished[0]?.outcome, 'cancelled');
  });

  test('[delayed-t28] refuses to change a job that is not there', async () => {
    const error = await testTool.rejectionOf(delayedJobs.reschedule('nope', { delayMs: 1 }));
    assert.ok(error instanceof DelayedJobNotFoundError);
  });

  test('[delayed-t29] refuses to move or cancel a job while it runs', async () => {
    const store = memoryDelayedStore();
    delayedJobs.$testReset();
    delayedJobs.use(store);
    const scheduled = await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'x' } });
    // Claimed by another pod: running until its claim ends.
    await store.claimDue({ now: later(1000), limit: 1, owner: 'other', until: later(HOUR) });
    const moved = await testTool.rejectionOf(delayedJobs.reschedule(scheduled.id, { delayMs: 1 }));
    assert.ok(moved instanceof DelayedJobRunningError);
    assert.equal(await delayedJobs.cancel(scheduled.id), 'running');
  });

  test('[delayed-t30] refuses a class that is not a delayed job, and works only with a store', async () => {
    const error = await testTool.rejectionOf(
      delayedJobs.schedule(NotAJob, { delayMs: 0, data: undefined }),
    );
    assert.equal((error as DeveloperError).code, 'leyyo.delayed.not-a-job');
    delayedJobs.$testReset();
    const noStore = await testTool.rejectionOf(
      delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'x' } }),
    );
    assert.equal((noStore as DeveloperError).code, 'leyyo.delayed.no-store');
  });

  test('[delayed-t31] takes one store only', () => {
    assert.throws(
      () => {
        delayedJobs.use(memoryDelayedStore());
      },
      (e: unknown) => e instanceof DeveloperError && e.code === 'leyyo.delayed.store-set',
    );
  });

  test('[delayed-t32] parks a job of a class this process does not know', async () => {
    const store = memoryDelayedStore();
    delayedJobs.$testReset();
    delayedJobs.use(store);
    await store.add(
      {
        id: 'old',
        job: 'gone.OldJob',
        data: null,
        runAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        attempt: 0,
      },
      'keep',
      new Date(),
    );
    const round = await delayedJobs.runDue(later(1000));
    assert.equal(round.parked, 1);
    assert.equal((await store.find('old'))?.lastError?.name, 'DeveloperError');
  });

  test('[delayed-t33] the runner runs due jobs on its own once started, and stops', async () => {
    await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'timed' } });
    await delayedJobs.start();
    for (let index = 0; index < 50 && ran.length === 0; index++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await delayedJobs.stop();
    assert.deepEqual(ran, ['timed']);
  });

  test('[delayed-t34] refuses to start without a store while job classes exist', async () => {
    delayedJobs.$testReset();
    const error = await testTool.rejectionOf(delayedJobs.start());
    assert.equal((error as DeveloperError).code, 'leyyo.delayed.no-store');
  });

  test('[delayed-t60] lists parked jobs in the shape of every list and corrects a page out of range', async () => {
    const scheduled = await delayedJobs.schedule(FailingJob, { delayMs: 0, data: { n: 1 } });
    await delayedJobs.runDue(later(1000));
    await delayedJobs.runDue(later(HOUR));
    const page = await delayedJobs.listParked({ limit: 500, offset: -3 });
    assert.deepEqual(page.pagination, { limit: 100, offset: 0, total: 1 });
    assert.equal(page.items[0]?.id, scheduled.id);
    assert.deepEqual((await delayedJobs.listParked()).pagination, {
      limit: 20,
      offset: 0,
      total: 1,
    });
  });

  test("[delayed-t62] parks a job at once when it fails for the caller's own error (4xx), which no try mends", async () => {
    const scheduled = await delayedJobs.schedule(WrongDataJob, { delayMs: 0, data: { n: 1 } });
    const round = await delayedJobs.runDue(later(1000));
    assert.equal(round.parked, 1);
    const parked = await delayedJobs.find(scheduled.id);
    assert.equal(parked?.attempt, 1);
    assert.equal(parked.lastError?.name, 'BadRequestError');
  });

  test('[delayed-t68] cancels the waiting jobs of a record reference at once', async () => {
    const a = await delayedJobs.schedule(OrderReminderJob, {
      delayMs: HOUR,
      data: { order: 'o1' },
    });
    const b = await delayedJobs.schedule(OrderReminderJob, {
      delayMs: HOUR,
      data: { order: 'o1' },
    });
    const other = await delayedJobs.schedule(OrderReminderJob, {
      delayMs: HOUR,
      data: { order: 'o2' },
    });
    assert.deepEqual((await delayedJobs.find(a.id))?.refs, ['shop.Order||o1']);
    assert.equal(await delayedJobs.cancelByRef('shop.Order||o1'), 2);
    assert.equal(await delayedJobs.find(a.id), undefined);
    assert.equal(await delayedJobs.find(b.id), undefined);
    assert.notEqual(await delayedJobs.find(other.id), undefined);
  });

  test('[delayed-t71] tries a conflict (409) again, since a later try reads again', async () => {
    const scheduled = await delayedJobs.schedule(ConflictJob, { delayMs: 0, data: { n: 1 } });
    assert.equal((await delayedJobs.runDue(later(1000))).failed, 1);
    const waiting = await delayedJobs.find(scheduled.id);
    assert.equal(waiting?.attempt, 1);
    assert.equal(waiting.parkedAt, undefined);
  });

  test('[delayed-t72] tick runs rounds until one finds less than a batch', async () => {
    setSettings({ batchSize: 2 });
    for (const name of ['a', 'b', 'c', 'd', 'e']) {
      await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name } });
    }
    const total = await delayedJobs.tick({ at: later(1000) });
    assert.equal(total.ran, 5);
    assert.deepEqual([...ran].sort(), ['a', 'b', 'c', 'd', 'e']);
  });

  test('[delayed-t73] tick stops at its deadline', async () => {
    setSettings({ batchSize: 1 });
    for (const name of ['a', 'b', 'c']) {
      await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name } });
    }
    const total = await delayedJobs.tick({ at: later(1000), deadline: new Date(0) });
    assert.equal(total.ran, 1);
  });

  test('[delayed-t74] without isTimed the started runner runs nothing on its own', async () => {
    setSettings({ isTimed: false });
    await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'untimed' } });
    await delayedJobs.start();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await delayedJobs.stop();
    assert.deepEqual(ran, []);
    assert.equal((await delayedJobs.tick({ at: later(1000) })).ran, 1);
  });

  test('[delayed-t75] the round leyyo.delayed of scheduledRounds ticks the untimed runner from the start until the drain', async () => {
    setSettings({ isTimed: false });
    const host = new DelayedHost();
    host.schedule();
    assert.ok(scheduledRounds.names.includes('leyyo.delayed'));
    await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'before' } });
    await scheduledRounds.run();
    assert.deepEqual(ran, []);
    await host.start();
    const report = await scheduledRounds.run();
    assert.equal(report.isOk, true);
    assert.deepEqual(ran, ['before']);
    await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'draining' } });
    await host.stop();
    await scheduledRounds.run();
    assert.deepEqual(ran, ['before']);
    host.unschedule();
    assert.ok(!scheduledRounds.names.includes('leyyo.delayed'));
  });

  test('[delayed-t76] the round of scheduledRounds runs nothing while the runner keeps its own timer', async () => {
    setSettings({ isTimed: true, intervalMs: 60_000 });
    const host = new DelayedHost();
    host.schedule();
    await host.start();
    await testTool.until(() => backgroundWork.pending === 0);
    await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'timed' } });
    await scheduledRounds.run();
    assert.deepEqual(ran, []);
    await host.stop();
    host.unschedule();
  });

  test('[delayed-t77] a round of the timer is pending work of backgroundWork until it ends', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    @DelayedJob()
    class SlowJob extends BaseDelayedJob<{ n: number }> {
      override run(): Promise<void> {
        ran.push('slow');
        return gate;
      }
    }
    await delayedJobs.schedule(SlowJob, { delayMs: 0, data: { n: 1 } });
    setSettings({ intervalMs: 60_000 });
    await delayedJobs.start();
    await testTool.until(() => ran.includes('slow'));
    assert.equal(backgroundWork.pending, 1);
    release();
    await backgroundWork.settle();
    assert.equal(backgroundWork.pending, 0);
    await delayedJobs.stop();
  });
});
