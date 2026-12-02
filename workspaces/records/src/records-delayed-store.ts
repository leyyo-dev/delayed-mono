import { createHash } from 'node:crypto';
import { config, ConflictError, DeveloperError, logger } from '@leyyo/core';
import {
  DelayedSchemaConfig,
  type AddOutcome,
  type ChangeOutcome,
  type ClaimDueOptions,
  type DelayedJobRecord,
  type DelayedStore,
  type ExistsPolicy,
  type FailedTry,
  type PageRequest,
  type ParkedPage,
} from '@leyyo/delayed';
import type { StoreValue, StoreWhere } from '@leyyo/entity';
import {
  RECORD_MAX_LIMIT,
  RecordCollection,
  type RecordInsert,
  type SystemRecord,
} from '@leyyo/entity-records';

/** The namespace of the collections: the tables are `{prefix}delayed_jobs` and `_job_refs`. */
export const DELAYED_RECORDS_NAMESPACE = 'delayed';

/** Options of `recordsDelayedStore`. */
export interface RecordsDelayedStoreOptions {
  /** The entity store the records live in, by name; `main` when left out. */
  readonly store?: string;
  /**
   * How long the offset to the store's clock is used before it is read again, in milliseconds
   * (`clockRefreshMs` of the collections); 10 s by default, `0` reads the store's clock every time.
   */
  readonly clockRefreshMs?: number;
  /**
   * Creates the collections and their indexes at `open` unless they exist (`applySchema`);
   * `false` by default: the schema steps `records.delayed.{store}` and `delayed` of `@leyyo/core`
   * make them (`leyyo run core.schema`), and in development and test the start does
   * (`schemaSteps.isOnStart`). Pods that open together may all create them; an object another pod
   * made meanwhile counts as made.
   */
  readonly shouldCreateCollections?: boolean;
}

/**
 * The store of delayed jobs on the system records of `@leyyo/entity-records`: the collections
 * `delayed.jobs` and `delayed.job_refs` (`leyyo_delayed_jobs`, `leyyo_delayed_job_refs`) on any
 * entity store.
 */
export interface RecordsDelayedStore extends DelayedStore {
  /** The collection of the jobs, one record per job id. */
  readonly jobs: RecordCollection;
  /** The collection of the record references of the jobs (`findByRef`), one record per pair. */
  readonly refs: RecordCollection;
  /** What the schema step makes: the two collections and their indexes. */
  planSchema(): Promise<readonly string[]>;
  /**
   * Creates the collections and their indexes unless they exist (`ensure()` of the record layer):
   * a schema step, never on every connect.
   */
  applySchema(): Promise<void>;
  /** The store's clock (`now()` of the record layer); the rounds of `delayedJobs` take it. */
  now(): Promise<Date>;
  /** Always there: the references are a collection of their own. */
  findByRef(ref: string): Promise<readonly string[]>;
}

/**
 * The fields the claim of the record layer reads and writes: `dueAt` (the `runAt` of a waiting job
 * in milliseconds; a parked job has none, so it is never claimed), `claimedBy` (the claim's token,
 * the runner's owner) and `claimUntil` (the end of the claim in milliseconds).
 */
const CLAIMS = { due: 'dueAt', token: 'claimedBy', until: 'claimUntil' } as const;

/** The index of the parked jobs: their list, the latest parked first. */
const JOB_INDEXES = [{ name: 'parked', fields: ['state', 'parkedMs', 'id'] }] as const;
/** The indexes of the references: the jobs of a reference, the references of a job. */
const REF_INDEXES = [
  { name: 'ref', fields: ['ref', 'jobId'] },
  { name: 'job', fields: ['jobId'] },
] as const;

/** How often a change that lost a race (a moved revision) reads the record again. */
const TRIES = 5;
/** How often `applySchema` runs `ensure` in all, when another pod made an object meanwhile. */
const SCHEMA_TRIES = 3;
/** How many references `findByRef` reads at once. */
const REF_PAGE = 500;

/** A record whose fields the store writes. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** What a change of one record does with what it read: write it, remove it, or leave it. */
type Change<T> =
  | { readonly write: StoreValue; readonly result: T }
  | { readonly remove: true; readonly result: T }
  | { readonly result: T };

const log = logger.named('leyyo.delayed.records.RecordsDelayedStore');

/** A value without `undefined` fields, as a record body. */
const bodyOf = (value: object): StoreValue => JSON.parse(JSON.stringify(value)) as StoreValue;

