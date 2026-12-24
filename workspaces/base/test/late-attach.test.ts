import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  config,
  Container,
  defineUnit,
  Fqn,
  logger,
  ServiceUnavailableError,
  settings,
  testResets,
} from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  BaseDelayedJob,
  DelayedHost,
  DelayedJob,
  delayedJobs,
  DelayedSettings,
  type DelayedJobRecord,
  type DelayedStore,
} from '@leyyo/delayed';
import { memoryDelayedStore } from '@leyyo/delayed/testing';

beforeEach(() => {
  config.load({ sources: [testTool.source()] });
});

afterEach(async () => {
  await delayedJobs.stop();
  await testResets.$testRun();
  settings.$testReset();
  config.$testReset();
});

/** A store with a table on the memory one: what the start called, and a failure to open with. */
interface TableStore {
  readonly store: DelayedStore;
  readonly calls: string[];
  failure: Error | undefined;
  gate: Promise<void> | undefined;
}

function tableStore(): TableStore {
  const store = memoryDelayedStore();
  const open = store.open.bind(store);
  const made: TableStore = { store, calls: [], failure: undefined, gate: undefined };
  store.applySchema = async () => {
    made.calls.push('applySchema');
    await made.gate;
  };
  store.open = async () => {
    made.calls.push('open');
    if (made.failure !== undefined) {
      throw made.failure;
    }
    await open();
  };
  return made;
}

