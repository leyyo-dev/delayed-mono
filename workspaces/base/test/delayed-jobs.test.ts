import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import type { DeveloperError } from '@leyyo/core';
import {
  backgroundWork,
  BadRequestError,
  callSignal,
  HandlerTimeoutError,
  Timeout,
  ConflictError,
  config,
  healthChecks,
  type HealthCheckSpec,
  logger,
  settings,
  type HookCall,
  Injectable,
  OnVerify,
  Container,
  nameOf,
  scheduledRounds,
  ServiceUnavailableError,
  timeLimits,
  developerWarnings,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  BaseDelayedJob,
  DelayedJob,
  DelayedJobNotFoundError,
  DelayedHost,
  DelayedJobRunningError,
  DelayedSettings,
  DelayedStoreTimeoutError,
  delayedJobs,
  delayedMetrics,
  InvalidRunAtError,
  type DelayedIsolation,
  type DelayedJobContext,
  type DelayedJobFinished,
  type DelayedStore,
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

const hungSignals: AbortSignal[] = [];

/** Never ends, whatever its signal says. */
@DelayedJob()
class HungJob extends BaseDelayedJob {
  override run(ctx: DelayedJobContext): Promise<void> {
    hungSignals.push(ctx.signal);
    return new Promise(() => undefined);
  }
}

const lateJob: { errors: unknown[]; calls: unknown[] } = { errors: [], calls: [] };

/** Ends when its signal says so, and notes what ended it and its outgoing calls. */
@DelayedJob()
class LateJob extends BaseDelayedJob {
  override async run(ctx: DelayedJobContext): Promise<void> {
    const call = callSignal.signal;
    await new Promise<void>((resolve) => {
      ctx.signal.addEventListener('abort', () => {
        resolve();
      });
    });
    lateJob.errors.push(ctx.signal.reason);
    lateJob.calls.push(call?.aborted === true ? call.reason : 'open');
  }
}

/** Takes longer than the setting allows, as its own limit says. */
@DelayedJob()
class PatientJob extends BaseDelayedJob {
  @Timeout(5_000)
  override async run(): Promise<void> {
    await testTool.settle(120);
    ran.push('slow');
  }
}

const longJob = { isRunning: false };

/** Runs until it is stopped, and some time more. */
@DelayedJob()
class LongJob extends BaseDelayedJob {
  override async run(ctx: DelayedJobContext): Promise<void> {
    longJob.isRunning = true;
    await testTool.until(() => ctx.signal.aborted);
    await testTool.settle(30);
    longJob.isRunning = false;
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

@DelayedJob()
class LeaseSlowJob extends BaseDelayedJob<{ name: string }> {
  override async run(ctx: DelayedJobContext<{ name: string }>): Promise<void> {
    ran.push(ctx.data.name);
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

@DelayedJob({ maxAttempts: 3 })
class CrashingJob extends BaseDelayedJob<{ n: number }> {
  override run(): Promise<void> {
    ran.push('crashing');
    return Promise.resolve();
  }
}

class NotAJob extends BaseDelayedJob {}

const HOUR = 3_600_000;
const finished: DelayedJobFinished[] = [];
const later = (ms: number): Date => new Date(Date.now() + ms);

beforeEach(() => {
  delayedJobs.attachMemory();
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
    delayedJobs.attach('main', store);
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
    // Without an attached store, a test makes the memory `main` at the first use.
    assert.equal(delayedJobs.isConfigured, false);
    await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'x' } });
    assert.equal(delayedJobs.isConfigured, true);
    testMatch.same(delayedJobs.names, ['main']);
  });

  test('[delayed-t31] takes a name once, in kebab-case, and knows only the names attached', () => {
    assert.throws(
      () => delayedJobs.attachMemory(),
      testMatch.error({ code: 'leyyo.delayed.name-taken' }),
    );
    assert.throws(
      () => delayedJobs.attach('Billing Jobs', memoryDelayedStore()),
      testMatch.error({ code: 'leyyo.delayed.invalid-name' }),
    );
    assert.throws(
      () => delayedJobs.getStore('billing'),
      testMatch.error({ code: 'leyyo.delayed.unknown' }),
    );
    const billing = delayedJobs.attach('billing', memoryDelayedStore());
    assert.equal(delayedJobs.getStore('billing'), billing);
    assert.equal(delayedJobs.findStore('other'), undefined);
  });

  test('[delayed-t32] parks a job of a class this process does not know', async () => {
    const store = memoryDelayedStore();
    delayedJobs.$testReset();
    delayedJobs.attach('main', store);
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

  test('[delayed-t128] the runner knows the jobs of the container it starts with, not every job class of the process', async () => {
    setSettings({ isTimed: false });
    const store = memoryDelayedStore();
    delayedJobs.$testReset();
    delayedJobs.attach('main', store);
    const now = new Date();
    for (const [id, job, data] of [
      ['greet', nameOf(GreetJob), { name: 'ada' }],
      ['remind', nameOf(OrderReminderJob), { order: 'o-1' }],
    ] as const) {
      await store.add(
        { id, job, data, runAt: now.toISOString(), createdAt: now.toISOString(), attempt: 0 },
        'keep',
        now,
      );
    }
    await delayedJobs.start({ container: new Container({ classes: [GreetJob] }) });
    onTestFinished(() => delayedJobs.stop());
    const round = await delayedJobs.runDue(later(1000));
    assert.equal(round.ran, 1);
    assert.equal(round.parked, 1);
    assert.deepEqual(ran, ['ada']);
    assert.equal((await store.find('remind'))?.lastError?.name, 'DeveloperError');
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

  test('[delayed-t34] starts on a memory main when job classes exist without a store', async () => {
    delayedJobs.$testReset();
    await delayedJobs.start();
    assert.equal(delayedJobs.isConfigured, true);
    await delayedJobs.stop();
  });

  test('[delayed-t126] refuses a memory main outside development and test unless a reason is given', async () => {
    onTestFinished(() => {
      config.$testReset();
    });
    const startWith = async (values: Record<string, string>): Promise<void> => {
      await delayedJobs.stop();
      delayedJobs.$testReset();
      config.$testReset();
      config.load({ sources: [testTool.source(values, 'env')] });
      await delayedJobs.start();
    };
    assert.equal(
      await testTool.rejectionCodeOf(startWith({ DEPLOY_ENV: 'production' })),
      'leyyo.delayed.memory-refused',
    );
    await startWith({ DEPLOY_ENV: 'production', DELAYED_MEMORY_REASON: 'a preview deploy' });
    assert.equal(delayedJobs.isConfigured, true);
    await delayedJobs.stop();
    delayedJobs.$testReset();
    delayedJobs.attachMemory('main', { memory: { reason: 'a demo' } });
    config.$testReset();
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'production' }, 'env')] });
    await delayedJobs.start();
    await delayedJobs.stop();
  });

  test('[delayed-t132] an empty reason of the option never hides the variable: the memory main runs and is logged once with the reason of the variable', async () => {
    onTestFinished(() => {
      config.$testReset();
    });
    const warned = vi.spyOn(developerWarnings, 'warn');
    onTestFinished(() => {
      warned.mockRestore();
    });
    delayedJobs.$testReset();
    delayedJobs.attachMemory('main', { memory: { reason: ' ' } });
    config.$testReset();
    config.load({
      sources: [
        testTool.source(
          { DEPLOY_ENV: 'production', DELAYED_MEMORY_REASON: 'a preview deploy' },
          'env',
        ),
      ],
    });
    await delayedJobs.start();
    await delayedJobs.stop();
    assert.deepEqual(
      warned.mock.calls
        .filter((c) => c[0] === 'leyyo.delayed.memory.exception')
        .map((c) => c[2]?.['reason']),
      ['a preview deploy'],
    );
  });

  test('[delayed-t133] in a process that never starts the runner the first use of a memory main is checked: refused without a reason and nothing kept, logged once with one', async () => {
    vi.stubEnv('DEPLOY_ENV', 'production');
    const warned = vi.spyOn(developerWarnings, 'warn');
    onTestFinished(() => {
      warned.mockRestore();
      vi.unstubAllEnvs();
      config.$testReset();
    });
    const logged = (): (Record<string, unknown> | undefined)[] =>
      warned.mock.calls.filter((c) => c[0] === 'leyyo.delayed.memory.exception').map((c) => c[2]);
    const remind = (order: string): Promise<unknown> =>
      delayedJobs.schedule(OrderReminderJob, { delayMs: HOUR, data: { order } });
    config.$testReset();
    delayedJobs.$testReset();
    const early = delayedJobs.attachMemory();
    // Before the config stage the variable cannot be read: nothing is decided yet.
    await remind('o-early');
    assert.deepEqual(logged(), []);
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'production' }, 'env')] });
    assert.equal(await testTool.rejectionCodeOf(remind('o-133')), 'leyyo.delayed.memory-refused');
    assert.equal(
      await testTool.rejectionCodeOf(delayedJobs.runDue(later(2 * HOUR))),
      'leyyo.delayed.memory-refused',
    );
    assert.deepEqual(await early.findByRef?.('shop.Order||o-133'), [], 'nothing is kept');

    delayedJobs.$testReset();
    const stated = delayedJobs.attachMemory('main', { memory: { reason: 'one pod' } });
    await remind('o-133');
    await remind('o-134');
    await delayedJobs.runDue();
    assert.equal((await stated.findByRef?.('shop.Order||o-133'))?.length, 1);
    assert.deepEqual(
      logged().map((i) => i?.['reason']),
      ['one pod'],
    );
    assert.match(String(logged()[0]?.['hint']), /taken as given and cannot be checked/);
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

  test('[delayed-t73] an expired cron deadline prevents even the first claim', async () => {
    delayedJobs.$testReset();
    const store = memoryDelayedStore();
    const claim = vi.spyOn(store, 'claimDue');
    delayedJobs.attach('main', store);
    await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'due' } });
    try {
      const total = await delayedJobs.tick({ at: later(1000), deadline: new Date(0) });
      assert.equal(total.ran, 0);
      assert.equal(claim.mock.calls.length, 0);
    } finally {
      claim.mockRestore();
    }
  });

  test.each(['claim', 'extend', 'check'] as const)(
    '[delayed-t114] a job stays pending when %s returns after the cron deadline',
    async (stage) => {
      delayedJobs.$testReset();
      const store = memoryDelayedStore();
      delayedJobs.attach('main', store);
      let now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      const advanceAfter = async <T>(work: Promise<T>): Promise<T> => {
        const value = await work;
        now += 101;
        return value;
      };
      const claimDue = store.claimDue.bind(store);
      const extendLease = store.extend.bind(store);
      const claim = vi.spyOn(store, 'claimDue');
      const extend = vi.spyOn(store, 'extend');
      const check = vi.spyOn(GreetJob.prototype, 'findSkipReason');
      if (stage === 'claim') {
        claim.mockImplementationOnce((options) => advanceAfter(claimDue(options)));
      } else if (stage === 'extend') {
        extend.mockImplementationOnce((...args) => advanceAfter(extendLease(...args)));
      } else {
        check.mockImplementationOnce(() => advanceAfter(Promise.resolve(undefined)));
      }
      try {
        const job = await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: stage } });
        assert.equal((await delayedJobs.tick({ deadline: new Date(now + 100) })).ran, 0);
        assert.deepEqual(ran, []);
        const pending = await store.find(job.id);
        assert.ok(pending);
        assert.equal(pending.attempt, 0);
        assert.equal(pending.claimedBy, undefined);
        assert.equal((await delayedJobs.runDue()).ran, 1);
      } finally {
        claim.mockRestore();
        extend.mockRestore();
        check.mockRestore();
        clock.mockRestore();
      }
    },
  );

  test('[delayed-t115] cron counts the handler that finishes after its deadline', async () => {
    setSettings({ batchSize: 2, concurrency: 1 });
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const run = vi.spyOn(GreetJob.prototype, 'run').mockImplementationOnce((ctx) => {
      ran.push(ctx.data.name);
      now += 101;
      return Promise.resolve();
    });
    try {
      await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'first' } });
      await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'second' } });
      assert.equal((await delayedJobs.tick({ deadline: new Date(now + 100) })).ran, 1);
      assert.equal(ran.length, 1);
      assert.equal((await delayedJobs.runDue()).ran, 1);
    } finally {
      run.mockRestore();
      clock.mockRestore();
    }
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

  test('[delayed-t104] the timer does not claim jobs until startup succeeds', async () => {
    vi.useFakeTimers();
    setSettings({ isTimed: true, intervalMs: 60_000 });
    let started = false;
    const host = new DelayedHost();

    try {
      await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'timed startup' } });
      await host.start({
        stage: 'ready',
        signal: new AbortController().signal,
        timeoutMs: 1000,
        isStartupComplete: () => started,
      });
      await vi.advanceTimersByTimeAsync(500);
      assert.deepEqual(ran, []);
      started = true;
      await vi.advanceTimersByTimeAsync(100);
      assert.deepEqual(ran, ['timed startup']);
    } finally {
      await host.stop();
      vi.useRealTimers();
    }
  });

  test('[delayed-t105] a failed verify hook rolls back the prepared runner and removes its tick', async () => {
    setSettings({ isTimed: true, intervalMs: 60_000 });
    await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'failed startup' } });

    @Injectable()
    class Refused {
      @OnVerify()
      check(): void {
        assert.ok(scheduledRounds.names.includes('leyyo.delayed'));
        throw new Error('injected verify failure');
      }
    }

    try {
      const lifecycle = testTool.lifecycle([DelayedHost, Refused]);
      await assert.rejects(lifecycle.start(), /verify hook Refused\.check failed/);
      assert.equal(lifecycle.state, 'failed');
      assert.ok(!scheduledRounds.names.includes('leyyo.delayed'));
      await testTool.settle(10);
      assert.deepEqual(ran, []);
    } finally {
      await delayedJobs.stop();
      config.$testReset();
    }
  });

  test('[delayed-t127] a start that fails its checks never opens the runner: it starts in @OnServe', async () => {
    setSettings({ isTimed: true, intervalMs: 60_000 });
    const start = vi.spyOn(delayedJobs, 'start');
    onTestFinished(() => {
      start.mockRestore();
    });

    @Injectable()
    class Refused {
      @OnVerify()
      check(): void {
        throw new Error('injected verify failure');
      }
    }

    try {
      await assert.rejects(testTool.lifecycle([DelayedHost, GreetJob, Refused]).start());
      assert.equal(start.mock.calls.length, 0);
    } finally {
      await delayedJobs.stop();
      config.$testReset();
    }
  });

  test('[delayed-t106] a scheduled tick waits for startup completion', async () => {
    setSettings({ isTimed: false });
    let started = false;
    const host = new DelayedHost();
    host.schedule();
    try {
      await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'scheduled startup' } });
      await host.start({
        stage: 'ready',
        signal: new AbortController().signal,
        timeoutMs: 1000,
        isStartupComplete: () => started,
      });
      await scheduledRounds.run();
      assert.deepEqual(ran, []);
      started = true;
      await scheduledRounds.run();
      assert.deepEqual(ran, ['scheduled startup']);
    } finally {
      await host.stop();
      host.unschedule();
    }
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
  describe('the drain waits for running jobs', () => {
    let started = Promise.withResolvers<AbortSignal>();
    let gate = Promise.withResolvers<undefined>();

    @DelayedJob()
    class DrainSlowJob extends BaseDelayedJob<{ n: number }> {
      override run(ctx: DelayedJobContext<{ n: number }>): Promise<void> {
        started.resolve(ctx.signal);
        return gate.promise;
      }
    }

    /** Starts a host whose one job runs until `release`, and waits until the job runs. */
    const startSlow = async (): Promise<{
      host: DelayedHost;
      signal: AbortSignal;
      release: () => void;
    }> => {
      started = Promise.withResolvers<AbortSignal>();
      gate = Promise.withResolvers<undefined>();
      const current = gate;
      await delayedJobs.schedule(DrainSlowJob, { delayMs: 0, data: { n: 1 } });
      setSettings({ intervalMs: 60_000 });
      const host = new DelayedHost();
      await host.start();
      const signal = await started.promise;
      return {
        host,
        signal,
        release: () => {
          current.resolve(undefined);
        },
      };
    };

    /** Stops the host and tells whether the stop has ended. */
    const stopping = (host: DelayedHost, call?: HookCall): { ended: () => boolean } => {
      let isEnded = false;
      void host.stop(call).then(() => {
        isEnded = true;
      });
      return { ended: () => isEnded };
    };

    const drain = (timeoutMs: number): HookCall => ({
      stage: 'drain',
      signal: new AbortController().signal,
      timeoutMs,
    });

    test('[delayed-t119] a direct stop waits for a running job with no time limit', async () => {
      const { host, signal, release } = await startSlow();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const stop = stopping(host);
        await vi.advanceTimersByTimeAsync(60_000);
        assert.equal(signal.aborted, true);
        assert.equal(stop.ended(), false);
        release();
        await vi.advanceTimersByTimeAsync(0);
        await testTool.flush();
        assert.equal(stop.ended(), true);
      } finally {
        release();
        vi.useRealTimers();
      }
    });

    test('[delayed-t120] a drain with a budget waits for a job that ends 3 s after the abort', async () => {
      const { host, release } = await startSlow();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const stop = stopping(host, drain(5000));
        await vi.advanceTimersByTimeAsync(3000);
        assert.equal(stop.ended(), false);
        release();
        await vi.advanceTimersByTimeAsync(0);
        await testTool.flush();
        assert.equal(stop.ended(), true);
      } finally {
        release();
        vi.useRealTimers();
      }
    });

    test('[delayed-t121] a drain with a budget gives up a tenth (at most 1 s) before the budget ends', async () => {
      const { host, release } = await startSlow();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const stop = stopping(host, drain(5000));
        await vi.advanceTimersByTimeAsync(4499);
        assert.equal(stop.ended(), false);
        await vi.advanceTimersByTimeAsync(1);
        await testTool.flush();
        assert.equal(stop.ended(), true);
      } finally {
        release();
        vi.useRealTimers();
        await backgroundWork.settle();
      }
    });
  });

  test('[delayed-t81] slow jobs past the lease never run twice beside a second runner', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    try {
      const store = memoryDelayedStore();
      delayedJobs.$testReset();
      delayedJobs.attach('main', store);
      setSettings({ concurrency: 2, batchSize: 100, leaseMs: 1000 });
      const names = ['a', 'b', 'c', 'd', 'e', 'f'];
      for (const name of names) {
        await delayedJobs.schedule(LeaseSlowJob, { delayMs: 0, data: { name } });
      }
      const round = delayedJobs.runDue();
      // Another pod: claims what is due every half second and runs it at once.
      const second: string[] = [];
      for (let index = 0; index < 30; index++) {
        await vi.advanceTimersByTimeAsync(500);
        const now = new Date();
        const claimed = await store.claimDue({
          now,
          limit: 10,
          owner: 'pod-2',
          until: new Date(now.getTime() + 1000),
        });
        for (const record of claimed) {
          second.push((record.data as { name: string }).name);
          await store.remove(record.id, 'pod-2');
        }
      }
      await round;
      const both = [...ran, ...second];
      assert.equal(new Set(both).size, both.length, `ran twice: ${both.join(', ')}`);
      assert.deepEqual([...both].sort(), names);
      assert.equal(ran.length, 2);
    } finally {
      vi.useRealTimers();
    }
  });

  test('[delayed-t82] claims only free workers, and a job whose claim was taken before it ran does not run', async () => {
    const inner = memoryDelayedStore();
    const limits: number[] = [];
    let isStolen = false;
    const store = Object.assign(Object.create(inner) as DelayedStore, {
      claimDue: async (options: Parameters<DelayedStore['claimDue']>[0]) => {
        limits.push(options.limit);
        const claimed = await inner.claimDue(options);
        if (!isStolen) {
          // Another pod takes them once their claims ended, before this pod starts them.
          isStolen = true;
          const after = new Date(options.until.getTime() + 1);
          await inner.claimDue({
            now: after,
            limit: claimed.length,
            owner: 'pod-2',
            until: later(HOUR),
          });
        }
        return claimed;
      },
    });
    delayedJobs.$testReset();
    delayedJobs.attach('main', store);
    setSettings({ concurrency: 2, batchSize: 100 });
    const first = await delayedJobs.schedule(GreetJob, {
      runAt: later(-3000).toISOString(),
      data: { name: 'a' },
    });
    await delayedJobs.schedule(GreetJob, {
      runAt: later(-2000).toISOString(),
      data: { name: 'b' },
    });
    await delayedJobs.schedule(GreetJob, {
      runAt: later(-1000).toISOString(),
      data: { name: 'c' },
    });
    const round = await delayedJobs.runDue(new Date());
    assert.equal(limits[0], 2);
    assert.ok(limits.every((i) => i <= 2));
    assert.deepEqual(ran, ['c']);
    assert.equal(round.ran, 1);
    const taken = await inner.find(first.id);
    assert.equal(taken?.claimedBy, 'pod-2');
    assert.equal(taken.attempt, 2);
  });

  test('[delayed-t83] a job whose tries ended their process is parked after its last try, not run again', async () => {
    const store = memoryDelayedStore();
    delayedJobs.$testReset();
    delayedJobs.attach('main', store);
    const scheduled = await delayedJobs.schedule(CrashingJob, { delayMs: 0, data: { n: 1 } });
    // Three pods claimed it and died while it ran: nothing was written after their tries.
    for (let index = 1; index <= 3; index++) {
      await store.claimDue({
        now: later(index * HOUR),
        limit: 1,
        owner: `dead-${String(index)}`,
        until: later(index * HOUR + 1000),
      });
    }
    const round = await delayedJobs.runDue(later(10 * HOUR));
    assert.equal(round.parked, 1);
    assert.deepEqual(ran, []);
    const parked = await store.find(scheduled.id);
    assert.notEqual(parked?.parkedAt, undefined);
    assert.equal(parked?.attempt, 3);
    assert.equal(parked.lastError?.name, 'DelayedJobLostError');
    assert.equal((await delayedJobs.runDue(later(20 * HOUR))).parked, 0);
    assert.deepEqual(ran, []);
  });

  test('[delayed-t101] a job of a pod that died waits until its claim ends, then another pod runs it', async () => {
    const store = memoryDelayedStore();
    delayedJobs.$testReset();
    delayedJobs.attach('main', store);
    const scheduled = await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'ada' } });
    // A pod claimed it and died while it ran: nothing was written after its claim.
    await store.claimDue({ now: later(1000), limit: 1, owner: 'dead', until: later(HOUR) });
    assert.equal((await delayedJobs.runDue(later(HOUR - 1000))).ran, 0);
    assert.deepEqual(ran, []);
    assert.equal((await delayedJobs.runDue(later(HOUR + 1000))).ran, 1);
    assert.deepEqual(ran, ['ada']);
    assert.equal(await store.find(scheduled.id), undefined);
  });

  test('[delayed-t109] a pending renewal never overlaps and drain stops future renewals', async () => {
    const entered = Promise.withResolvers<AbortSignal>();
    const finishJob = Promise.withResolvers<undefined>();
    const finishRenewal = Promise.withResolvers<boolean>();
    @DelayedJob()
    class DrainingLeaseJob extends BaseDelayedJob<{ n: number }> {
      override run(ctx: DelayedJobContext<{ n: number }>): Promise<void> {
        entered.resolve(ctx.signal);
        return finishJob.promise;
      }
    }

    const store = memoryDelayedStore();
    const extend = store.extend.bind(store);
    const renewals = vi
      .spyOn(store, 'extend')
      .mockImplementationOnce(extend)
      .mockReturnValueOnce(finishRenewal.promise);
    delayedJobs.$testReset();
    delayedJobs.attach('main', store);
    setSettings({ leaseMs: 3000 });
    await delayedJobs.schedule(DrainingLeaseJob, { delayMs: 0, data: { n: 1 } });

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const round = delayedJobs.runDue();
    try {
      const signal = await entered.promise;
      await vi.advanceTimersByTimeAsync(3000);
      const duringPending = renewals.mock.calls.length;
      await delayedJobs.stop();
      assert.equal(signal.aborted, true);
      finishRenewal.resolve(true);
      await vi.advanceTimersByTimeAsync(3000);
      assert.equal(renewals.mock.calls.length, duringPending);
      assert.equal(duringPending, 2);
    } finally {
      finishRenewal.resolve(true);
      finishJob.resolve(undefined);
      await round;
      vi.useRealTimers();
      renewals.mockRestore();
    }
  });

  test.each(['claim', 'extend'] as const)(
    '[delayed-t110] drain prevents a job from starting after a pending %s',
    async (stage) => {
      delayedJobs.$testReset();
      const store = memoryDelayedStore();
      delayedJobs.attach('main', store);
      const entered = Promise.withResolvers<undefined>();
      const resume = Promise.withResolvers<undefined>();
      const afterWrite = async <T>(write: Promise<T>): Promise<T> => {
        const result = await write;
        entered.resolve(undefined);
        await resume.promise;
        return result;
      };
      const claim = store.claimDue.bind(store);
      const extend = store.extend.bind(store);
      if (stage === 'claim') {
        vi.spyOn(store, 'claimDue').mockImplementationOnce((options) => afterWrite(claim(options)));
      } else {
        vi.spyOn(store, 'extend').mockImplementationOnce((...args) => afterWrite(extend(...args)));
      }
      const job = await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: stage } });
      const round = delayedJobs.runDue();
      try {
        await entered.promise;
        await delayedJobs.stop();
        resume.resolve(undefined);
        assert.equal((await round).ran, 0);
        assert.deepEqual(ran, []);
        const pending = await store.find(job.id);
        assert.ok(pending);
        assert.equal(pending.attempt, 0);
        assert.equal(pending.claimedBy, undefined);
        assert.equal((await delayedJobs.runDue()).ran, 1);
      } finally {
        resume.resolve(undefined);
        await round;
      }
    },
  );

  test('[delayed-t112] a precondition completing after drain cannot start the job handler', async () => {
    const checked = Promise.withResolvers<AbortSignal>();
    const resume = Promise.withResolvers<undefined>();
    let calls = 0;
    @DelayedJob()
    class DrainingCheckJob extends BaseDelayedJob<{ n: number }> {
      override findSkipReason(ctx: DelayedJobContext<{ n: number }>): Promise<undefined> {
        checked.resolve(ctx.signal);
        return resume.promise;
      }

      override run(): Promise<void> {
        calls++;
        return Promise.resolve();
      }
    }

    const job = await delayedJobs.schedule(DrainingCheckJob, { delayMs: 0, data: { n: 1 } });
    const round = delayedJobs.runDue();
    try {
      const signal = await checked.promise;
      await delayedJobs.stop();
      assert.equal(signal.aborted, true);
      resume.resolve(undefined);
      assert.equal((await round).ran, 0);
      assert.equal(calls, 0);
      assert.equal((await delayedJobs.find(job.id))?.attempt, 0);
    } finally {
      resume.resolve(undefined);
      await round;
    }
  });

  test('[delayed-t118] a job released unstarted after drain is not counted as started', async () => {
    const checked = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    const started = vi.spyOn(delayedMetrics, 'started');
    onTestFinished(() => {
      started.mockRestore();
    });
    @DelayedJob()
    class UncountedCheckJob extends BaseDelayedJob<{ n: number }> {
      override findSkipReason(): Promise<undefined> {
        checked.resolve(undefined);
        return resume.promise;
      }

      override run(): Promise<void> {
        return Promise.resolve();
      }
    }

    await delayedJobs.schedule(UncountedCheckJob, { delayMs: 0, data: { n: 1 } });
    const round = delayedJobs.runDue();
    try {
      await checked.promise;
      await delayedJobs.stop();
      resume.resolve(undefined);
      assert.equal((await round).ran, 0);
      assert.equal(started.mock.calls.length, 0);
      // The job left pending runs in the next round, and that try is counted once.
      assert.equal((await delayedJobs.runDue()).ran, 1);
      assert.deepEqual(
        started.mock.calls.map((c) => c[0]),
        [nameOf(UncountedCheckJob)],
      );
    } finally {
      resume.resolve(undefined);
      await round;
    }
  });

  test('[delayed-t113] host drain returns within budget while a timed job ignores cancellation', async () => {
    const entered = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<undefined>();
    @DelayedJob()
    class IgnoringDrainJob extends BaseDelayedJob<{ n: number }> {
      override run(ctx: DelayedJobContext<{ n: number }>): Promise<void> {
        entered.resolve(ctx.signal);
        return finish.promise;
      }
    }

    await delayedJobs.schedule(IgnoringDrainJob, { delayMs: 0, data: { n: 1 } });
    const host = new DelayedHost();
    await host.start();
    try {
      const signal = await entered.promise;
      const stopping = host.stop({
        stage: 'drain',
        signal: new AbortController().signal,
        timeoutMs: 20,
      });
      const exceeded = await timeLimits.outlasts(stopping, 200);
      finish.resolve(undefined);
      await stopping;
      assert.equal(signal.aborted, true);
      assert.equal(exceeded, false);
    } finally {
      finish.resolve(undefined);
      await backgroundWork.settle();
      await host.stop();
    }
  });

  test('[delayed-t116] a later claim error keeps the round pending until active work settles', async () => {
    delayedJobs.$testReset();
    const store = memoryDelayedStore();
    delayedJobs.attach('main', store);
    setSettings({ batchSize: 3, concurrency: 2 });
    const finish = Promise.withResolvers<undefined>();
    const rejectedClaim = Promise.withResolvers<undefined>();
    const failure = new Error('claim failed');
    const claim = store.claimDue.bind(store);
    const claims = vi
      .spyOn(store, 'claimDue')
      .mockImplementationOnce(claim)
      .mockImplementationOnce(() => {
        rejectedClaim.resolve(undefined);
        return Promise.reject(failure);
      });
    const run = vi
      .spyOn(GreetJob.prototype, 'run')
      .mockImplementation((ctx) => (ctx.data.name === 'slow' ? finish.promise : Promise.resolve()));
    const slow = await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'slow' } });
    await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'fast' } });
    const round = delayedJobs.runDue();
    const rejection = assert.rejects(round, (error: unknown) => error === failure);
    try {
      await rejectedClaim.promise;
      const stillRunning = await timeLimits.outlasts(round, 10);
      finish.resolve(undefined);
      await rejection;
      assert.equal(stillRunning, true);
      assert.equal(await store.find(slow.id), undefined);
    } finally {
      finish.resolve(undefined);
      await rejection;
      claims.mockRestore();
      run.mockRestore();
    }
  });

  test('[delayed-t102] a cancel never stops a running job; its signal is aborted when the pod loses the claim or stops', async () => {
    const signals: AbortSignal[] = [];
    @DelayedJob()
    class UntilAbortedJob extends BaseDelayedJob<{ n: number }> {
      override run(ctx: DelayedJobContext<{ n: number }>): Promise<void> {
        signals.push(ctx.signal);
        return new Promise((resolve) => {
          ctx.signal.addEventListener('abort', () => {
            resolve();
          });
        });
      }
    }
    const inner = memoryDelayedStore();
    let isLost = false;
    const store = Object.assign(Object.create(inner) as DelayedStore, {
      extend: (...args: Parameters<DelayedStore['extend']>) =>
        isLost ? Promise.resolve(false) : inner.extend(...args),
    });
    delayedJobs.$testReset();
    delayedJobs.attach('main', store);
    setSettings({ leaseMs: 30, intervalMs: 60_000 });
    const first = await delayedJobs.schedule(UntilAbortedJob, { delayMs: 0, data: { n: 1 } });
    const round = delayedJobs.runDue();
    await testTool.until(() => signals.length === 1);
    assert.equal(await delayedJobs.cancel(first.id), 'running');
    // The claim is held again every 10 ms meanwhile; the cancel did not reach the run.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(signals[0]?.aborted, false);
    isLost = true;
    await testTool.until(() => signals[0]?.aborted === true);
    await round;
    isLost = false;
    await delayedJobs.schedule(UntilAbortedJob, { delayMs: 0, data: { n: 2 } });
    await delayedJobs.start();
    await testTool.until(() => signals.length === 2);
    assert.equal(signals[1]?.aborted, false);
    await delayedJobs.stop();
    assert.equal(signals[1].aborted, true);
  });
});

