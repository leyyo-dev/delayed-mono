import { logger, settings, timeLimits } from '@leyyo/core';
import { DelayedStoreTimeoutError } from './delayed-store-timeout.error.ts';
import { DelayedSettings } from './delayed.settings.ts';
import type { DelayedStore } from './store.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('StoreLimit'));

/** Gives the calls of a store a longest time (`DelayedSettings.storeTimeoutMs`). */
class StoreLimit {
  /**
   * The store with every call on its jobs ended in time. What a call does after its time is not
   * undone, but for a claim: its jobs are given back, so they need not wait for the claim's end.
   */
  of(store: DelayedStore): DelayedStore {
    const run = <T>(op: string, work: Promise<T>): Promise<T> => this._run(store, op, work);
    const now = store.now?.bind(store);
    const release = store.releaseUnstarted?.bind(store);
    const byRef = store.findByRef?.bind(store);
    return {
      name: store.name,
      open: () => store.open(),
      ...(now === undefined ? {} : { now: () => run('now', now()) }),
      add: (record, policy, at) => run('add', store.add(record, policy, at)),
      find: (id) => run('find', store.find(id)),
      cancel: (id, at) => run('cancel', store.cancel(id, at)),
      reschedule: (id, runAt, at) => run('reschedule', store.reschedule(id, runAt, at)),
      claimDue: (options) => {
        const work = store.claimDue(options);
        return run('claimDue', work).catch((e: unknown) => {
          if (e instanceof DelayedStoreTimeoutError) {
            this._release(store, work, options.owner);
          }
          throw e;
        });
      },
      extend: (id, owner, until, at) => run('extend', store.extend(id, owner, until, at)),
      ...(release === undefined
        ? {}
        : { releaseUnstarted: (id, owner) => run('releaseUnstarted', release(id, owner)) }),
      retry: (id, owner, runAt, failed) => run('retry', store.retry(id, owner, runAt, failed)),
      park: (id, owner, at, failed) => run('park', store.park(id, owner, at, failed)),
      remove: (id, owner) => run('remove', store.remove(id, owner)),
      ...(byRef === undefined ? {} : { findByRef: (ref) => run('findByRef', byRef(ref)) }),
      listParked: (page) => run('listParked', store.listParked(page)),
    };
  }

  private async _run<T>(store: DelayedStore, op: string, work: Promise<T>): Promise<T> {
    const timeoutMs = settings.get(DelayedSettings).storeTimeoutMs;
    if (timeoutMs > 0 && (await timeLimits.outlasts(work, timeoutMs))) {
      throw new DelayedStoreTimeoutError({ store: store.name, op, timeoutMs });
    }
    return work;
  }

  /** Gives back the jobs of a claim that came after its time. */
  private _release(
    store: DelayedStore,
    work: ReturnType<DelayedStore['claimDue']>,
    owner: string,
  ): void {
    if (store.releaseUnstarted === undefined) {
      return;
    }
    const release = store.releaseUnstarted.bind(store);
    work
      .then((late) => Promise.all(late.map((r) => release(r.id, owner))))
      .catch((e: unknown) => {
        log.debug('a claim that came late could not be given back', {
          store: store.name,
          error: String(e),
        });
      });
  }
}

/** The time limit of the calls of a store. */
export const storeLimit = new StoreLimit();
