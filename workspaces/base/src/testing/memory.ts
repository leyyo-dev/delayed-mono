import type { AddOutcome } from '../add-outcome.ts';
import type { JobChangeOutcome } from '../job-change-outcome.ts';
import type { ExistsPolicy } from '../exists-policy.ts';
import type {
  ClaimDueOptions,
  DelayedJobRecord,
  DelayedStore,
  FailedTry,
  PageRequest,
  ParkedPage,
} from '../store.ts';

/** A record whose fields this store writes. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * The store of one process, in memory, for tests: every pod would keep its own jobs and lose them
 * on restart, so an application never runs on it.
 */
class MemoryDelayedStore implements DelayedStore {
  readonly name = 'memory';
  private readonly _jobs = new Map<string, DelayedJobRecord>();

  open(): Promise<void> {
    return Promise.resolve();
  }

  add(record: DelayedJobRecord, policy: ExistsPolicy, now: Date): Promise<AddOutcome> {
    const stored = this._jobs.get(record.id);
    if (stored === undefined) {
      this._jobs.set(record.id, structuredClone(record));
      return Promise.resolve('added');
    }
    if (policy === 'keep' || this._isRunning(stored, now)) {
      return Promise.resolve('kept');
    }
    const replaced: Mutable<DelayedJobRecord> = {
      ...this._waiting(stored),
      runAt: record.runAt,
      data: structuredClone(record.data),
    };
    delete replaced.refs;
    this._jobs.set(record.id, {
      ...replaced,
      ...(record.refs === undefined ? {} : { refs: [...record.refs] }),
    });
    return Promise.resolve('replaced');
  }

  find(id: string): Promise<DelayedJobRecord | undefined> {
    const stored = this._jobs.get(id);
    return Promise.resolve(stored === undefined ? undefined : structuredClone(stored));
  }

  cancel(id: string, now: Date): Promise<JobChangeOutcome> {
    const stored = this._jobs.get(id);
    if (stored === undefined) {
      return Promise.resolve('missing');
    }
    if (this._isRunning(stored, now)) {
      return Promise.resolve('running');
    }
    this._jobs.delete(id);
    return Promise.resolve('done');
  }

  reschedule(id: string, runAt: Date, now: Date): Promise<JobChangeOutcome> {
    const stored = this._jobs.get(id);
    if (stored === undefined) {
      return Promise.resolve('missing');
    }
    if (this._isRunning(stored, now)) {
      return Promise.resolve('running');
    }
    this._jobs.set(id, { ...this._waiting(stored), runAt: runAt.toISOString() });
    return Promise.resolve('done');
  }

  claimDue(options: ClaimDueOptions): Promise<readonly DelayedJobRecord[]> {
    const due = [...this._jobs.values()]
      .filter(
        (i) =>
          i.parkedAt === undefined &&
          Date.parse(i.runAt) <= options.now.getTime() &&
          !this._isRunning(i, options.now),
      )
      .sort((a, b) => Date.parse(a.runAt) - Date.parse(b.runAt) || a.id.localeCompare(b.id))
      .slice(0, Math.max(0, options.limit));
    const claimed = due.map((i) => ({
      ...i,
      attempt: i.attempt + 1,
      claimedBy: options.owner,
      claimedUntil: options.until.toISOString(),
    }));
    for (const record of claimed) {
      this._jobs.set(record.id, record);
    }
    return Promise.resolve(claimed.map((i) => structuredClone(i)));
  }

  extend(id: string, owner: string, until: Date, now: Date): Promise<boolean> {
    const stored = this._jobs.get(id);
    if (stored?.claimedBy !== owner || !this._isRunning(stored, now)) {
      return Promise.resolve(false);
    }
    this._jobs.set(id, { ...stored, claimedUntil: until.toISOString() });
    return Promise.resolve(true);
  }

  releaseUnstarted(id: string, owner: string): Promise<void> {
    const stored = this._jobs.get(id);
    if (stored?.claimedBy === owner) {
      this._jobs.set(id, { ...this._unclaimed(stored), attempt: Math.max(0, stored.attempt - 1) });
    }
    return Promise.resolve();
  }

  retry(id: string, owner: string, runAt: Date, failed: FailedTry): Promise<void> {
    const stored = this._jobs.get(id);
    if (stored?.claimedBy === owner) {
      this._jobs.set(id, {
        ...this._unclaimed(stored),
        runAt: runAt.toISOString(),
        attempt: failed.attempt,
        lastError: failed.lastError,
      });
    }
    return Promise.resolve();
  }

  park(id: string, owner: string, parkedAt: Date, failed: FailedTry): Promise<void> {
    const stored = this._jobs.get(id);
    if (stored?.claimedBy === owner) {
      this._jobs.set(id, {
        ...this._unclaimed(stored),
        parkedAt: parkedAt.toISOString(),
        attempt: failed.attempt,
        lastError: failed.lastError,
      });
    }
    return Promise.resolve();
  }

  remove(id: string, owner: string): Promise<void> {
    if (this._jobs.get(id)?.claimedBy === owner) {
      this._jobs.delete(id);
    }
    return Promise.resolve();
  }

  findByRef(ref: string): Promise<readonly string[]> {
    return Promise.resolve(
      [...this._jobs.values()].filter((i) => i.refs?.includes(ref) === true).map((i) => i.id),
    );
  }

  listParked(page: PageRequest): Promise<ParkedPage> {
    const parked = [...this._jobs.values()]
      .filter((i) => i.parkedAt !== undefined)
      .sort(
        (a, b) => (b.parkedAt ?? '').localeCompare(a.parkedAt ?? '') || a.id.localeCompare(b.id),
      );
    return Promise.resolve({
      items: parked.slice(page.offset, page.offset + page.limit).map((i) => structuredClone(i)),
      total: parked.length,
    });
  }

  /** Whether a pod holds the job's claim at `now`. */
  private _isRunning(record: DelayedJobRecord, now: Date): boolean {
    return record.claimedUntil !== undefined && Date.parse(record.claimedUntil) > now.getTime();
  }

  /** The record without its claim. */
  private _unclaimed(record: DelayedJobRecord): DelayedJobRecord {
    const copy: Mutable<DelayedJobRecord> = { ...record };
    delete copy.claimedBy;
    delete copy.claimedUntil;
    return copy;
  }

  /** The record waiting again: no claim, no park, no tries, no error. */
  private _waiting(record: DelayedJobRecord): DelayedJobRecord {
    const copy: Mutable<DelayedJobRecord> = { ...this._unclaimed(record), attempt: 0 };
    delete copy.parkedAt;
    delete copy.lastError;
    return copy;
  }
}

/**
 * A new memory store, for a store suite or a wrapper in a test; `delayedJobs.attachMemory()` attaches
 * one. Each call gives a store of its own.
 */
export function memoryDelayedStore(): DelayedStore {
  return new MemoryDelayedStore();
}