/**
 * A job as a record: the job without `claimedUntil` and `isolation` (which rides in its `data`),
 * with `state`, `dueAt` while it waits, `parkedMs` while it is parked and `claimUntil`.
 */
const jobBody = (record: DelayedJobRecord): StoreValue => {
  const copy: Mutable<DelayedJobRecord> = { ...record };
  const claimedUntil = copy.claimedUntil;
  delete copy.claimedUntil;
  delete copy.isolation;
  const parkedAt = copy.parkedAt;
  return bodyOf({
    ...copy,
    ...(parkedAt === undefined
      ? { state: 'waiting', dueAt: Date.parse(copy.runAt) }
      : { state: 'parked', parkedMs: Date.parse(parkedAt) }),
    ...(claimedUntil === undefined ? {} : { claimUntil: Date.parse(claimedUntil) }),
  });
};

/** The job of a record: `claimedUntil` back as ISO 8601, without the fields of the queries. */
const jobOf = (value: StoreValue): DelayedJobRecord => {
  const copy: StoreValue = { ...value };
  const until = copy['claimUntil'];
  delete copy['state'];
  delete copy['dueAt'];
  delete copy['parkedMs'];
  delete copy['claimUntil'];
  if (typeof until === 'number' && typeof copy['claimedBy'] === 'string') {
    copy['claimedUntil'] = new Date(until).toISOString();
  } else {
    delete copy['claimedBy'];
  }
  return copy as unknown as DelayedJobRecord;
};

/** The job without its claim. */
const unclaimed = (record: DelayedJobRecord): Mutable<DelayedJobRecord> => {
  const copy: Mutable<DelayedJobRecord> = { ...record };
  delete copy.claimedBy;
  delete copy.claimedUntil;
  return copy;
};

/** The job waiting again: no claim, no park, no tries, no error. */
const waiting = (record: DelayedJobRecord): Mutable<DelayedJobRecord> => {
  const copy: Mutable<DelayedJobRecord> = { ...unclaimed(record), attempt: 0 };
  delete copy.parkedAt;
  delete copy.lastError;
  return copy;
};

/** Whether a pod holds the job's claim at `now`: its claim ends after it. */
const isRunning = (record: DelayedJobRecord, now: Date): boolean =>
  record.claimedUntil !== undefined && Date.parse(record.claimedUntil) > now.getTime();

/** The key of a reference of a job: short and of one form whatever the reference is. */
const refKey = (jobId: string, ref: string): string =>
  createHash('sha256').update(`${jobId}\n${ref}`).digest('hex');

/**
 * Every change of a job is a write at the revision read (compare-and-set), so of two pods one
 * wins; the claim is the record layer's (`FOR UPDATE SKIP LOCKED` where the store has it, else a
 * loop by revision), at the time the runner gives, which it takes from the store's clock.
 */
class RecordsDelayedStoreImpl implements RecordsDelayedStore {
  readonly name: string;
  readonly jobs: RecordCollection;
  readonly refs: RecordCollection;
  private readonly _shouldCreateCollections: boolean;

  constructor(options: RecordsDelayedStoreOptions) {
    const store = options.store ?? 'main';
    this.name = `records:${store}`;
    this._shouldCreateCollections = options.shouldCreateCollections ?? false;
    const base = {
      namespace: DELAYED_RECORDS_NAMESPACE,
      store,
      // DELAYED_SCHEMA_ON_START, else SCHEMA_ON_START, decides whether the start makes them.
      schemaOnStart: () => config.get(DelayedSchemaConfig).onStart,
      ...(options.clockRefreshMs === undefined ? {} : { clockRefreshMs: options.clockRefreshMs }),
    };
    this.jobs = RecordCollection.define({
      ...base,
      name: 'jobs',
      claims: CLAIMS,
      indexes: JOB_INDEXES,
    });
    this.refs = RecordCollection.define({ ...base, name: 'job_refs', indexes: REF_INDEXES });
  }

