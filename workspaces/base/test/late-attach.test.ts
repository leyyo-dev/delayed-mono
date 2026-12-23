import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, logger, ServiceUnavailableError, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  BaseDelayedJob,
  DelayedHost,
  DelayedJob,
  delayedJobs,
  type DelayedStore,
} from '@leyyo/delayed';
import { memoryDelayedStore } from '@leyyo/delayed/testing';

beforeEach(() => {
  config.load({ sources: [testTool.source()] });
});

afterEach(async () => {
  await delayedJobs.stop();
  await testResets.$testRun();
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

  test('[delayed-t135] a main attached while the application runs that cannot open is logged as an error, never thrown into the attach; its next use opens it', async () => {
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
      assert.deepEqual(late.calls, ['applySchema', 'open', 'open']);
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
});
