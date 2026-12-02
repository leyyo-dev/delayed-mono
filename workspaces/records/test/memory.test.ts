import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeAll, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, SchemaConfig, settings } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  BaseDelayedJob,
  DelayedJob,
  DelayedSchemaConfig,
  delayedJobs,
  type DelayedIsolation,
  type DelayedJobContext,
} from '@leyyo/delayed';
import { delayedStoreSuite } from '@leyyo/delayed-testing';
import {
  recordsDelayedStore,
  type RecordsDelayedStore,
  type RecordsDelayedStoreOptions,
} from '@leyyo/delayed-records';
import { entityStores, type EntityStore } from '@leyyo/entity';
import { MemoryEntityStore } from '@leyyo/entity/testing';
import { schemaRaceTest } from './schema-race.ts';

let count = 0;

/** A connected memory entity store of its own, on `clock` when given. */
async function memoryEntityStore(clock?: () => number): Promise<EntityStore> {
  count++;
  const setup = MemoryEntityStore.create(`delayed-${String(count)}`);
  const entity = (clock === undefined ? setup : setup.clock(clock)).attach();
  await entity.connect();
  return entity;
}

/** A records store, its schema made and opened, on a new memory entity store. */
async function memoryStore(
  options: RecordsDelayedStoreOptions = {},
  clock?: () => number,
): Promise<{ readonly store: RecordsDelayedStore; readonly entity: EntityStore }> {
  const entity = await memoryEntityStore(clock);
  const store = recordsDelayedStore({ store: entity.name, ...options });
  await store.applySchema();
  await store.open();
  return { store, entity };
}

const HOUR = 3_600_000;
const ran: string[] = [];
/** The tenant of the active call, as an application's context reader keeps it. */
const tenantOf = new AsyncLocalStorage<Readonly<Record<string, string>>>();
const isolation: DelayedIsolation = {
  capture: () => tenantOf.getStore(),
  runIn: (values, work) => tenantOf.run(values, work),
};

@DelayedJob()
class RecordsGreetJob extends BaseDelayedJob<{ name: string }> {
  override run(ctx: DelayedJobContext<{ name: string }>): Promise<void> {
    ran.push(`${ctx.data.name}@${tenantOf.getStore()?.['tenant'] ?? '-'}`);
    return Promise.resolve();
  }
}

beforeAll(() => {
  // The table prefix is read from the config; outside a lifecycle the tests load it.
  if (!config.isLoaded) {
    config.load({ sources: [testTool.source({})] });
  }
});

beforeEach(() => {
  entityStores.$testReset();
});

afterEach(() => {
  settings.$testReset();
  delayedJobs.$testReset();
  ran.length = 0;
});

delayedStoreSuite('records on memory', async () => (await memoryStore()).store);

schemaRaceTest('memory', async () => {
  const name = (await memoryEntityStore()).name;
  return Promise.allSettled(
    [1, 2].map((): Promise<void> =>
      recordsDelayedStore({ store: name, shouldCreateCollections: true }).open(),
    ),
  );
});