  /**
   * Finds the entity store and checks that it gives the clock and `claimDue` (the jobs); with
   * `shouldCreateCollections`, creates the collections first. Then `start()` of each collection
   * makes them where `DELAYED_SCHEMA_ON_START`, else `SCHEMA_ON_START` (`schemaSteps.isOnStart` of
   * `@leyyo/core`), says so (development and test) and checks that they and their indexes exist,
   * so in staging and production the start stops until `leyyo run core.schema` made them.
   * @throws {DeveloperError} `leyyo.entity.records.missing-collection`,
   * `leyyo.entity.store.not-found`, `leyyo.entity.store.no-capability`.
   */
  async open(): Promise<void> {
    // The schema first: the start checks that the collections and their indexes exist.
    if (this._shouldCreateCollections) {
      await this.applySchema();
    }
    await this.jobs.start();
    await this.refs.start();
  }

  planSchema(): Promise<readonly string[]> {
    const plan = (
      records: RecordCollection,
      indexes: readonly { readonly name: string; readonly fields: readonly string[] }[],
    ): string =>
      [
        `collection ${records.table}`,
        ...indexes.map((i) => `index ix_${records.table}_${i.name} (${i.fields.join(', ')})`),
      ].join(', ');
    return Promise.resolve([
      plan(this.jobs, [...JOB_INDEXES, { name: 'due', fields: [CLAIMS.due] }]),
      plan(this.refs, REF_INDEXES),
    ]);
  }

  /**
   * Pods that start together race for the same objects: on PostgreSQL `CREATE TABLE IF NOT EXISTS`
   * does not hold against a creation still running (the second fails on its catalog). So a failed
   * `ensure` runs again: the second finds the objects the other pod made; a failure that stays (a
   * missing permission) is thrown by the last try. A developer error is thrown at once.
   */
  async applySchema(): Promise<void> {
    for (const records of [this.jobs, this.refs]) {
      for (let attempt = 1; ; attempt++) {
        try {
          await records.ensure();
          break;
        } catch (e) {
          if (e instanceof DeveloperError || attempt >= SCHEMA_TRIES) {
            throw e;
          }
        }
      }
    }
  }

  async now(): Promise<Date> {
    return new Date(await this.jobs.now());
  }