// The container of these lifecycles sees no @DelayedJob class: without a store the host starts
// nothing.
describe('a store of delayed jobs attached after the start (record-39)', () => {
  test('[delayed-t134] a main attached while the application runs gets its table, is opened and its runner claims; the drain stops it', async () => {
    const lifecycle = testTool.lifecycle([DelayedHost]);
    await lifecycle.start();
    assert.equal(delayedJobs.isStarted, false);
    const late = tableStore();
    const claim = vi.spyOn(late.store, 'claimDue');
    try {
      delayedJobs.attach('main', late.store);
      await testTool.until(() => claim.mock.calls.length > 0);
      assert.deepEqual(late.calls, ['applySchema', 'open']);
      assert.equal(delayedJobs.isStarted, true);
    } finally {
      await lifecycle.stop();
    }
    assert.equal(delayedJobs.isStarted, false);
  });

  test('[delayed-t135] a main attached while the application runs that cannot open is logged as an error, never thrown into the attach; its next use starts the runner again', async () => {
    const lifecycle = testTool.lifecycle([DelayedHost]);
    await lifecycle.start();
    const lines = logger.$testCapture();
    try {
      const late = tableStore();
      late.failure = new ServiceUnavailableError({ store: 'main' });
      delayedJobs.attach('main', late.store);
      await testTool.until(() =>
        lines.some(
          (l) =>
            l.message === 'the delayed jobs of a store attached after the start could not start',
        ),
      );
      assert.equal(delayedJobs.isStarted, false);
      late.failure = undefined;
      assert.equal(await delayedJobs.find('none'), undefined);
      assert.deepEqual(late.calls, ['applySchema', 'open', 'applySchema', 'open']);
      assert.equal(delayedJobs.isStarted, true);
    } finally {
      await lifecycle.stop();
    }
  });

  test('[delayed-t136] a use right after the late attach waits for the table and the one open; a store of another name is left as before the start', async () => {
    const lifecycle = testTool.lifecycle([DelayedHost]);
    await lifecycle.start();
    try {
      const other = tableStore();
      delayedJobs.attach('archive', other.store);
      const late = tableStore();
      let release = (): void => undefined;
      late.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      delayedJobs.attach('main', late.store);
      const finding = delayedJobs.find('none');
      await testTool.flush();
      assert.deepEqual(late.calls, ['applySchema']);
      release();
      assert.equal(await finding, undefined);
      assert.deepEqual(late.calls, ['applySchema', 'open']);
      // Only `main` holds the jobs: the host opens no other store, early or late.
      assert.deepEqual(other.calls, []);
    } finally {
      await lifecycle.stop();
    }
  });

  test('[delayed-t137] the runner of a main attached while the application runs states the drain budget of the host, which a start that found nothing did not', async () => {
    const infra = testTool.infra();
    const lifecycle = testTool.lifecycle([DelayedHost]);
    await lifecycle.start();
    try {
      // Nothing started: an application without delayed jobs asks for no drain time.
      assert.equal(infra.needs.has('delayed'), false);
      delayedJobs.attach('main', tableStore().store);
      await testTool.until(() => delayedJobs.isStarted);
      assert.equal(infra.needs.get('delayed'), 5_000);
    } finally {
      await lifecycle.stop();
    }
  });

  test('[delayed-t138] the memory main a first use makes while the application runs gets its runner and the drain budget: the job scheduled into it runs; the drain stops it', async () => {
    const ran: number[] = [];
    @DelayedJob()
    class LateMemoryJob extends BaseDelayedJob<{ n: number }> {
      override run(): Promise<void> {
        ran.push(1);
        return Promise.resolve();
      }
    }
    const infra = testTool.infra();
    const lifecycle = testTool.lifecycle([DelayedHost]);
    await lifecycle.start();
    try {
      assert.equal(delayedJobs.isConfigured, false);
      const scheduled = await delayedJobs.schedule(LateMemoryJob, { delayMs: 0, data: { n: 1 } });
      // The use waited for the start it caused: the store was opened once, by the runner.
      assert.equal(delayedJobs.isStarted, true);
      assert.equal(infra.needs.get('delayed'), 5_000);
      await testTool.until(() => ran.length === 1);
      await testTool.until(async () => (await delayedJobs.find(scheduled.id)) === undefined);
    } finally {
      await lifecycle.stop();
    }
    assert.equal(delayedJobs.isStarted, false);
  });

  test('[delayed-t139] a memory main refused at its first use while the application runs starts no runner and states no budget; after the drain a first use starts none either', async () => {
    config.$testReset();
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'production' }, 'env')] });
    const infra = testTool.infra();
    const lifecycle = testTool.lifecycle([DelayedHost]);
    await lifecycle.start();
    try {
      assert.equal(
        await testTool.rejectionCodeOf(delayedJobs.find('none')),
        'leyyo.delayed.memory-refused',
      );
      assert.equal(delayedJobs.isConfigured, false);
      assert.equal(delayedJobs.isStarted, false);
      assert.equal(infra.needs.has('delayed'), false);
    } finally {
      await lifecycle.stop();
    }
    // After the drain, as in a process without a host: the first use makes the store and starts
    // no runner that nobody would stop.
    config.$testReset();
    config.load({ sources: [testTool.source()] });
    assert.equal(await delayedJobs.find('none'), undefined);
    assert.equal(delayedJobs.isConfigured, true);
    assert.equal(delayedJobs.isStarted, false);
    assert.equal(infra.needs.has('delayed'), false);
  });

  test('[delayed-t140] a due job of a class loaded after the start runs: its unit is loaded when the job is due, a failed load is tried again; a class the runner cannot see is refused with leyyo.delayed.unknown-job and parked', async () => {
    settings.get(DelayedSettings);
    settings.$testSet(DelayedSettings, { isTimed: false, retryMs: 0 });
    const store = memoryDelayedStore();
    delayedJobs.attach('main', store);
    const now = new Date();
    const add = (id: string, job: string): Promise<unknown> => {
      const at = now.toISOString();
      const record: DelayedJobRecord = {
        id,
        job,
        data: null,
        runAt: at,
        createdAt: at,
        attempt: 0,
      };
      return store.add(record, 'keep', now);
    };
    await delayedJobs.start({ container: new Container({ classes: [] }) });
    const lines = logger.$testCapture();
    const ran: string[] = [];
    let loads = 0;
    defineUnit('test.delayed.late', {
      entries: {
        'test.delayed.LateUnitJob': () => {
          if (++loads === 1) {
            return Promise.reject(new ServiceUnavailableError({ file: 'late-unit.job.ts' }));
          }
          @Fqn('test.delayed.LateUnitJob')
          @DelayedJob()
          class LateUnitJob extends BaseDelayedJob {
            override run(): Promise<void> {
              ran.push('unit');
              return Promise.resolve();
            }
          }
          return Promise.resolve({ LateUnitJob });
        },
      },
    });
    await add('of-unit', 'test.delayed.LateUnitJob');
    const due = (ms: number): Date => new Date(now.getTime() + ms);
    assert.equal((await delayedJobs.runDue(due(1000))).failed, 1);
    assert.equal((await delayedJobs.runDue(due(60_000))).ran, 1);
    assert.deepEqual(ran, ['unit']);

    // Loaded in the process, listed by no unit, unknown to the container of the runner.
    @Fqn('test.delayed.StrayJob')
    @DelayedJob()
    class StrayJob extends BaseDelayedJob {
      override run(): Promise<void> {
        ran.push('stray');
        return Promise.resolve();
      }
    }
    await add('stray', 'test.delayed.StrayJob');
    assert.equal((await delayedJobs.runDue(due(120_000))).parked, 1);
    assert.match((await store.find('stray'))?.lastError?.message ?? '', /does not see it/);
    assert.ok(lines.some((l) => JSON.stringify(l).includes('leyyo.delayed.unknown-job')));
    // It waits parked, not dropped: once the class is known, a reschedule runs it.
    await delayedJobs.schedule(StrayJob, { delayMs: 3_600_000, data: null });
    await delayedJobs.reschedule('stray', { delayMs: 0 });
    assert.equal((await delayedJobs.runDue(due(180_000))).ran, 1);
    assert.deepEqual(ran, ['unit', 'stray']);
  });
});
