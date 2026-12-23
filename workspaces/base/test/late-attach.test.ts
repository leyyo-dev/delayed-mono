import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, logger, ServiceUnavailableError, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { DelayedHost, delayedJobs, type DelayedStore } from '@leyyo/delayed';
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

// This file declares no @DelayedJob class: without a store the host starts nothing.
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
});