  /**
   * Inserts the job unless its id is there. With `replace`, a job that is not running is written
   * at the revision read: the new `runAt`, `data` and references, its tries, park and error
   * cleared. A job removed between the read and the write is inserted again.
   */
  async add(record: DelayedJobRecord, policy: ExistsPolicy, now: Date): Promise<AddOutcome> {
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const inserted = await this._insert(this.jobs, record.id, jobBody(record));
      if (inserted.isInserted) {
        await this._writeRefs(record.id, record.refs);
        return 'added';
      }
      if (policy === 'keep') {
        return 'kept';
      }
      let before: readonly string[] = [];
      const outcome = await this._change<AddOutcome | undefined>(
        this.jobs,
        record.id,
        undefined,
        (found) => {
          const stored = jobOf(found.value);
          if (isRunning(stored, now)) {
            return { result: 'kept' };
          }
          before = stored.refs ?? [];
          const next: Mutable<DelayedJobRecord> = {
            ...waiting(stored),
            runAt: record.runAt,
            data: record.data,
          };
          delete next.refs;
          if (record.refs !== undefined) {
            next.refs = [...record.refs];
          }
          return { write: jobBody(next), result: 'replaced' };
        },
      );
      if (outcome === 'replaced') {
        const after = new Set(record.refs ?? []);
        await this._removeRefs(
          record.id,
          before.filter((r) => !after.has(r)),
        );
        await this._writeRefs(record.id, record.refs);
      }
      if (outcome !== undefined) {
        return outcome;
      }
      // Removed between the insert and the read: insert again.
    }
    return 'kept';
  }

  async find(id: string): Promise<DelayedJobRecord | undefined> {
    const found = await this.jobs.get(id);
    return found === undefined ? undefined : jobOf(found.value);
  }

  async cancel(id: string, now: Date): Promise<ChangeOutcome> {
    let refs: readonly string[] = [];
    const outcome = await this._change<ChangeOutcome>(this.jobs, id, 'missing', (found) => {
      const stored = jobOf(found.value);
      if (isRunning(stored, now)) {
        return { result: 'running' };
      }
      refs = stored.refs ?? [];
      return { remove: true, result: 'done' };
    });
    if (outcome === 'done') {
      await this._removeRefs(id, refs);
    }
    return outcome;
  }

  async reschedule(id: string, runAt: Date, now: Date): Promise<ChangeOutcome> {
    return this._change<ChangeOutcome>(this.jobs, id, 'missing', (found) => {
      const stored = jobOf(found.value);
      return isRunning(stored, now)
        ? { result: 'running' }
        : { write: jobBody({ ...waiting(stored), runAt: runAt.toISOString() }), result: 'done' };
    });
  }

  /**
   * Claims the due jobs with the claim of the record layer at the round's time, then counts the
   * try of each in a write at the revision the claim returned, before any of them runs. A pod that
   * dies between the two writes leaves the try uncounted, but it never ran the job either.
   */
  async claimDue(options: ClaimDueOptions): Promise<readonly DelayedJobRecord[]> {
    const limit = Math.min(RECORD_MAX_LIMIT, Math.floor(options.limit));
    if (limit < 1) {
      return [];
    }
    const claimed = await this.jobs.collection.claimDue({
      paths: CLAIMS,
      now: options.now.getTime(),
      until: options.until.getTime(),
      token: options.owner,
      limit,
    });
    const counted: DelayedJobRecord[] = [];
    for (const found of claimed) {
      // The entity store's record carries its revision as `cas`, as the layer's `revision`.
      const record = { key: found.key, value: found.value, revision: found.cas ?? '' };
      const job = await this._count(record, options.owner);
      if (job !== undefined) {
        counted.push(job);
      }
    }
    return counted.sort(
      (a, b) => Date.parse(a.runAt) - Date.parse(b.runAt) || a.id.localeCompare(b.id),
    );
  }

  async extend(id: string, owner: string, until: Date, now: Date): Promise<boolean> {
    return this._change<boolean>(this.jobs, id, false, (found) => {
      const stored = jobOf(found.value);
      return stored.claimedBy !== owner || !isRunning(stored, now)
        ? { result: false }
        : { write: jobBody({ ...stored, claimedUntil: until.toISOString() }), result: true };
    });
  }

  async retry(id: string, owner: string, runAt: Date, failed: FailedTry): Promise<void> {
    await this._release(id, owner, (stored) => ({
      ...unclaimed(stored),
      runAt: runAt.toISOString(),
      attempt: failed.attempt,
      lastError: failed.lastError,
    }));
  }

  async park(id: string, owner: string, parkedAt: Date, failed: FailedTry): Promise<void> {
    await this._release(id, owner, (stored) => ({
      ...unclaimed(stored),
      parkedAt: parkedAt.toISOString(),
      attempt: failed.attempt,
      lastError: failed.lastError,
    }));
  }

  async remove(id: string, owner: string): Promise<void> {
    let refs: readonly string[] | undefined;
    await this._change<undefined>(this.jobs, id, undefined, (found) => {
      const stored = jobOf(found.value);
      if (stored.claimedBy !== owner) {
        return { result: undefined };
      }
      refs = stored.refs ?? [];
      return { remove: true, result: undefined };
    });
    if (refs !== undefined) {
      await this._removeRefs(id, refs);
    }
  }

  /**
   * The ids of the jobs of a reference, a page of the references at a time. A reference whose job
   * is gone (a pod died between the two writes) finds a job that is not there; its cancel finds
   * nothing.
   */
  async findByRef(ref: string): Promise<readonly string[]> {
    const ids: string[] = [];
    const where: StoreWhere[] = [{ path: 'ref', op: 'eq', values: [ref] }];
    for (let offset = 0; ; offset += REF_PAGE) {
      const page = await this.refs.collection.find({
        where,
        orderBy: [{ path: 'jobId', direction: 'asc' }],
        limit: REF_PAGE,
        offset,
        isConsistent: true,
      });
      ids.push(...page.map((r) => r.value['jobId'] as string));
      if (page.length < REF_PAGE) {
        return ids;
      }
    }
  }

  /**
   * A page of the parked jobs, the latest parked first (then by id), and their count. The layer's
   * `find` takes no offset and gives no count, so the page reads the entity store's collection
   * itself, on the index `parked (state, parkedMs, id)` (the jobs have no TTL, so none is hidden).
   */
  async listParked(page: PageRequest): Promise<ParkedPage> {
    const where: StoreWhere[] = [{ path: 'state', op: 'eq', values: ['parked'] }];
    const collection = this.jobs.collection;
    const found = await collection.find({
      where,
      orderBy: [
        { path: 'parkedMs', direction: 'desc' },
        { path: 'id', direction: 'asc' },
      ],
      limit: page.limit,
      offset: page.offset,
      isConsistent: true,
    });
    return {
      items: found.map((r) => jobOf(r.value)),
      total: await collection.count(where, { isConsistent: true }),
    };
  }

  /**
   * Counts the try of a claimed job: `attempt` raised at the revision the claim returned, or, when
   * a write came between, at the revision read again while the claim is still the owner's.
   */
  private async _count(found: SystemRecord, owner: string): Promise<DelayedJobRecord | undefined> {
    const job = jobOf(found.value);
    const counted = { ...job, attempt: job.attempt + 1 };
    try {
      await this.jobs.update(found.key, jobBody(counted), found.revision);
      return counted;
    } catch (e) {
      if (!(e instanceof ConflictError)) {
        throw e;
      }
    }
    return this._change<DelayedJobRecord | undefined>(this.jobs, found.key, undefined, (again) => {
      const stored = jobOf(again.value);
      if (stored.claimedBy !== owner || stored.claimedUntil !== job.claimedUntil) {
        return { result: undefined };
      }
      const next = { ...stored, attempt: stored.attempt + 1 };
      return { write: jobBody(next), result: next };
    });
  }

  /** Writes how a failed try ended, only while `owner` holds the claim; frees the claim. */
  private async _release(
    id: string,
    owner: string,
    next: (stored: DelayedJobRecord) => DelayedJobRecord,
  ): Promise<void> {
    await this._change<undefined>(this.jobs, id, undefined, (found) => {
      const stored = jobOf(found.value);
      return stored.claimedBy === owner
        ? { write: jobBody(next(stored)), result: undefined }
        : { result: undefined };
    });
  }

  /**
   * Writes the references of a job. Not in the job's write: a reference left behind finds a job
   * that is gone (its cancel finds nothing), and a missing one leaves the job to be skipped at its
   * time, which `@leyyo/delayed-entity` does anyway.
   */
  private async _writeRefs(jobId: string, refs: readonly string[] | undefined): Promise<void> {
    for (const ref of new Set(refs ?? [])) {
      await this._insert(this.refs, refKey(jobId, ref), { ref, jobId });
    }
  }

  /** Removes references of a job; one another write removed or changed meanwhile is left. */
  private async _removeRefs(jobId: string, refs: readonly string[]): Promise<void> {
    for (const ref of new Set(refs)) {
      await this._change<undefined>(this.refs, refKey(jobId, ref), undefined, () => ({
        remove: true,
        result: undefined,
      }));
    }
  }

  /**
   * `insertIfAbsent`, tried again after a conflict of the database between two inserts of one key
   * (MySQL may stop one of them as a deadlock), up to `TRIES` times.
   * @throws {ConflictError} When the inserts kept meeting.
   */
  private async _insert(
    records: RecordCollection,
    key: string,
    value: StoreValue,
  ): Promise<RecordInsert> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await records.insertIfAbsent(key, value);
      } catch (e) {
        if (!(e instanceof ConflictError) || attempt >= TRIES) {
          throw e;
        }
      }
    }
  }

  /**
   * Reads the record, decides with `decide` and writes or removes it at the revision read; a
   * change that lost a race reads again, up to `TRIES` times. A missing record gives `missing`.
   * @throws {ConflictError} When the record kept changing.
   */
  private async _change<T>(
    records: RecordCollection,
    key: string,
    missing: T,
    decide: (found: SystemRecord) => Change<T>,
  ): Promise<T> {
    let conflict: unknown;
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const found = await records.get(key);
      if (found === undefined) {
        return missing;
      }
      const change = decide(found);
      try {
        if ('write' in change) {
          await records.update(key, change.write, found.revision);
        } else if ('remove' in change) {
          await records.remove(key, found.revision);
        }
        return change.result;
      } catch (e) {
        if (!(e instanceof ConflictError)) {
          throw e;
        }
        conflict = e;
      }
    }
    log.warn('a delayed job record kept meeting other writes and was not changed', conflict, {
      key,
      collection: records.table,
      tries: TRIES,
    });
    throw conflict;
  }
}

/**
 * A new store of delayed jobs on the system records of an entity store:
 * `delayedJobs.use(recordsDelayedStore({ store: 'main' }))`.
 * @throws {DeveloperError} `leyyo.entity.records.invalid-name` for a configured table prefix that
 * makes a name too long (at the first use).
 */
export function recordsDelayedStore(options: RecordsDelayedStoreOptions = {}): RecordsDelayedStore {
  return new RecordsDelayedStoreImpl(options);
}
