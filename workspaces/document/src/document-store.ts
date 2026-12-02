import { container, DeveloperError, logger, Token } from '@leyyo/core';
import type {
  AddOutcome,
  ChangeOutcome,
  ClaimDueOptions,
  DelayedJobRecord,
  DelayedStore,
  ExistsPolicy,
  FailedTry,
  PageRequest,
  ParkedPage,
} from '@leyyo/delayed';
import {
  DocumentBase,
  DocumentChangedError,
  DocumentExistsError,
  DocumentMissingError,
  documents,
  type DocumentCollection,
  type DocumentRecord,
  type DocumentValue,
} from '@leyyo/document';

/** Options of `documentDelayedStore`. */
export interface DocumentDelayedStoreOptions {
  /** The collection of the jobs; `delayed_jobs` by default. */
  readonly collection?: string;
  /**
   * Creates the collection and its index whenever the store opens (`ensureCollection`,
   * `ensureIndex`). Without it the schema step `delayed` of `@leyyo/core` makes them
   * (`leyyo run core.schema`, or at the start where `schemaSteps.isOnStart` says so).
   */
  readonly shouldCreateCollections?: boolean;
}

/** A document store, given by its name in `documents`, a DI token or the object itself (`prv.6.3`). */
export type DocumentRef = string | Token<DocumentBase> | DocumentBase;

/**
 * A job as a document: the record, and `availableAt`, when a pod may claim it: its `runAt` while it
 * waits, the end of its claim while it runs, missing while it is parked. One condition
 * (`availableAt <= now`) and one index find the due jobs, with no OR, which not every store has.
 */
type StoredJob = DelayedJobRecord & { readonly availableAt?: string };

/** What a change of one job does with what it read. */
type Change<T> =
  | { readonly write: DelayedJobRecord; readonly result: T }
  | { readonly remove: true; readonly result: T }
  | { readonly result: T };

/** How often a change that lost a race (a changed CAS) reads the job again. */
const RETRIES = 5;

const log = logger.named('leyyo.delayed.document.DocumentDelayedStore');

/** Whether the value is a document store; narrows to `DocumentBase` with its unknown parameters. */
const isDocumentStore = (value: unknown): value is DocumentBase => value instanceof DocumentBase;

/** Whether a pod holds the job's claim at `now`. */
const isRunning = (record: DelayedJobRecord, now: Date): boolean =>
  record.claimedUntil !== undefined && Date.parse(record.claimedUntil) > now.getTime();

/** A record whose fields the store writes. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** The record without its claim. */
const unclaimed = (record: DelayedJobRecord): DelayedJobRecord => {
  const copy: Mutable<DelayedJobRecord> = { ...record };
  delete copy.claimedBy;
  delete copy.claimedUntil;
  return copy;
};

/** The record waiting again: no claim, no park, no tries, no error. */
const waiting = (record: DelayedJobRecord): DelayedJobRecord => {
  const copy: Mutable<DelayedJobRecord> = { ...unclaimed(record), attempt: 0 };
  delete copy.parkedAt;
  delete copy.lastError;
  return copy;
};

/**
 * The store of delayed jobs on a store of `@leyyo/document` (Couchbase, MongoDB, Cosmos DB,
 * DynamoDB, Firestore): one document per job, keyed by its id. Every change reads the job and
 * writes it guarded by its CAS, so pods never take the same job twice.
 */
class DocumentDelayedStore implements DelayedStore {
  private readonly _ref: DocumentRef;
  private readonly _collectionName: string;
  private readonly _shouldCreate: boolean;
  private _collection: DocumentCollection | undefined;
  private _resolved: DocumentCollection | undefined;

  constructor(ref: DocumentRef, options: DocumentDelayedStoreOptions) {
    this._ref = ref;
    this._collectionName = options.collection ?? 'delayed_jobs';
    this._shouldCreate = options.shouldCreateCollections ?? false;
  }

  get name(): string {
    const store = this._collection?.store;
    return `document:${store?.name ?? (typeof this._ref === 'string' ? this._ref : '?')}`;
  }

  /**
   * Resolves the store and, with `shouldCreateCollections`, creates the collection and its index.
   * @throws {DeveloperError} `leyyo.delayed.document.not-found`, `leyyo.delayed.document.wrong-kind`.
   */
  async open(): Promise<void> {
    const collection = this._connect();
    if (this._shouldCreate) {
      await this.applySchema();
    }
    this._collection = collection;
  }

  planSchema(): Promise<readonly string[]> {
    return Promise.resolve([
      `collection ${this._collectionName}, index ix_delayed_jobs_available (availableAt), index ix_delayed_jobs_refs (refs, a list)`,
    ]);
  }

  async applySchema(): Promise<void> {
    const collection = this._connect();
    await collection.ensureCollection();
    await collection.ensureIndex({ name: 'ix_delayed_jobs_available', fields: ['availableAt'] });
    await collection.ensureIndex({ name: 'ix_delayed_jobs_refs', fields: ['refs'], isList: true });
  }

