import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeAll, beforeEach, describe, test, vi } from 'vitest';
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
  DelayedRecords,
  type RecordsDelayedStore,
  type RecordsDelayedStoreOptions,
} from '@leyyo/delayed-records';
import { recordStores, type RecordStore } from '@leyyo/record';
import { MemoryRecordStore } from '@leyyo/record/testing';
import { recordsDelayedStore } from '../src/records-delayed-store.ts';
import { lateAttachTest } from './late-attach.ts';
import { schemaRaceTest } from './schema-race.ts';

let count = 0;

/** A connected memory record store of its own, on `clock` when given. */
async function memoryRecordStore(clock?: () => number): Promise<RecordStore> {
  count++;
  const setup = MemoryRecordStore.create(`delayed-${String(count)}`);
  const entity = (clock === undefined ? setup : setup.clock(clock)).attach();
  await entity.connect();
  return entity;
}

/** A records store, its schema made and opened, on a new memory record store. */
async function memoryStore(
  options: RecordsDelayedStoreOptions = {},
  clock?: () => number,
): Promise<{ readonly store: RecordsDelayedStore; readonly entity: RecordStore }> {
  const entity = await memoryRecordStore(clock);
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
  recordStores.$testReset();
});

afterEach(() => {
  settings.$testReset();
  delayedJobs.$testReset();
  ran.length = 0;
});

delayedStoreSuite('records on memory', async () => (await memoryStore()).store);

schemaRaceTest('memory', async () => {
  const name = (await memoryRecordStore()).name;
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

  test('[delayed-t117] a partial attempt count releases the whole claim and restores prior attempts', async () => {
    const { store } = await memoryStore();
    const now = new Date();
    const ids = ['first', 'second', 'third'];
    for (const [offset, id] of ids.entries()) {
      await store.add(
        {
          id,
          job: 'test.Job',
          data: {},
          runAt: new Date(now.getTime() - 3 + offset).toISOString(),
          createdAt: now.toISOString(),
          attempt: 2,
        },
        'keep',
        now,
      );
    }
    const failure = new Error('the count write response was lost');
    const update = store.jobs.update.bind(store.jobs);
    const writes = vi
      .spyOn(store.jobs, 'update')
      .mockImplementationOnce(update)
      .mockImplementationOnce(async (...args) => {
        await update(...args);
        throw failure;
      });
    const until = new Date(now.getTime() + 60_000);
    try {
      await assert.rejects(
        store.claimDue({ now, until, owner: 'first-owner', limit: 3 }),
        (error: unknown) => error === failure,
      );
      const pending = await Promise.all(ids.map((id) => store.find(id)));
      assert.deepEqual(
        pending.map((job) => job?.claimedBy),
        [undefined, undefined, undefined],
      );
      assert.deepEqual(
        pending.map((job) => job?.attempt),
        [2, 2, 2],
      );
      const next = await store.claimDue({ now, until, owner: 'next-owner', limit: 3 });
      assert.deepEqual(
        next.map((job) => job.attempt),
        [3, 3, 3],
      );
    } finally {
      writes.mockRestore();
    }
  });

  test('[delayed-t92] the rounds and a wait count from the store clock, not the pod clock', async () => {
    // The store's clock is two hours ahead of this pod's.
    const { store } = await memoryStore({ clockRefreshMs: 0 }, () => Date.now() + 2 * HOUR);
    delayedJobs.attach('main', store);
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
    delayedJobs.attach('main', store);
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
    const entity = MemoryRecordStore.create('delayed-strict').strictSchema(true).attach();
    await entity.connect();
    const store = recordsDelayedStore({ store: 'delayed-strict' });
    const missing = 'leyyo.record.missing-collection';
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

describe('DelayedRecords', () => {
  test('[delayed-t124] attaches the records store of a record store as main of delayedJobs', async () => {
    const entity = await memoryRecordStore();
    const store = DelayedRecords.create().configure({ store: entity.name }).attach();
    assert.equal(store.name, `records:${entity.name}`);
    assert.equal(delayedJobs.getStore(), store);
    testMatch.same(delayedJobs.names, ['main']);
  });

  test('[delayed-t125] refuses a second configure, an attach without configure and a taken name', () => {
    const setup = DelayedRecords.create('billing').configure({ store: 'main' });
    assert.throws(
      () => setup.configure({ store: 'main' }),
      testMatch.error({ code: 'leyyo.delayed.records.configured' }),
    );
    assert.throws(
      () => DelayedRecords.create().attach(),
      testMatch.error({ code: 'leyyo.delayed.records.not-configured' }),
    );
    setup.attach();
    assert.throws(
      () => DelayedRecords.create('billing').configure({ store: 'main' }).attach(),
      testMatch.error({ code: 'leyyo.delayed.name-taken' }),
    );
  });
});

lateAttachTest('memory', async () => {
  // Strict, so a collection nobody made fails as on a database.
  const store = MemoryRecordStore.create('delayed-late').strictSchema(true).attach();
  await store.connect();
  return { store, dispose: () => store.close() };
});