describe('the tenant of a job', () => {
  /** The tenant of the active call, as an application's context reader keeps it. */
  const tenantOf = new AsyncLocalStorage<Readonly<Record<string, string>>>();
  const isolation: DelayedIsolation = {
    capture: () => tenantOf.getStore(),
    runIn: (values, work) => tenantOf.run(values, work),
  };
  /** The tenant each greeting ran as. */
  const ranAs: (string | undefined)[] = [];

  @DelayedJob()
  class TenantGreetJob extends BaseDelayedJob<{ name: string }> {
    override run(): Promise<void> {
      ranAs.push(tenantOf.getStore()?.['tenant']);
      return Promise.resolve();
    }
  }

  afterEach(() => {
    ranAs.length = 0;
  });

  test('[delayed-t84] a job keeps the tenant of the call that scheduled it and runs in it, wherever the round runs', async () => {
    delayedJobs.useIsolation(isolation);
    const scheduled = await tenantOf.run({ tenant: 'shop-a' }, () =>
      delayedJobs.schedule(TenantGreetJob, { delayMs: HOUR, data: { name: 'ada' } }),
    );
    // The job is given out with its plain data and its tenant; never the caller's identity.
    testMatch.like(await delayedJobs.find(scheduled.id), {
      data: { name: 'ada' },
      isolation: { tenant: 'shop-a' },
    });
    // The abuse case: the round runs in a call of another tenant (a job of shop B), or in none.
    await tenantOf.run({ tenant: 'shop-b' }, () => delayedJobs.runDue(later(2 * HOUR)));
    testMatch.same(ranAs, ['shop-a']);
    // A job scheduled without a tenant keeps none and runs as the round does.
    const plain = await delayedJobs.schedule(TenantGreetJob, {
      delayMs: HOUR,
      data: { name: 'bo' },
    });
    assert.equal('isolation' in ((await delayedJobs.find(plain.id)) ?? {}), false);
    await delayedJobs.runDue(later(2 * HOUR));
    testMatch.same(ranAs, ['shop-a', undefined]);
  });

  test('[delayed-t85] a key is one per tenant, and a tenant job in a process without the isolation is parked, never run as no tenant', async () => {
    delayedJobs.useIsolation(isolation);
    const input = { delayMs: HOUR, data: { name: 'ada' }, key: 'greet:ada' };
    const plain = await delayedJobs.schedule(TenantGreetJob, input);
    const ofA = await tenantOf.run({ tenant: 'shop-a' }, () =>
      delayedJobs.schedule(TenantGreetJob, input),
    );
    // The abuse case: shop B uses the key of shop A; its job is its own, A's is kept as it was.
    const ofB = await tenantOf.run({ tenant: 'shop-b' }, () =>
      delayedJobs.schedule(TenantGreetJob, { ...input, onExists: 'replace' }),
    );
    testMatch.same([plain.outcome, ofA.outcome, ofB.outcome], ['added', 'added', 'added']);
    assert.equal(new Set([plain.id, ofA.id, ofB.id]).size, 3);
    testMatch.like(await delayedJobs.find(ofA.id), { isolation: { tenant: 'shop-a' } });
    // A pod that never called useIsolation (a misconfigured worker) does not run them.
    const store = memoryDelayedStore();
    delayedJobs.$testReset();
    delayedJobs.attach('main', store);
    const kept = await tenantOf.run({ tenant: 'shop-a' }, async () => {
      delayedJobs.useIsolation(isolation);
      return delayedJobs.schedule(TenantGreetJob, { delayMs: HOUR, data: { name: 'cy' } });
    });
    delayedJobs.$testReset();
    delayedJobs.attach('main', store);
    testMatch.like(await delayedJobs.runDue(later(2 * HOUR)), { ran: 0, parked: 1 });
    testMatch.same(ranAs, []);
    testMatch.like(await delayedJobs.find(kept.id), { lastError: { name: 'DeveloperError' } });
  });
});