  async findByRef(ref: string): Promise<readonly string[]> {
    const found = await this._ready().find({
      where: [{ path: 'refs', op: 'includes', values: [ref] }],
      select: ['id'],
      isConsistent: true,
    });
    return found.map((i) => i.key);
  }

  /** The record with the references given, or without any. */
  private _withRefs(
    record: DelayedJobRecord,
    refs: readonly string[] | undefined,
  ): DelayedJobRecord {
    const copy: Mutable<DelayedJobRecord> = { ...record };
    delete copy.refs;
    return refs === undefined || refs.length === 0 ? copy : { ...copy, refs };
  }

  /** The collection of the jobs in the store of the reference, resolved once. */
  private _connect(): DocumentCollection {
    this._resolved ??= this._resolve().collection(this._collectionName);
    return this._resolved;
  }

  async add(record: DelayedJobRecord, policy: ExistsPolicy, now: Date): Promise<AddOutcome> {
    const jobs = this._ready();
    try {
      await jobs.insert(record.id, this._documentOf(record));
      return 'added';
    } catch (e) {
      if (!(e instanceof DocumentExistsError)) {
        throw e;
      }
    }
    if (policy === 'keep') {
      return 'kept';
    }
    return this._change<AddOutcome>(record.id, 'kept', (found) =>
      isRunning(found, now)
        ? { result: 'kept' }
        : {
            write: this._withRefs(
              { ...waiting(found), runAt: record.runAt, data: record.data },
              record.refs,
            ),
            result: 'replaced',
          },
    );
  }

  async find(id: string): Promise<DelayedJobRecord | undefined> {
    const found = await this._ready().get(id);
    return found === undefined ? undefined : this._recordOf(found);
  }

  cancel(id: string, now: Date): Promise<ChangeOutcome> {
    return this._change<ChangeOutcome>(id, 'missing', (found) =>
      isRunning(found, now) ? { result: 'running' } : { remove: true, result: 'done' },
    );
  }

  reschedule(id: string, runAt: Date, now: Date): Promise<ChangeOutcome> {
    return this._change<ChangeOutcome>(id, 'missing', (found) =>
      isRunning(found, now)
        ? { result: 'running' }
        : { write: { ...waiting(found), runAt: runAt.toISOString() }, result: 'done' },
    );
  }

  /**
   * Reads the due jobs, the oldest first, and claims each with a write guarded by its CAS; a job
   * another pod claimed in between fails its CAS and is left to that pod.
   */
  async claimDue(options: ClaimDueOptions): Promise<readonly DelayedJobRecord[]> {
    const jobs = this._ready();
    const now = options.now.toISOString();
    const due = await jobs.find({
      where: [{ path: 'availableAt', op: 'lte', values: [now] }],
      orderBy: [{ path: 'availableAt', direction: 'asc' }],
      limit: Math.max(0, options.limit),
      isConsistent: true,
    });
    const claimed: DelayedJobRecord[] = [];
    for (const found of due) {
      const record = this._recordOf(found);
      if (
        record.parkedAt !== undefined ||
        Date.parse(record.runAt) > options.now.getTime() ||
        isRunning(record, options.now)
      ) {
        continue;
      }
      const taken: DelayedJobRecord = {
        ...record,
        attempt: record.attempt + 1,
        claimedBy: options.owner,
        claimedUntil: options.until.toISOString(),
      };
      try {
        await jobs.replace(found.key, this._documentOf(taken), this._guard(found));
        claimed.push(taken);
      } catch (e) {
        if (!(e instanceof DocumentChangedError || e instanceof DocumentMissingError)) {
          throw e;
        }
      }
    }
    return claimed.sort(
      (a, b) => Date.parse(a.runAt) - Date.parse(b.runAt) || a.id.localeCompare(b.id),
    );
  }

  extend(id: string, owner: string, until: Date, now: Date): Promise<boolean> {
    return this._change<boolean>(id, false, (found) =>
      found.claimedBy === owner && isRunning(found, now)
        ? { write: { ...found, claimedUntil: until.toISOString() }, result: true }
        : { result: false },
    );
  }

  async retry(id: string, owner: string, runAt: Date, failed: FailedTry): Promise<void> {
    await this._change<undefined>(id, undefined, (found) =>
      found.claimedBy === owner
        ? {
            write: { ...unclaimed(found), runAt: runAt.toISOString(), ...failed },
            result: undefined,
          }
        : { result: undefined },
    );
  }

  async park(id: string, owner: string, parkedAt: Date, failed: FailedTry): Promise<void> {
    await this._change<undefined>(id, undefined, (found) =>
      found.claimedBy === owner
        ? {
            write: { ...unclaimed(found), parkedAt: parkedAt.toISOString(), ...failed },
            result: undefined,
          }
        : { result: undefined },
    );
  }

