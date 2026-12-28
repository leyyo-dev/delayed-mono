import { DeveloperError, getFqn, logger, type AnyClass } from '@leyyo/core';
import { entityContext, lookupSources, repositories, type EntityIsolation } from '@leyyo/entity';
import type { RecordSkipReason } from './record-skip-reason.ts';
import type { SkipWhen } from './skip-when.ts';
import { FQN } from './leyyo/namespace.ts';

/** What a job expects of a record besides being live. */
export interface TieExpectation {
  /** The record's revision when the job was scheduled: any later write skips the job. */
  readonly revision?: number;
  /** A field of the record (a dotted path) and the values it may have; another value skips the job. */
  readonly field?: string;
  readonly values?: readonly unknown[];
}

/** A record a job is tied to, as the job's data keeps it (JSON). */
export interface RecordTie extends TieExpectation {
  /** The entity's FQN. */
  readonly entity: string;
  readonly id: string;
  /** The isolation values of the record, for an isolated entity. */
  readonly isolation?: EntityIsolation;
}

/** The data of a job tied to records: its own fields, its records and when it is skipped. */
export interface TiedJobData {
  readonly records: readonly RecordTie[];
  /** `any` by default. */
  readonly skipWhen?: SkipWhen;
}

/** What `recordTies.of` takes besides the class and the id. */
export interface TieOptions extends TieExpectation {
  /** The isolation values of the record; those of the call without it, for an isolated entity. */
  readonly isolation?: EntityIsolation;
}

/** Ties delayed jobs to records of `@leyyo/entity` and checks them before a job runs. */
export interface RecordTies {
  /**
   * A tie to a record: of an entity with a repository in this service
   * (`recordTies.of(Invoice, invoice.id, { field: 'status', values: ['sent'] })`), or of another
   * service's entity registered as a remote (`lookupSources.remote(...)`), given by its class or its
   * FQN. A remote record is read as its live ref: its field is one of the ref, and it has
   * no revision to expect.
   * @throws {DeveloperError} `leyyo.delayed.entity.no-source`, `leyyo.delayed.entity.invalid-tie`.
   */
  of(entity: AnyClass | string, id: string, options?: TieOptions): RecordTie;
  /**
   * Why the job is skipped, or `undefined` when it runs: with `skipWhen: 'any'` the reason of the
   * first record that is not as expected, with `'all'` `records-gone` when none is. A record is
   * read from the store past the cache. A job without records runs.
   * A record of another service is gone when its remote does not give it (removed or in the trash:
   * `record-removed`); a remote that cannot be reached fails the try, which is tried again.
   * @throws {DeveloperError} `leyyo.delayed.entity.no-source` for an entity this service has
   * neither a repository nor a remote of (the try fails, and the job is parked after its last try).
   */
  check(data: TiedJobData): Promise<RecordSkipReason | undefined>;
  /**
   * The reference of a record, the same for a tie and for an event of the record
   * (`{entity}|{isolation}|{id}`, the isolation values sorted by name): what `refsOf` keeps with a
   * job and `delayedJobs.cancelByRef` looks for.
   */
  refOf(record: {
    readonly entity: string;
    readonly id: string;
    readonly isolation?: EntityIsolation;
  }): string;
}

const log = logger.named(FQN.of('RecordTies'));

/** The value at a dotted path of a record. */
const valueAt = (record: unknown, path: string): unknown =>
  path
    .split('.')
    .reduce<unknown>(
      (value, part) =>
        value !== null && typeof value === 'object'
          ? (value as Record<string, unknown>)[part]
          : undefined,
      record,
    );

/** Whether two JSON values are equal. */
const isSame = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

class RecordTiesImpl implements RecordTies {
  of(entity: AnyClass | string, id: string, options: TieOptions = {}): RecordTie {
    const fqn = this._fqnOf(entity);
    const isLocal = repositories.findByFqn(fqn) !== undefined;
    if (!isLocal && lookupSources.find(fqn) === undefined) {
      throw this._noSource(fqn);
    }
    if ((options.field === undefined) !== (options.values === undefined)) {
      throw this._invalidTie(fqn, id, 'A tie expects a field together with its values', {
        hint: 'A field of the record is checked against the values it may have; one without the other checks nothing.',
        fix: "recordTies.of(Invoice, id, { field: 'status', values: ['sent'] }), or neither.",
      });
    }
    if (!isLocal && options.revision !== undefined) {
      throw this._invalidTie(fqn, id, 'A record of another service has no revision to expect', {
        hint: 'Another service gives the live ref of its record, not its revision; a job can expect a field of the ref instead.',
        fix: "recordTies.of('crm.Customer', id, { field: 'status', values: ['active'] }), with a field of the ref.",
      });
    }
    const isolation = this._isolationOf(fqn, id, options.isolation);
    return {
      entity: fqn,
      id,
      ...(isolation === undefined ? {} : { isolation }),
      ...(options.revision === undefined ? {} : { revision: options.revision }),
      ...(options.field === undefined ? {} : { field: options.field, values: options.values }),
    };
  }

