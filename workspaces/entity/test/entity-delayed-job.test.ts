import { afterAll, afterEach, beforeAll, beforeEach, describe, onTestFinished, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { DeveloperError, Field } from '@leyyo/core';
import { cache } from '@leyyo/cache';
import {
  BaseDelayedJob,
  delayedJobs,
  DelayedJob,
  type DelayedJobContext,
  type DelayedJobFinished,
} from '@leyyo/delayed';
import {
  EntityDelayedJob,
  entityJobIsolation,
  RecordRemovedCanceller,
  recordTies,
  type TiedJobData,
} from '@leyyo/delayed-entity';
import {
  Entity,
  entityContext,
  lookupSources,
  repositories,
  type EntityDocument,
  type Repo,
} from '@leyyo/entity';
import { EntityOutbox } from '@leyyo/entity/outbox';
import { outboxes, outboxTargets } from '@leyyo/outbox';
import { recordStores } from '@leyyo/record';
import { drainOutbox, repoOf } from '@leyyo/entity/testing';
import { MemoryRecordStore } from '@leyyo/record/testing';

@Entity('test.billing.Invoice')
class Invoice {
  @Field('leyyo.core.PlainText')
  id!: string;
  @Field('leyyo.core.PlainText')
  status!: string;
}

@Entity('test.billing.Unkept')
class Unkept {
  @Field('leyyo.core.PlainText')
  id!: string;
}

/** An entity whose repository is made after the canceller started. */
@Entity('test.billing.Receipt')
class Receipt {
  @Field('leyyo.core.PlainText')
  id!: string;
}

type ReminderData = { readonly note: string } & TiedJobData;

const ran: string[] = [];

/** A ledger line of a tenant: an isolated entity. */
@Entity('test.billing.Ledger', { isolation: ['tenant'] })
class Ledger {
  @Field('leyyo.core.PlainText')
  id!: string;
}

/** The tenant of the call: set in a call of a company, missing in a job. */
let tenant: string | undefined;
let ledgers: Repo;

/** Writes a ledger line in the tenant it runs in. */
@DelayedJob()
class LedgerLineJob extends BaseDelayedJob<{ id: string }> {
  override async run(ctx: DelayedJobContext<{ id: string }>): Promise<void> {
    await ledgers.insert({ id: ctx.data.id });
  }
}

@DelayedJob()
class InvoiceReminderJob extends EntityDelayedJob<ReminderData> {
  override run(ctx: DelayedJobContext<ReminderData>): Promise<void> {
    ran.push(ctx.data.note);
    return Promise.resolve();
  }
}

const HOUR = 3_600_000;
const later = (ms: number): Date => new Date(Date.now() + ms);
const finished: DelayedJobFinished[] = [];
let invoices: Repo;
let count = 0;

/** A new invoice, with its id. */
const invoice = async (status = 'sent'): Promise<string> => {
  count++;
  const id = `inv-${String(count)}`;
  await invoices.insert({ id, status });
  return id;
};

/** Schedules a reminder in an hour, tied to the records. */
const remind = (data: Omit<ReminderData, 'note'>): Promise<{ id: string }> =>
  delayedJobs.schedule(InvoiceReminderJob, { delayMs: HOUR, data: { note: 'remind', ...data } });

/** Runs the jobs due in two hours and gives what the hooks heard. */
const runLater = async (): Promise<DelayedJobFinished | undefined> => {
  await delayedJobs.runDue(later(2 * HOUR));
  for (let index = 0; index < 50 && finished.length === 0; index++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return finished[0];
};

beforeAll(async () => {
  await MemoryRecordStore.create().attach().connect();
  entityContext.use({
    client: () => 'billing-web',
    user: () => 'ayse',
    isolation: { tenant: () => tenant },
  });
  invoices = repoOf(Invoice, { collection: 'invoices', ids: 'given' });
  ledgers = repoOf(Ledger, { collection: 'ledgers', ids: 'given' });
});

beforeEach(() => {
  delayedJobs.attachMemory();
  delayedJobs.hook({ finished: (e) => void finished.push(e) });
});

afterEach(() => {
  delayedJobs.$testReset();
  ran.length = 0;
  finished.length = 0;
  tenant = undefined;
});

afterAll(() => {
  recordStores.$testReset();
  cache.$testReset();
  repositories.$testReset();
  entityContext.$testReset();
  lookupSources.$testReset();
});

describe('jobs tied to records', () => {
  test('[delayed-t49] runs while its record is live and as expected', async () => {
    const id = await invoice();
    await remind({ records: [recordTies.of(Invoice, id, { field: 'status', values: ['sent'] })] });
    assert.equal((await runLater())?.outcome, 'ran');
    assert.deepEqual(ran, ['remind']);
  });

  test('[delayed-t50] is skipped for good when its record is in the trash at its time', async () => {
    const id = await invoice();
    const scheduled = await remind({ records: [recordTies.of(Invoice, id)] });
    await invoices.trash(id);
    const event = await runLater();
    assert.equal(event?.outcome, 'skipped');
    assert.equal(event.reason, 'record-trashed');
    assert.equal(await delayedJobs.find(scheduled.id), undefined);
    assert.deepEqual(ran, []);
  });

  test('[delayed-t52] is skipped when its record was removed for good', async () => {
    const id = await invoice();
    await remind({ records: [recordTies.of(Invoice, id)] });
    await invoices.remove(id);
    assert.equal((await runLater())?.reason, 'record-removed');
  });

  test('[delayed-t53] is skipped when its record moved on from the expected values or was written since', async () => {
    const moved = await invoice();
    await remind({
      records: [recordTies.of(Invoice, moved, { field: 'status', values: ['sent'] })],
    });
    await invoices.update(moved, { status: 'paid' });
    assert.equal((await runLater())?.reason, 'record-moved-on');
    finished.length = 0;
    const written = await invoice();
    const state = await invoices.stateIn({}, written);
    assert.ok(state);
    await remind({ records: [recordTies.of(Invoice, written, { revision: state.revision })] });
    await invoices.update(written, { status: 'overdue' });
    assert.equal((await runLater())?.reason, 'record-changed');
  });

  test('[delayed-t54] with skipWhen all, runs while one record is left and is skipped when none is', async () => {
    const a = await invoice();
    const b = await invoice();
    await remind({
      records: [recordTies.of(Invoice, a), recordTies.of(Invoice, b)],
      skipWhen: 'all',
    });
    await invoices.remove(a);
    assert.equal((await runLater())?.outcome, 'ran');
    finished.length = 0;
    const c = await invoice();
    const d = await invoice();
    await remind({
      records: [recordTies.of(Invoice, c), recordTies.of(Invoice, d)],
      skipWhen: 'all',
    });
    await invoices.remove(c);
    await invoices.trash(d);
    assert.equal((await runLater())?.reason, 'records-gone');
  });

  test('[delayed-t55] a tie needs a repository of the entity, and a field with its values', () => {
    assert.throws(
      () => recordTies.of(Unkept, 'x'),
      (e: unknown) => e instanceof DeveloperError && e.code === 'leyyo.delayed.entity.no-source',
    );
    assert.throws(
      () => recordTies.of(Invoice, 'x', { field: 'status' }),
      (e: unknown) => e instanceof DeveloperError && e.code === 'leyyo.delayed.entity.invalid-tie',
    );
  });

  test('[delayed-t56] a job without records runs', async () => {
    await remind({ records: [] });
    assert.equal((await runLater())?.outcome, 'ran');
  });

  test('[delayed-t61] checks a record of another service through its remote: gone, moved on or as expected', async () => {
    const customers = new Map<string, EntityDocument>([
      ['c1', { id: 'c1', status: 'active' }],
      ['c2', { id: 'c2', status: 'active' }],
    ]);
    lookupSources.remote('test.crm.Customer', {
      lookupsOf: ({ ids }) =>
        Promise.resolve({
          items: ids.filter((i) => customers.has(i)).map((i) => ({ id: i, name: i })),
        }),
      refsOf: ({ ids }) =>
        Promise.resolve({
          items: ids.flatMap((i): EntityDocument[] => {
            const found = customers.get(i);
            return found === undefined ? [] : [found];
          }),
        }),
    });
    const tie = (id: string) =>
      recordTies.of('test.crm.Customer', id, { field: 'status', values: ['active'] });
    await remind({ records: [tie('c1')] });
    assert.equal((await runLater())?.outcome, 'ran');
    finished.length = 0;
    await remind({ records: [tie('c2')] });
    customers.set('c2', { id: 'c2', status: 'closed' });
    assert.equal((await runLater())?.reason, 'record-moved-on');
    finished.length = 0;
    await remind({ records: [tie('c1')] });
    customers.delete('c1');
    assert.equal((await runLater())?.reason, 'record-removed');
    assert.throws(
      () => recordTies.of('test.crm.Customer', 'c1', { revision: 3 }),
      (e: unknown) => e instanceof DeveloperError && e.code === 'leyyo.delayed.entity.invalid-tie',
    );
  });

  test('[delayed-t155] a tie to an isolated entity takes the tenant of the call; without one it is refused', async () => {
    delayedJobs.useIsolation(entityJobIsolation);
    tenant = 'velo';
    await ledgers.insert({ id: 'tied-1' });
    const tie = recordTies.of(Ledger, 'tied-1');
    assert.deepEqual(tie.isolation, { tenant: 'velo' });
    await remind({ records: [tie] });
    // A tie kept before ties took the tenant: the one of its job is used.
    await remind({ records: [{ entity: tie.entity, id: tie.id }] });
    tenant = undefined;
    assert.throws(() => recordTies.of(Ledger, 'tied-1'), DeveloperError);
    await runLater();
    assert.deepEqual(ran, ['remind', 'remind']);
    // Nothing tells the tenant: a failure to be seen, not a removed record.
    await assert.rejects(
      recordTies.check({ records: [{ entity: tie.entity, id: tie.id }] }),
      DeveloperError,
    );
  });

  test('[delayed-t156] the reference of a record of one tenant is never that of another', () => {
    const entity = 'crm.Customer';
    assert.notEqual(
      recordTies.refOf({ entity, id: 'c', isolation: { tenant: 'a|b' } }),
      recordTies.refOf({ entity, id: 'b|c', isolation: { tenant: 'a' } }),
    );
    assert.notEqual(
      recordTies.refOf({ entity, id: 'c', isolation: { a: '1,b=2' } }),
      recordTies.refOf({ entity, id: 'c', isolation: { a: '1', b: '2' } }),
    );
  });

  test('[delayed-t69] keeps the reference of each record with the job, isolation included', async () => {
    const id = await invoice();
    const scheduled = await remind({
      records: [
        recordTies.of(Invoice, id),
        recordTies.of(Invoice, 'x', { isolation: { b: '2', a: '1' } }),
      ],
    });
    assert.deepEqual((await delayedJobs.find(scheduled.id))?.refs, [
      `test.billing.Invoice||${id}`,
      'test.billing.Invoice|a=1,b=2|x',
    ]);
  });

  test('[delayed-t158] the canceller acts on the removes alone, so the outbox never waits for it with another event', () => {
    const canceller = new RecordRemovedCanceller();
    assert.deepEqual(
      ['record-removed', 'record-trashed', 'record-updated', 'record-created', 'unknown'].filter(
        (e) => canceller.handles(`billing.Invoice.${e}`),
      ),
      ['record-removed'],
    );
    assert.equal(canceller.handles('leyyo.entity.notification'), false);
  });

  test('[delayed-t70] cancels the jobs of a record removed for good at once, not of a trashed one', async () => {
    const removed = await invoice();
    const trashed = await invoice();
    const gone = await remind({ records: [recordTies.of(Invoice, removed)] });
    const kept = await remind({ records: [recordTies.of(Invoice, trashed)] });
    const canceller = new RecordRemovedCanceller();
    await canceller.start();
    const relay = EntityOutbox.create()
      .configure({ handlers: [canceller] })
      .attach();
    onTestFinished(async () => {
      await canceller.stop();
      outboxes.$testReset();
      outboxTargets.$testReset();
    });
    await drainOutbox(relay);
    await invoices.remove(removed);
    await invoices.trash(trashed);
    await drainOutbox(relay);
    assert.equal(await delayedJobs.find(gone.id), undefined);
    assert.notEqual(await delayedJobs.find(kept.id), undefined);
  });

  test('[delayed-t130] cancels the jobs of a trashed record once the purge removes it', async () => {
    const id = await invoice();
    const scheduled = await remind({ records: [recordTies.of(Invoice, id)] });
    const canceller = new RecordRemovedCanceller();
    await canceller.start();
    const relay = EntityOutbox.create()
      .configure({ handlers: [canceller] })
      .attach();
    onTestFinished(async () => {
      await canceller.stop();
      outboxes.$testReset();
      outboxTargets.$testReset();
    });
    await invoices.trash(id);
    await drainOutbox(relay);
    assert.notEqual(await delayedJobs.find(scheduled.id), undefined);
    // Every invoice trashed so far goes, this one among them.
    assert.ok((await invoices.purgeTrash(later(HOUR))) >= 1);
    assert.equal(await invoices.stateIn({}, id), undefined);
    await drainOutbox(relay);
    assert.equal(await delayedJobs.find(scheduled.id), undefined);
    assert.deepEqual(ran, []);
  });

  test('[delayed-t129] the started canceller is the reader of record-removed: also of a repository made after start, of nothing else, and of nothing after stop', async () => {
    const canceller = new RecordRemovedCanceller();
    await canceller.start();
    const relay = EntityOutbox.create()
      .configure({ handlers: [canceller] })
      .attach();
    onTestFinished(async () => {
      await canceller.stop();
      outboxes.$testReset();
      outboxTargets.$testReset();
    });
    // No other reader: without the canceller's declaration no write leaves a lifecycle event.
    const receipts = repoOf(Receipt, { collection: 'receipts', ids: 'given' });
    assert.equal(receipts.hasLifecycle('record-removed'), true);
    assert.equal(receipts.hasLifecycle('record-trashed'), false);
    assert.equal(receipts.hasLifecycle('record-created'), false);
    await receipts.insert({ id: 'rc-1' });
    const scheduled = await remind({ records: [recordTies.of(Receipt, 'rc-1')] });
    await receipts.remove('rc-1');
    await drainOutbox(relay);
    assert.equal(await delayedJobs.find(scheduled.id), undefined);
    // Stopped: the reader is dropped, a remove leaves no event and the job waits for its time.
    await canceller.stop();
    assert.equal(receipts.hasLifecycle('record-removed'), false);
    assert.equal(invoices.hasLifecycle('record-removed'), false);
    await receipts.insert({ id: 'rc-2' });
    const waiting = await remind({ records: [recordTies.of(Receipt, 'rc-2')] });
    await receipts.remove('rc-2');
    await drainOutbox(relay);
    assert.notEqual(await delayedJobs.find(waiting.id), undefined);
  });
});

describe('the tenant of a job on entities', () => {
  test('[delayed-t86] a job writes the records of the tenant that scheduled it, also when a call of another tenant runs the round', async () => {
    delayedJobs.useIsolation(entityJobIsolation);
    tenant = 'velo';
    const scheduled = await delayedJobs.schedule(LedgerLineJob, {
      delayMs: HOUR,
      data: { id: 'line-1' },
    });
    assert.deepEqual((await delayedJobs.find(scheduled.id))?.isolation, { tenant: 'velo' });
    // The abuse case: the round runs in a call of another company.
    tenant = 'bike-co';
    assert.equal((await delayedJobs.runDue(later(2 * HOUR))).ran, 1);
    assert.equal(await ledgers.find('line-1'), undefined);
    tenant = 'velo';
    assert.equal((await ledgers.find('line-1'))?.['id'], 'line-1');
    // A call without isolation values keeps none.
    tenant = undefined;
    assert.equal(entityJobIsolation.capture(), undefined);
  });
});