describe('a store that does not answer', () => {
  /** A memory `main` whose claims do what `claim` says, given their number, 1 for the first. */
  const attachClaims = (
    claim: (call: number, own: () => ReturnType<DelayedStore['claimDue']>) => unknown,
  ): { store: DelayedStore; calls: number[] } => {
    delayedJobs.$testReset();
    const store = memoryDelayedStore();
    const calls: number[] = [];
    const own = store.claimDue.bind(store);
    vi.spyOn(store, 'claimDue').mockImplementation((options) => {
      calls.push(Date.now());
      return claim(calls.length, () => own(options)) as ReturnType<DelayedStore['claimDue']>;
    });
    delayedJobs.attach('main', store);
    return { store, calls };
  };
  const never = (): Promise<never> => new Promise<never>(() => undefined);

  test('[delayed-t142] a claim that never answers ends in time, and the next rounds run the jobs', async () => {
    setSettings({ intervalMs: 20, storeTimeoutMs: 50 });
    const { calls } = attachClaims((call, own) => (call === 1 ? never() : own()));
    const lines = logger.$testCapture();
    onTestFinished(() => {
      logger.$testReset();
    });
    await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'after' } });
    await delayedJobs.start();
    await vi.waitFor(
      () => {
        assert.deepEqual(ran, ['after']);
      },
      { timeout: 2000 },
    );
    assert.ok(calls.length >= 2);
    const [warned] = lines.filter((l) => l.message.startsWith('a round of delayed jobs failed'));
    testMatch.like(warned, { level: 'warn', error: { name: nameOf(DelayedStoreTimeoutError) } });
    await delayedJobs.stop();
  });

  test('[delayed-t143] failing rounds wait longer each time and warn once, until one ends well', async () => {
    setSettings({ intervalMs: 20 });
    let isDown = true;
    const { calls } = attachClaims((_call, own) =>
      isDown ? Promise.reject(new ServiceUnavailableError('store down')) : own(),
    );
    const lines = logger.$testCapture();
    onTestFinished(() => {
      logger.$testReset();
    });
    await delayedJobs.start();
    await testTool.settle(700);
    // Every 20 ms it would be some 30 rounds; doubling from 20 ms, about 6.
    assert.ok(calls.length >= 4 && calls.length <= 8, `rounds: ${String(calls.length)}`);
    const warned = (): number => lines.filter((l) => l.level === 'warn').length;
    assert.equal(warned(), 1);
    isDown = false;
    const before = calls.length;
    await vi.waitFor(
      () => {
        assert.ok(calls.length >= before + 4);
      },
      { timeout: 3000 },
    );
    assert.equal(lines.filter((l) => l.message.endsWith('run again')).length, 1);
    isDown = true;
    await vi.waitFor(() => {
      assert.equal(warned(), 2);
    });
    await delayedJobs.stop();
  });

  test('[delayed-t144] the health check of the runner is DOWN while its rounds fail', async () => {
    healthChecks.$testReset();
    onTestFinished(() => {
      healthChecks.$testReset();
    });
    const checks: HealthCheckSpec[] = [];
    healthChecks.use({
      register: (check) => void checks.push(check),
      check: () => Promise.resolve({ status: 'UP' }),
    });
    setSettings({ intervalMs: 20, storeTimeoutMs: 40 });
    let isHung = true;
    attachClaims((_call, own) => (isHung ? never() : own()));
    await delayedJobs.start();
    const [check] = checks;
    testMatch.like(check, { name: 'delayed', critical: false });
    const read = (): Promise<unknown> | undefined => check?.check(new AbortController().signal);
    testMatch.like(await read(), { status: 'UP', details: { isStarted: true, failedRounds: 0 } });
    await testTool.settle(100);
    testMatch.like(await read(), { status: 'DOWN' });
    isHung = false;
    await vi.waitFor(async () => {
      testMatch.like(await read(), { status: 'UP', details: { failedRounds: 0 } });
    });
    await delayedJobs.stop();
    testMatch.like(await read(), { status: 'UP', details: { isStarted: false } });
  });

  test('[delayed-t145] a schedule on a store that never answers fails in time', async () => {
    setSettings({ storeTimeoutMs: 40 });
    const { store } = attachClaims((_call, own) => own());
    vi.spyOn(store, 'add').mockImplementation(never);
    const error = await testTool.rejectionOf(
      delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'x' } }),
    );
    assert.ok(error instanceof DelayedStoreTimeoutError);
    testMatch.like(error.params, { op: 'add', timeoutMs: 40 });
  });

  test('[delayed-t146] the jobs of a claim that comes after its time are given back, their try not counted', async () => {
    setSettings({ storeTimeoutMs: 30 });
    attachClaims(async (call, own) => {
      if (call === 1) {
        await testTool.settle(80);
      }
      return own();
    });
    const { id } = await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'late' } });
    const error = await testTool.rejectionOf(delayedJobs.runDue());
    assert.ok(error instanceof DelayedStoreTimeoutError);
    await testTool.settle(100);
    const job = await delayedJobs.find(id);
    assert.equal(job?.claimedBy, undefined);
    assert.equal(job?.attempt, 0);
    testMatch.like(await delayedJobs.runDue(), { ran: 1 });
  });

  test('[delayed-t148] an end that cannot be written is tried again, so the job that ran does not run twice', async () => {
    const { store } = attachClaims((_call, own) => own());
    const remove = store.remove.bind(store);
    let tries = 0;
    vi.spyOn(store, 'remove').mockImplementation((id, owner) =>
      ++tries < 3 ? Promise.reject(new ServiceUnavailableError('store down')) : remove(id, owner),
    );
    const { id } = await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'once' } });
    testMatch.like(await delayedJobs.runDue(), { ran: 1, failed: 0 });
    assert.equal(tries, 3);
    assert.equal(await delayedJobs.find(id), undefined);
    testMatch.like(await delayedJobs.runDue(later(HOUR)), { ran: 0 });
    assert.deepEqual(ran, ['once']);
  });

  test('[delayed-t157] a stop while an end waits to be written again writes it once more, so nothing runs twice', async () => {
    for (const [write, job, data] of [
      ['remove', GreetJob, { name: 'done' }],
      ['retry', FailingJob, { n: 1 }],
      ['park', WrongDataJob, { n: 1 }],
    ] as const) {
      setSettings({ intervalMs: 10 });
      const { store } = attachClaims((_call, own) => own());
      const own = (store[write] as (...args: unknown[]) => Promise<never>).bind(store);
      let tries = 0;
      const writes = vi.spyOn(store, write);
      writes.mockImplementation((...args: unknown[]) =>
        ++tries === 1 ? Promise.reject(new ServiceUnavailableError('store down')) : own(...args),
      );
      await delayedJobs.schedule(job as typeof GreetJob, { delayMs: 0, data: data as never });
      await delayedJobs.start();
      await testTool.until(() => tries === 1);
      // Long before the 500 ms of the first wait are over.
      await delayedJobs.stop();
      assert.equal(tries, 2, write);
      const wrote = writes.mock.settledResults.at(-1);
      assert.equal(wrote?.type, 'fulfilled', write);
    }
  });

  test('[delayed-t151] a job that never ends keeps one place; the jobs due after it still run', async () => {
    settings.get(DelayedSettings);
    settings.$testSet(DelayedSettings, { intervalMs: 10, concurrency: 2 });
    onTestFinished(() => {
      settings.$testReset();
    });
    await delayedJobs.schedule(HungJob, { delayMs: 0, data: {} });
    await delayedJobs.start();
    await testTool.until(() => hungSignals.length === 1);
    for (const name of ['a', 'b', 'c']) {
      await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name } });
      await testTool.settle(20);
    }
    await testTool.until(() => ran.length === 3, { timeoutMs: 1000 });
    assert.deepEqual(ran, ['a', 'b', 'c']);
    // The stop tells the job, and waits for it no longer than it may.
    await delayedJobs.stop(30);
    assert.equal(hungSignals[0]?.aborted, true);
    assert.equal(hungSignals.length, 1);
  });

  test('[delayed-t152] the stop waits for a job its round left running', async () => {
    settings.get(DelayedSettings);
    settings.$testSet(DelayedSettings, { intervalMs: 10 });
    onTestFinished(() => {
      settings.$testReset();
    });
    const { id } = await delayedJobs.schedule(LongJob, { delayMs: 0, data: {} });
    await delayedJobs.start();
    await testTool.until(() => longJob.isRunning);
    await testTool.settle(50);
    await delayedJobs.stop();
    assert.equal(longJob.isRunning, false);
    assert.equal(await delayedJobs.find(id), undefined);
  });

  test('[delayed-t159] a try that runs longer than jobTimeoutMs fails, and its place is free', async () => {
    setSettings({ jobTimeoutMs: 40, concurrency: 1 });
    onTestFinished(() => {
      settings.$testReset();
    });
    lateJob.errors.length = 0;
    lateJob.calls.length = 0;
    const told = await delayedJobs.schedule(LateJob, { delayMs: 0, data: {} });
    testMatch.like(await delayedJobs.runDue(), { failed: 1, ran: 0 });
    // Told with the error of the limit, its outgoing calls too.
    assert.ok(lateJob.errors[0] instanceof HandlerTimeoutError);
    assert.ok(lateJob.calls[0] instanceof HandlerTimeoutError);
    testMatch.like(await delayedJobs.find(told.id), {
      attempt: 1,
      lastError: { name: HandlerTimeoutError.name },
    });
    await delayedJobs.cancel(told.id);
    // One that ignores its signal is given up after its grace: the next job gets the only place.
    await delayedJobs.schedule(HungJob, { delayMs: 0, data: {} });
    testMatch.like(await delayedJobs.runDue(), { failed: 1 });
    await delayedJobs.schedule(GreetJob, { delayMs: 0, data: { name: 'next' } });
    testMatch.like(await delayedJobs.runDue(), { ran: 1 });
    assert.deepEqual(ran, ['next']);
  });

  test('[delayed-t160] a longer @Timeout of the job wins over jobTimeoutMs, and 0 is no limit', async () => {
    setSettings({ jobTimeoutMs: 30 });
    onTestFinished(() => {
      settings.$testReset();
    });
    await delayedJobs.schedule(PatientJob, { delayMs: 0, data: {} });
    testMatch.like(await delayedJobs.runDue(), { ran: 1, failed: 0 });
    setSettings({ jobTimeoutMs: 0 });
    lateJob.errors.length = 0;
    await delayedJobs.schedule(LateJob, { delayMs: 0, data: {} });
    const round = delayedJobs.runDue();
    await testTool.settle(80);
    assert.deepEqual(lateJob.errors, []);
    await delayedJobs.stop();
    await round;
  });

  test('[delayed-t161] a lost claim ends the outgoing calls of a job, a stop does not', async () => {
    onTestFinished(() => {
      settings.$testReset();
    });
    lateJob.errors.length = 0;
    lateJob.calls.length = 0;
    setSettings({ leaseMs: 60 });
    let calls = 0;
    // The claim is held before the job runs and lost at its first renewal.
    const { store } = attachClaims((_call, own) => own());
    const extend = store.extend.bind(store);
    vi.spyOn(store, 'extend').mockImplementation((...args) =>
      ++calls === 1 ? extend(...args) : Promise.resolve(false),
    );
    await delayedJobs.schedule(LateJob, { delayMs: 0, data: {} });
    await delayedJobs.runDue();
    assert.ok(lateJob.errors[0] instanceof ServiceUnavailableError);
    assert.ok(lateJob.calls[0] instanceof ServiceUnavailableError);
    vi.restoreAllMocks();
    setSettings({ leaseMs: 60_000 });
    await delayedJobs.schedule(LateJob, { delayMs: 0, data: {} });
    const round = delayedJobs.runDue();
    await testTool.settle(30);
    await delayedJobs.stop();
    await round;
    assert.equal(lateJob.calls[1], 'open');
  });

  test('[delayed-t153] data shaped like the envelope of a tenant is data: it never names the tenant of its job', async () => {
    const seen: unknown[] = [];
    delayedJobs.useIsolation({
      capture: () => undefined,
      runIn: (values, work) => {
        seen.push(values);
        return work();
      },
    });
    const data = { leyyoIsolated: { isolation: { tenant: 'victim' }, data: { name: 'x' } } };
    const { id } = await delayedJobs.schedule(GreetJob, { delayMs: 0, data: data as never });
    const found = await delayedJobs.find(id);
    assert.equal(found?.isolation, undefined);
    assert.deepEqual(found?.data, data);
    testMatch.like(await delayedJobs.runDue(later(1)), { ran: 1 });
    assert.deepEqual(seen, []);
    assert.deepEqual(contexts.at(-1)?.data, data);
  });

  test('[delayed-t154] a key without a tenant never names the job of a tenant', async () => {
    let tenant: string | undefined = 'acme';
    delayedJobs.useIsolation({
      capture: () => (tenant === undefined ? undefined : { tenant }),
      runIn: (_values, work) => work(),
    });
    const input = { delayMs: HOUR, onExists: 'replace' } as const;
    const add = (key: string, name: string): Promise<{ id: string; outcome: string }> =>
      delayedJobs.schedule(GreetJob, { ...input, key, data: { name } });
    const own = await add('x', 'acme');
    tenant = undefined;
    const ids = new Set([own.id]);
    for (const key of ['x#tenant=acme', 'x#tenant=acme#', 'x#', 'x', 'x#1']) {
      const other = await add(key, 'other');
      assert.equal(other.outcome, 'added', key);
      ids.add(other.id);
    }
    assert.equal(ids.size, 6);
    testMatch.like(await delayedJobs.find(own.id), {
      data: { name: 'acme' },
      isolation: { tenant: 'acme' },
    });
  });
});