  refOf(record: {
    readonly entity: string;
    readonly id: string;
    readonly isolation?: EntityIsolation;
  }): string {
    const isolation = Object.entries(record.isolation ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, value]) => `${this._escaped(name)}=${this._escaped(value)}`)
      .join(',');
    return `${record.entity}|${isolation}|${record.id}`;
  }

  async check(data: TiedJobData): Promise<RecordSkipReason | undefined> {
    if (data.records.length === 0) {
      return undefined;
    }
    let first: RecordSkipReason | undefined;
    for (const tie of data.records) {
      const reason = await this._checkOne(tie);
      if (reason === undefined) {
        if (data.skipWhen === 'all') {
          return undefined;
        }
        continue;
      }
      log.debug('a record of a delayed job is not as expected', {
        entity: tie.entity,
        id: tie.id,
        reason,
      });
      if (data.skipWhen !== 'all') {
        return reason;
      }
      first ??= reason;
    }
    return data.skipWhen === 'all' ? 'records-gone' : first;
  }

  /** Why one record is not as expected, or `undefined` when it is. */
  private async _checkOne(tie: RecordTie): Promise<RecordSkipReason | undefined> {
    const repo = repositories.findByFqn(tie.entity);
    if (repo === undefined) {
      return this._checkRemote(tie);
    }
    // A tie kept before ties took the values of their call has none: those of its job then.
    const isolation = this._isolationOf(tie.entity, tie.id, tie.isolation) ?? {};
    const state = await repo.stateIn(isolation, tie.id);
    if (state === undefined) {
      return 'record-removed';
    }
    if (state.trashId !== undefined) {
      return 'record-trashed';
    }
    if (tie.revision !== undefined && state.revision !== tie.revision) {
      return 'record-changed';
    }
    if (tie.field !== undefined) {
      const record = await repo.readIn(isolation, tie.id);
      if (record === undefined) {
        // Trashed or removed between the two reads.
        return 'record-removed';
      }
      const value = valueAt(record, tie.field);
      if (!(tie.values ?? []).some((i) => isSame(i, value))) {
        return 'record-moved-on';
      }
    }
    return undefined;
  }

  /**
   * A record of another service, read through its lookup source: its live ref, or nothing when it
   * is gone (removed or in the trash, which a remote does not tell apart).
   */
  private async _checkRemote(tie: RecordTie): Promise<RecordSkipReason | undefined> {
    const source = lookupSources.find(tie.entity);
    if (source === undefined) {
      throw this._noSource(tie.entity);
    }
    const [ref] = await source.refsOf([tie.id]);
    if (ref === undefined) {
      return 'record-removed';
    }
    if (
      tie.field !== undefined &&
      !(tie.values ?? []).some((i) => isSame(i, valueAt(ref, tie.field ?? '')))
    ) {
      return 'record-moved-on';
    }
    return undefined;
  }

  /**
   * The isolation values of a record: those given, the rest from the call.
   * @throws {DeveloperError} `leyyo.delayed.entity.invalid-tie` when an entity this service keeps
   * needs a value that neither has: no record would be found, as if it were removed.
   */
  private _isolationOf(
    entity: string,
    id: string,
    given: EntityIsolation | undefined,
  ): EntityIsolation | undefined {
    const names = repositories.findByFqn(entity)?.definition.isolation ?? [];
    if (names.every((n) => this._hasValue(given, n))) {
      return given;
    }
    const isolation = { ...entityContext.isolationValues(), ...given };
    const missing = names.filter((n) => !this._hasValue(isolation, n));
    if (missing.length > 0) {
      throw this._invalidTie(entity, id, 'A tie to an isolated entity needs its isolation values', {
        hint: `The records of the entity are kept per ${names.join(', ')}; missing here: ${missing.join(', ')}.`,
        fix: "Make the tie in a call of the tenant, or give the values: recordTies.of(Ledger, id, { isolation: { tenant: 'acme' } }).",
      });
    }
    return Object.fromEntries(names.map((n) => [n, isolation[n] ?? '']));
  }

  private _hasValue(isolation: EntityIsolation | undefined, name: string): boolean {
    return (isolation?.[name] ?? '') !== '';
  }

  /** A part of a reference without its separators, so no two records share one. */
  private _escaped(part: string): string {
    return part.replace(/[%|,=]/g, encodeURIComponent);
  }

  /** The FQN of an entity class (`@Entity`), or the FQN given. */
  private _fqnOf(entity: AnyClass | string): string {
    if (typeof entity === 'string') {
      return entity;
    }
    return repositories.find(entity)?.definition.fqn ?? getFqn(entity) ?? entity.name;
  }

  private _invalidTie(
    entity: string,
    id: string,
    message: string,
    help: { readonly hint: string; readonly fix: string },
  ): DeveloperError {
    return new DeveloperError('leyyo.delayed.entity.invalid-tie', message, { entity, id, ...help });
  }

  private _noSource(entity: string): DeveloperError {
    return new DeveloperError(
      'leyyo.delayed.entity.no-source',
      `There is no repository and no remote of ${entity} in this service`,
      {
        entity,
        hint: 'A delayed job is tied to records of the entities this service keeps (their repository) or reads from another service (their remote, lookupSources.remote(...)).',
        fix: "Create the repository of the entity, or register its remote: lookupSources.remote('crm.Customer', inject(CustomerRemote)), before scheduling or running the job.",
      },
    );
  }
}

/** Ties delayed jobs to records: `recordTies.of(Invoice, id)`. */
export const recordTies: RecordTies = new RecordTiesImpl();
