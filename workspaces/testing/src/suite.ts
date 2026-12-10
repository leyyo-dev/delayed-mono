import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import type { DelayedJobRecord, DelayedStore } from '@leyyo/delayed';

const T0 = new Date('2026-11-26T09:00:00.000Z');
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);
const error = { name: 'BoomError', message: 'boom' };

const recordOf = (id: string, runAtSeconds: number, extra: Partial<DelayedJobRecord> = {}) =>
  ({
    id,
    job: 'test.Job',
    data: { n: 1 },
    runAt: at(runAtSeconds).toISOString(),
    createdAt: T0.toISOString(),
    attempt: 0,
    ...extra,
  }) satisfies DelayedJobRecord;

/**
 * The tests every store of delayed jobs passes: `delayedStoreSuite('sql', () => sqlStore)`. The
 * factory gives an empty, opened store for every test.
 */
export function delayedStoreSuite(name: string, create: () => Promise<DelayedStore>): void {
  describe(`delayed store: ${name}`, () => {
    test('[delayed-t11] adds a job and finds it as it was given', async () => {
      const store = await create();
      assert.equal(await store.add(recordOf('a', 10), 'keep', T0), 'added');
      const found = await store.find('a');
      assert.deepEqual(found, recordOf('a', 10));
      assert.equal(await store.find('missing'), undefined);
    });

    test('[delayed-t12] keeps or replaces a waiting job of the same id, and clears its tries and park', async () => {
      const store = await create();
      await store.add(recordOf('a', 10), 'keep', T0);
      assert.equal(await store.add(recordOf('a', 99, { data: { n: 2 } }), 'keep', T0), 'kept');
      assert.equal((await store.find('a'))?.runAt, at(10).toISOString());
      const [claimed] = await store.claimDue({ now: at(10), limit: 1, owner: 'p1', until: at(20) });
      assert.equal(claimed?.id, 'a');
      await store.park('a', 'p1', at(11), { attempt: 3, lastError: error });
      assert.equal(
        await store.add(recordOf('a', 50, { data: { n: 2 } }), 'replace', at(12)),
        'replaced',
      );
      const replaced = await store.find('a');
      assert.equal(replaced?.runAt, at(50).toISOString());
      assert.deepEqual(replaced.data, { n: 2 });
      assert.equal(replaced.attempt, 0);
      assert.equal(replaced.parkedAt, undefined);
      assert.equal(replaced.lastError, undefined);
    });

    test('[delayed-t13] never replaces a running job', async () => {
      const store = await create();
      await store.add(recordOf('a', 0), 'keep', T0);
      await store.claimDue({ now: T0, limit: 1, owner: 'p1', until: at(60) });
      assert.equal(await store.add(recordOf('a', 99), 'replace', at(1)), 'kept');
      assert.equal((await store.find('a'))?.runAt, T0.toISOString());
    });

    test('[delayed-t14] claims only due, waiting jobs, the oldest first and at most the limit', async () => {
      const store = await create();
      await store.add(recordOf('late', 30), 'keep', T0);
      await store.add(recordOf('b', 20), 'keep', T0);
      await store.add(recordOf('a', 10), 'keep', T0);
      await store.add(recordOf('future', 100), 'keep', T0);
      const first = await store.claimDue({ now: at(30), limit: 2, owner: 'p1', until: at(90) });
      assert.deepEqual(
        first.map((i) => i.id),
        ['a', 'b'],
      );
      assert.equal(first[0]?.claimedBy, 'p1');
      assert.equal(first[0].claimedUntil, at(90).toISOString());
      const second = await store.claimDue({ now: at(30), limit: 10, owner: 'p2', until: at(90) });
      assert.deepEqual(
        second.map((i) => i.id),
        ['late'],
      );
    });

    test('[delayed-t15] lets another pod claim a job whose claim ended', async () => {
      const store = await create();
      await store.add(recordOf('a', 0), 'keep', T0);
      await store.claimDue({ now: T0, limit: 1, owner: 'p1', until: at(60) });
      assert.equal(
        (await store.claimDue({ now: at(59), limit: 1, owner: 'p2', until: at(120) })).length,
        0,
      );
      const [taken] = await store.claimDue({ now: at(61), limit: 1, owner: 'p2', until: at(120) });
      assert.equal(taken?.claimedBy, 'p2');
      assert.equal(await store.extend('a', 'p1', at(200), at(61)), false);
      await store.remove('a', 'p1');
      assert.notEqual(await store.find('a'), undefined);
    });

    test('[delayed-t16] holds a claim longer only for its owner', async () => {
      const store = await create();
      await store.add(recordOf('a', 0), 'keep', T0);
      await store.claimDue({ now: T0, limit: 1, owner: 'p1', until: at(60) });
      assert.equal(await store.extend('a', 'p1', at(120), at(1)), true);
      assert.equal((await store.find('a'))?.claimedUntil, at(120).toISOString());
      assert.equal(await store.extend('a', 'p2', at(300), at(1)), false);
      assert.equal(await store.extend('missing', 'p1', at(300), at(1)), false);
    });

    test('[delayed-t17] a retry frees the claim and moves the time; a park keeps the job out of the due ones', async () => {
      const store = await create();
      await store.add(recordOf('a', 0), 'keep', T0);
      await store.add(recordOf('b', 0), 'keep', T0);
      await store.claimDue({ now: T0, limit: 2, owner: 'p1', until: at(60) });
      await store.retry('a', 'p1', at(30), { attempt: 1, lastError: error });
      await store.park('b', 'p1', at(1), { attempt: 5, lastError: error });
      const a = await store.find('a');
      assert.equal(a?.runAt, at(30).toISOString());
      assert.equal(a.attempt, 1);
      assert.deepEqual(a.lastError, error);
      assert.equal(a.claimedBy, undefined);
      const b = await store.find('b');
      assert.equal(b?.parkedAt, at(1).toISOString());
      assert.equal(b.attempt, 5);
      const due = await store.claimDue({ now: at(1000), limit: 10, owner: 'p2', until: at(2000) });
      assert.deepEqual(
        due.map((i) => i.id),
        ['a'],
      );
    });

    test('[delayed-t18] removes a job only for the owner of its claim', async () => {
      const store = await create();
      await store.add(recordOf('a', 0), 'keep', T0);
      await store.claimDue({ now: T0, limit: 1, owner: 'p1', until: at(60) });
      await store.remove('a', 'p2');
      assert.notEqual(await store.find('a'), undefined);
      await store.remove('a', 'p1');
      assert.equal(await store.find('a'), undefined);
    });

    test('[delayed-t19] cancels a waiting or parked job, never a running one', async () => {
      const store = await create();
      await store.add(recordOf('waiting', 100), 'keep', T0);
      await store.add(recordOf('running', 0), 'keep', T0);
      await store.add(recordOf('parked', 0), 'keep', T0);
      await store.claimDue({ now: T0, limit: 10, owner: 'p1', until: at(60) });
      await store.park('parked', 'p1', T0, { attempt: 1, lastError: error });
      assert.equal(await store.cancel('waiting', at(1)), 'done');
      assert.equal(await store.cancel('parked', at(1)), 'done');
      assert.equal(await store.cancel('running', at(1)), 'running');
      assert.equal(await store.cancel('missing', at(1)), 'missing');
      assert.equal(await store.find('waiting'), undefined);
      assert.equal(await store.find('parked'), undefined);
      assert.notEqual(await store.find('running'), undefined);
    });

    test('[delayed-t20] gives a waiting job another time and a parked one a fresh start, never a running one', async () => {
      const store = await create();
      await store.add(recordOf('waiting', 100), 'keep', T0);
      await store.add(recordOf('running', 0), 'keep', T0);
      await store.add(recordOf('parked', 0), 'keep', T0);
      await store.claimDue({ now: T0, limit: 10, owner: 'p1', until: at(60) });
      await store.park('parked', 'p1', T0, { attempt: 4, lastError: error });
      assert.equal(await store.reschedule('waiting', at(500), at(1)), 'done');
      assert.equal(await store.reschedule('parked', at(5), at(1)), 'done');
      assert.equal(await store.reschedule('running', at(5), at(1)), 'running');
      assert.equal(await store.reschedule('missing', at(5), at(1)), 'missing');
      assert.equal((await store.find('waiting'))?.runAt, at(500).toISOString());
      const parked = await store.find('parked');
      assert.equal(parked?.parkedAt, undefined);
      assert.equal(parked?.attempt, 0);
      assert.equal(parked.runAt, at(5).toISOString());
    });
    test('[delayed-t59] lists the parked jobs, the latest parked first, a page at a time, with their total', async () => {
      const store = await create();
      for (const id of ['a', 'b', 'c', 'waiting']) {
        await store.add(recordOf(id, 0), 'keep', T0);
      }
      await store.claimDue({ now: T0, limit: 3, owner: 'p1', until: at(60) });
      await store.park('a', 'p1', at(1), { attempt: 3, lastError: error });
      await store.park('b', 'p1', at(3), { attempt: 3, lastError: error });
      await store.park('c', 'p1', at(2), { attempt: 3, lastError: error });
      const first = await store.listParked({ limit: 2, offset: 0 });
      assert.equal(first.total, 3);
      assert.deepEqual(
        first.items.map((i) => i.id),
        ['b', 'c'],
      );
      assert.deepEqual(first.items[0]?.lastError, error);
      const second = await store.listParked({ limit: 2, offset: 2 });
      assert.deepEqual(
        second.items.map((i) => i.id),
        ['a'],
      );
      assert.equal((await store.listParked({ limit: 10, offset: 5 })).items.length, 0);
    });
    test('[delayed-t67] finds the jobs of a record reference, and forgets those removed, cancelled or replaced without it', async () => {
      const store = await create();
      if (store.findByRef === undefined) {
        return;
      }
      await store.add(recordOf('a', 0, { refs: ['shop.Order||o1'] }), 'keep', T0);
      await store.add(
        recordOf('b', 100, { refs: ['shop.Order||o1', 'shop.Customer||c1'] }),
        'keep',
        T0,
      );
      await store.add(recordOf('c', 100, { refs: ['shop.Order||o1'] }), 'keep', T0);
      await store.add(recordOf('other', 100, { refs: ['shop.Order||o2'] }), 'keep', T0);
      assert.deepEqual([...(await store.findByRef('shop.Order||o1'))].sort(), ['a', 'b', 'c']);
      assert.deepEqual(await store.findByRef('shop.Customer||c1'), ['b']);
      assert.deepEqual([...((await store.find('b'))?.refs ?? [])].sort(), [
        'shop.Customer||c1',
        'shop.Order||o1',
      ]);
      assert.equal((await store.find('other'))?.refs?.length, 1);
      await store.claimDue({ now: T0, limit: 1, owner: 'p1', until: at(60) });
      await store.remove('a', 'p1');
      await store.cancel('b', at(1));
      await store.add(recordOf('c', 200, { refs: ['shop.Order||o9'] }), 'replace', at(1));
      assert.deepEqual(await store.findByRef('shop.Order||o1'), []);
      assert.deepEqual(await store.findByRef('shop.Order||o9'), ['c']);
      assert.deepEqual(await store.findByRef('shop.Order||none'), []);
    });
    test('[delayed-t79] a claim counts its try before the job runs', async () => {
      const store = await create();
      await store.add(recordOf('a', 0), 'keep', T0);
      const [first] = await store.claimDue({ now: T0, limit: 1, owner: 'p1', until: at(60) });
      assert.equal(first?.attempt, 1);
      assert.equal((await store.find('a'))?.attempt, 1);
      // The pod died: its claim ends with nothing written, and the next claim counts on.
      const [second] = await store.claimDue({ now: at(61), limit: 1, owner: 'p2', until: at(120) });
      assert.equal(second?.attempt, 2);
      await store.retry('a', 'p2', at(130), { attempt: 2, lastError: error });
      const [third] = await store.claimDue({ now: at(130), limit: 1, owner: 'p3', until: at(190) });
      assert.equal(third?.attempt, 3);
    });

    test('[delayed-t111] release of an unstarted claim preserves the previous failure and schedule', async () => {
      const store = await create();
      if (store.releaseUnstarted === undefined) {
        return;
      }
      await store.add(recordOf('a', 0), 'keep', T0);
      await store.claimDue({ now: T0, limit: 1, owner: 'first', until: at(60) });
      await store.retry('a', 'first', at(30), { attempt: 1, lastError: error });
      await store.claimDue({ now: at(30), limit: 1, owner: 'next', until: at(90) });
      await store.releaseUnstarted('a', 'first');
      assert.equal((await store.find('a'))?.claimedBy, 'next');
      await store.releaseUnstarted('a', 'next');
      const released = await store.find('a');
      assert.ok(released);
      assert.equal(released.claimedBy, undefined);
      assert.equal(released.attempt, 1);
      assert.equal(released.runAt, at(30).toISOString());
      assert.deepEqual(released.lastError, error);
    });

    test('[delayed-t80] only the token of the current claim holds it longer or writes its end, and only before it ended', async () => {
      const store = await create();
      await store.add(recordOf('a', 0), 'keep', T0);
      await store.claimDue({ now: T0, limit: 1, owner: 'p1/round-1', until: at(60) });
      assert.equal(await store.extend('a', 'p1/round-1', at(90), at(30)), true);
      // Ended at 90: even its own token holds it no longer.
      assert.equal(await store.extend('a', 'p1/round-1', at(200), at(91)), false);
      const [taken] = await store.claimDue({
        now: at(91),
        limit: 1,
        owner: 'p1/round-2',
        until: at(150),
      });
      assert.equal(taken?.claimedBy, 'p1/round-2');
      // The first claim of the same pod is fenced out of every write.
      assert.equal(await store.extend('a', 'p1/round-1', at(200), at(92)), false);
      await store.retry('a', 'p1/round-1', at(500), { attempt: 1, lastError: error });
      await store.park('a', 'p1/round-1', at(92), { attempt: 1, lastError: error });
      await store.remove('a', 'p1/round-1');
      const kept = await store.find('a');
      assert.equal(kept?.claimedBy, 'p1/round-2');
      assert.equal(kept.claimedUntil, at(150).toISOString());
      assert.equal(kept.attempt, 2);
      assert.equal(kept.parkedAt, undefined);
      assert.equal(kept.lastError, undefined);
    });

    test('[delayed-t87] two pods that claim at once never get the same job, and each job goes to one of them', async () => {
      const store = await create();
      const ids = Array.from({ length: 12 }, (_, index) => `job-${String(index).padStart(2, '0')}`);
      for (const id of ids) {
        await store.add(recordOf(id, 0), 'keep', T0);
      }
      const claimOf = (owner: string) =>
        store.claimDue({ now: at(1), limit: 8, owner, until: at(60) });
      const [a, b] = await Promise.all([claimOf('pod-a/1'), claimOf('pod-b/1')]);
      const taken = [...a, ...b].map((i) => i.id);
      assert.equal(new Set(taken).size, taken.length);
      assert.ok(a.every((i) => i.claimedBy === 'pod-a/1' && i.attempt === 1));
      assert.ok(b.every((i) => i.claimedBy === 'pod-b/1' && i.attempt === 1));
      // What one pod left is taken by the next claim; nothing is claimed twice.
      const rest = await store.claimDue({ now: at(2), limit: 20, owner: 'pod-c/1', until: at(60) });
      assert.deepEqual([...taken, ...rest.map((i) => i.id)].sort(), ids);
      for (const id of taken) {
        assert.equal((await store.find(id))?.attempt, 1);
      }
    });
  });
}
