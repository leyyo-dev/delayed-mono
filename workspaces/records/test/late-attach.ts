import { test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, logger, SchemaConfig, settings } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  BaseDelayedJob,
  DelayedHost,
  DelayedJob,
  delayedJobs,
  DelayedSettings,
  type DelayedJobContext,
} from '@leyyo/delayed';
import { DelayedRecords, type RecordsDelayedStore } from '@leyyo/delayed-records';
import type { RecordStore } from '@leyyo/record';

/** A record store of its own place, without the collections of the delayed jobs. */
interface EmptyPlace {
  readonly store: RecordStore;
  readonly dispose: () => Promise<void>;
}

const HOUR = 3_600_000;
const ran: string[] = [];

@DelayedJob()
class LateRecordsJob extends BaseDelayedJob<{ order: string }> {
  override run(ctx: DelayedJobContext<{ order: string }>): Promise<void> {
    ran.push(ctx.data.order);
    return Promise.resolve();
  }
}

/** The records store attached while the application runs, on the record store of `place`. */
export function lateAttachTest(name: string, place: () => Promise<EmptyPlace>): void {
  test(`[delayed-t141] on ${name}: a records store attached while the application runs is started as it is attached: a missing collection is logged, the use after the schema step starts the runner, and the job runs`, async () => {
    const target = await place();
    // No job class at the start, so the host starts nothing.
    const lifecycle = testTool.lifecycle([DelayedHost]);
    ran.length = 0;
    delayedJobs.$testReset();
    try {
      settings.get(DelayedSettings);
      settings.$testSet(DelayedSettings, { intervalMs: 20 });
      // Staging and production: the collections wait for `leyyo run core.schema`.
      config.$testSet(SchemaConfig, { onStart: false });
      await lifecycle.start();
      const lines = logger.$testCapture();
      const jobs = DelayedRecords.create()
        .configure({ store: target.store.name })
        .attach() as RecordsDelayedStore;
      const input = { delayMs: HOUR, data: { order: 'o-1' }, key: 'o-1' };
      assert.equal(
        await testTool.rejectionCodeOf(delayedJobs.schedule(LateRecordsJob, input)),
        'leyyo.record.missing-collection',
      );
      assert.ok(
        lines.some(
          (l) =>
            l.message === 'the delayed jobs of a store attached after the start could not start',
        ),
      );
      assert.equal(delayedJobs.isStarted, false);
      await jobs.applySchema();
      const { id } = await delayedJobs.schedule(LateRecordsJob, input);
      assert.equal(delayedJobs.isStarted, true);
      assert.equal((await delayedJobs.find(id))?.key, 'o-1');
      await delayedJobs.reschedule(id, { delayMs: 0 });
      await testTool.until(() => ran.length === 1, { timeoutMs: 20_000 });
      await testTool.until(async () => (await delayedJobs.find(id)) === undefined, {
        timeoutMs: 20_000,
      });
      await lifecycle.stop();
      delayedJobs.$testReset();

      // Development and test: a new start; the collections are made (or found) as it is attached.
      config.$testSet(SchemaConfig, {});
      const second = testTool.lifecycle([DelayedHost]);
      await second.start();
      DelayedRecords.create().configure({ store: target.store.name }).attach();
      // In the same turn as the attach: it waits for the opening.
      await delayedJobs.schedule(LateRecordsJob, { delayMs: 0, data: { order: 'o-2' } });
      await testTool.until(() => ran.length === 2, { timeoutMs: 20_000 });
      await second.stop();
      assert.deepEqual(ran, ['o-1', 'o-2']);
    } finally {
      config.$testSet(SchemaConfig, {});
      settings.$testReset();
      await lifecycle.stop();
      delayedJobs.$testReset();
      await target.dispose();
    }
  }, 240_000);
}