  async remove(id: string, owner: string): Promise<void> {
    await this._change<undefined>(id, undefined, (found) =>
      found.claimedBy === owner ? { remove: true, result: undefined } : { result: undefined },
    );
  }

  async listParked(page: PageRequest): Promise<ParkedPage> {
    const jobs = this._ready();
    const where = [{ path: 'parkedAt', op: 'not-undefined' as const }];
    const found = await jobs.find({
      where,
      orderBy: [
        { path: 'parkedAt', direction: 'desc' },
        { path: 'id', direction: 'asc' },
      ],
      limit: page.limit,
      offset: page.offset,
      isConsistent: true,
    });
    return {
      items: found.map((i) => this._recordOf(i)),
      total: await jobs.count(where, { isConsistent: true }),
    };
  }

  /**
   * Reads the job, decides with `decide` and writes or removes it guarded by its CAS; a write that
   * lost a race reads again, up to `RETRIES` times. A missing job gives `missing`.
   * @throws {DocumentChangedError} when the job kept changing.
   */
  private async _change<T>(
    id: string,
    missing: T,
    decide: (found: DelayedJobRecord) => Change<T>,
  ): Promise<T> {
    const jobs = this._ready();
    let conflict: unknown;
    for (let attempt = 0; attempt < RETRIES; attempt++) {
      const found = await jobs.get(id);
      if (found === undefined) {
        return missing;
      }
      const change = decide(this._recordOf(found));
      try {
        if ('write' in change) {
          await jobs.replace(id, this._documentOf(change.write), this._guard(found));
        } else if ('remove' in change) {
          await jobs.remove(id, this._guard(found));
        }
        return change.result;
      } catch (e) {
        if (!(e instanceof DocumentChangedError || e instanceof DocumentMissingError)) {
          throw e;
        }
        conflict = e;
      }
    }
    log.warn('a delayed job kept meeting other writes and was not changed', conflict, {
      jobId: id,
      tries: RETRIES,
    });
    throw conflict;
  }

  private _guard(found: DocumentRecord): { readonly cas?: string } {
    return found.cas === undefined ? {} : { cas: found.cas };
  }

  /** The job as a document: its `availableAt`, and no `undefined` fields. */
  private _documentOf(record: DelayedJobRecord): DocumentValue {
    const availableAt =
      record.parkedAt !== undefined
        ? undefined
        : (record.claimedUntil ?? record.runAt) > record.runAt
          ? record.claimedUntil
          : record.runAt;
    const stored: StoredJob = { ...record, ...(availableAt === undefined ? {} : { availableAt }) };
    return JSON.parse(JSON.stringify(stored)) as DocumentValue;
  }

  /** The record of a document, without `availableAt`. */
  private _recordOf(found: DocumentRecord): DelayedJobRecord {
    const copy: Mutable<StoredJob> = { ...(found.value as unknown as StoredJob) };
    delete copy.availableAt;
    return copy;
  }

  private _ready(): DocumentCollection {
    if (this._collection === undefined) {
      throw new DeveloperError(
        'leyyo.delayed.document.not-open',
        'The document store is used before open()',
        {
          store: this.name,
          hint: 'delayedJobs opens its store before the first use; a store used directly must be opened first.',
          fix: 'await store.open() before using it, or give it to delayedJobs.use(store).',
        },
      );
    }
    return this._collection;
  }

  /** The store of the reference (`prv.6.3`). */
  private _resolve(): DocumentBase {
    const ref = this._ref;
    if (typeof ref === 'string') {
      const found = documents.find(ref);
      if (found === undefined) {
        throw new DeveloperError(
          'leyyo.delayed.document.not-found',
          `No document store is named "${ref}"; attach it before the application starts`,
          {
            name: ref,
            hint: 'A name is looked up in the pool of document stores (documents) when the store opens.',
            fix: `Create the store with the name "${ref}" (e.g. DocumentMongodb.named('${ref}').configure(...)), or pass the store itself.`,
          },
        );
      }
      return found;
    }
    const value: unknown = ref instanceof Token ? container.get(ref) : ref;
    if (!isDocumentStore(value)) {
      throw new DeveloperError(
        'leyyo.delayed.document.wrong-kind',
        'The store takes a document store',
        {
          given: typeof value,
          hint: 'documentDelayedStore takes a store of @leyyo/document: its name in documents, its token or the object.',
          fix: "documentDelayedStore('main'), or the store .attach() returned.",
        },
      );
    }
    return value;
  }
}

/**
 * The store of delayed jobs on a document store, given by name, token or object (`prv.6.3`):
 * `delayedJobs.use(documentDelayedStore('main', { shouldCreateCollections: true }))`.
 */
export function documentDelayedStore(
  ref: DocumentRef,
  options: DocumentDelayedStoreOptions = {},
): DelayedStore {
  return new DocumentDelayedStore(ref, options);
}