describe('the records delayed store', () => {
  test('[delayed-t88] keeps two collections in the namespace delayed and plans them with their indexes', async () => {
    const { store, entity } = await memoryStore();
    assert.equal(store.name, `records:${entity.name}`);
    assert.equal(recordsDelayedStore().name, 'records:main');
    testMatch.same(
      [store.jobs.table, store.refs.table],
      ['leyyo_delayed_jobs', 'leyyo_delayed_job_refs'],
    );
    testMatch.same(await store.planSchema(), [
      'collection leyyo_delayed_jobs, index ix_leyyo_delayed_jobs_parked (state, parkedMs, id), ' +
        'index ix_leyyo_delayed_jobs_due (dueAt)',
      'collection leyyo_delayed_job_refs, index ix_leyyo_delayed_job_refs_ref (ref, jobId), ' +
        'index ix_leyyo_delayed_job_refs_job (jobId)',
    ]);
  });

  test('[delayed-t92] the rounds and a wait count from the store clock, not the pod clock', async () => {
    // The store's clock is two hours ahead of this pod's.
    const { store } = await memoryStore({ clockRefreshMs: 0 }, () => Date.now() + 2 * HOUR);
    delayedJobs.use(store);
    const scheduled = await delayedJobs.schedule(RecordsGreetJob, {
      delayMs: HOUR,
      data: { name: 'ada' },
    });
    assert.ok(Date.parse(scheduled.runAt) >= Date.now() + 3 * HOUR - 60_000);
    const due = await delayedJobs.schedule(RecordsGreetJob, {
      runAt: new Date(Date.now() + HOUR).toISOString(),
      data: { name: 'bo' },
    });
    // Due by the store's clock, though not yet by the pod's.
    testMatch.like(await delayedJobs.runDue(), { ran: 1 });
    testMatch.same(ran, ['bo@-']);
    assert.equal(await delayedJobs.find(due.id), undefined);
    assert.notEqual(await delayedJobs.find(scheduled.id), undefined);
  });

  test('[delayed-t93] a tenant job keeps its tenant in the record, one key per tenant, and runs in it', async () => {
    const { store } = await memoryStore();
    delayedJobs.use(store);
    delayedJobs.useIsolation(isolation);
    const input = { delayMs: 0, data: { name: 'ada' }, key: 'greet:ada' };
    const ofA = await tenantOf.run({ tenant: 'shop-a' }, () =>
      delayedJobs.schedule(RecordsGreetJob, input),
    );
    // The abuse case: shop B uses the key of shop A; its job is its own, A's is kept as it was.
    const ofB = await tenantOf.run({ tenant: 'shop-b' }, () =>
      delayedJobs.schedule(RecordsGreetJob, { ...input, onExists: 'replace' }),
    );
    testMatch.same([ofA.outcome, ofB.outcome], ['added', 'added']);
    assert.notEqual(ofA.id, ofB.id);
    // The record keeps the tenant inside the data; delayedJobs gives it out beside the data.
    testMatch.like((await store.jobs.get(ofA.id))?.value, {
      data: { leyyoIsolated: { isolation: { tenant: 'shop-a' }, data: { name: 'ada' } } },
    });
    testMatch.like(await delayedJobs.find(ofA.id), {
      data: { name: 'ada' },
      isolation: { tenant: 'shop-a' },
    });
    // The round runs in a call of another tenant; each job runs in its own.
    await tenantOf.run({ tenant: 'shop-c' }, () => delayedJobs.runDue());
    testMatch.same([...ran].sort(), ['ada@shop-a', 'ada@shop-b']);
  });

  test('[delayed-t100] DELAYED_SCHEMA_ON_START false keeps open from making the collections in development and test; unset falls back to SCHEMA_ON_START', async () => {
    const entity = MemoryEntityStore.create('delayed-strict').strictSchema(true).attach();
    await entity.connect();
    const store = recordsDelayedStore({ store: 'delayed-strict' });
    const missing = 'leyyo.entity.records.missing-collection';
    try {
      // A test run makes the schema at start by default; the package's own false wins.
      config.$testSet(SchemaConfig, {});
      config.$testSet(DelayedSchemaConfig, { onStart: false });
      assert.equal(await testTool.rejectionCodeOf(store.open()), missing);
      assert.equal((await store.jobs.collection.inspect())?.hasCollection, false);
      // Unset: SCHEMA_ON_START decides, off first, then the default of a test run.
      config.$testSet(DelayedSchemaConfig, {});
      config.$testSet(SchemaConfig, { onStart: false });
      assert.equal(await testTool.rejectionCodeOf(store.open()), missing);
      config.$testSet(SchemaConfig, {});
      await store.open();
      assert.equal((await store.jobs.collection.inspect())?.hasCollection, true);
    } finally {
      config.$testSet(SchemaConfig, {});
      config.$testSet(DelayedSchemaConfig, {});
    }
  });
});
