import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, schemaSteps } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { delayedJobs, type DelayedStore } from '@leyyo/delayed';
import { memoryDelayedStore } from '@leyyo/delayed/testing';

/** A memory store that has a schema and counts how often it was made. */
const storeWithSchema = (): DelayedStore & { applied: number } => {
  const store = memoryDelayedStore();
  return Object.assign(store, {
    applied: 0,
    planSchema: () => Promise.resolve(['table delayed_jobs']),
    applySchema(this: { applied: number }) {
      this.applied++;
      return Promise.resolve();
    },
  });
};

afterEach(async () => {
  await delayedJobs.stop();
  delayedJobs.$testReset();
  config.$testReset();
});

describe('the schema step delayed', () => {
  test('[delayed-t64] is a step of core.schema that plans and applies the schema of the store', async () => {
    const store = storeWithSchema();
    delayedJobs.attach('main', store);
    const step = schemaSteps.list().find((i) => i.name === 'delayed');
    assert.ok(step);
    assert.deepEqual(await step.plan(), ['table delayed_jobs']);
    await step.apply();
    assert.equal(store.applied, 1);
  });

  test('[delayed-t65] is made at the start in development, not in production unless DELAYED_SCHEMA_ON_START says', async () => {
    const appliedWith = async (values: Record<string, string>): Promise<number> => {
      await delayedJobs.stop();
      delayedJobs.$testReset();
      config.$testReset();
      config.load({ sources: [testTool.source(values, 'env')] });
      const store = storeWithSchema();
      delayedJobs.attach('main', store);
      await delayedJobs.start();
      return store.applied;
    };
    assert.equal(await appliedWith({ DEPLOY_ENV: 'development' }), 1);
    assert.equal(await appliedWith({ DEPLOY_ENV: 'production' }), 0);
    assert.equal(
      await appliedWith({ DEPLOY_ENV: 'production', DELAYED_SCHEMA_ON_START: 'true' }),
      1,
    );
    assert.equal(await appliedWith({ DEPLOY_ENV: 'development', SCHEMA_ON_START: 'false' }), 0);
  });
});
