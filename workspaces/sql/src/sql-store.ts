import { container, DeveloperError, Token } from '@leyyo/core';
import type {
  AddOutcome,
  ChangeOutcome,
  ClaimDueOptions,
  DelayedJobError,
  DelayedJobRecord,
  DelayedStore,
  ExistsPolicy,
  FailedTry,
  PageRequest,
  ParkedPage,
} from '@leyyo/delayed';
import { SqlBase, SqlDuplicateError, SqlQueryError, sqls, type SqlResult } from '@leyyo/sql';
import { DIALECTS, type Dialect } from './dialects.ts';

/** Options of `sqlDelayedStore`. */
export interface SqlDelayedStoreOptions {
  /**
   * Creates the table and its index whenever the store opens. Without it the schema step `delayed`
   * of `@leyyo/core` makes them (`leyyo run core.schema`, or at the start where
   * `schemaSteps.isOnStart` says so), and a missing table stops the start.
   */
  readonly shouldCreateTables?: boolean;
}

/** A SQL connection, given by its name in `sqls`, a DI token or the object itself (`prv.6.3`). */
export type SqlRef = string | Token<SqlBase> | SqlBase;

/** Whether the value is a SQL connection; narrows to `SqlBase` with its unknown type parameters. */
const isSql = (value: unknown): value is SqlBase => value instanceof SqlBase;

/** The columns of `delayed_jobs`, in the order `add` writes them. */
const COLUMNS = [
  'id',
  'job',
  'job_key',
  'data',
  'run_at',
  'created_at',
  'attempt',
  'claimed_by',
  'claimed_until',
  'parked_at',
  'last_error',
] as const;

type Row = Record<(typeof COLUMNS)[number], unknown>;

/** Not running at `{n}`: the claim is missing or ended. */
const isIdle = (n: number): string => `(claimed_until IS NULL OR claimed_until <= {${String(n)}})`;

/** `{from}`, `{from + 1}`, ... for a list of `count` values. */
const listOf = (from: number, count: number): string =>
  Array.from({ length: count }, (_, index) => `{${String(from + index)}}`).join(', ');

/**
 * The store of delayed jobs on a SQL connection of `@leyyo/sql` (PostgreSQL, CockroachDB,
 * YugabyteDB, SQLite, MySQL, TiDB, SQL Server, Oracle): the table `delayed_jobs`. Every change of
 * a job is one conditional statement, so pods never take the same job twice.
 */
class SqlDelayedStore implements DelayedStore {
  private readonly _ref: SqlRef;
  private readonly _shouldCreateTables: boolean;
  private _db: SqlBase | undefined;
  private _dialect: Dialect | undefined;

  constructor(ref: SqlRef, options: SqlDelayedStoreOptions) {
    this._ref = ref;
    this._shouldCreateTables = options.shouldCreateTables ?? false;
  }

  get name(): string {
    return `sql:${this._db?.name ?? (typeof this._ref === 'string' ? this._ref : '?')}`;
  }

  /**
   * Resolves the connection and checks its database and the table.
   * @throws {DeveloperError} `leyyo.delayed.sql.not-found`, `leyyo.delayed.sql.wrong-kind`,
   * `leyyo.delayed.sql.unsupported-database`, `leyyo.delayed.sql.missing-table`.
   */
  async open(): Promise<void> {
    const { db, d } = this._connect();
    if (this._shouldCreateTables) {
      for (const statement of d.ddl) {
        await db.execute(statement);
      }
    } else {
      await this._checkTable(db);
    }
  }

  planSchema(): Promise<readonly string[]> {
    return Promise.resolve(this._connect().d.ddl);
  }

  async applySchema(): Promise<void> {
    const { db, d } = this._connect();
    for (const statement of d.ddl) {
      await db.execute(statement);
    }
  }

  /**
   * The connection of the reference and the dialect of its database, resolved once.
   * @throws {DeveloperError} `leyyo.delayed.sql.unsupported-database` and those of `_resolve`.
   */
  private _connect(): { readonly db: SqlBase; readonly d: Dialect } {
    if (this._db !== undefined && this._dialect !== undefined) {
      return { db: this._db, d: this._dialect };
    }
    const db = this._resolve();
    const dialect = DIALECTS[db.tech];
    if (dialect === undefined) {
      const supported = Object.keys(DIALECTS).join(', ');
      throw new DeveloperError(
        'leyyo.delayed.sql.unsupported-database',
        `The SQL store of delayed jobs supports ${supported}, not ${db.tech}`,
        {
          database: db.name,
          tech: db.tech,
          hint: `The store writes SQL of its own per database; it has it for ${supported} only.`,
          fix: 'Give a connection of a supported database, or use @leyyo/delayed-document.',
        },
      );
    }
    this._db = db;
    this._dialect = dialect;
    return { db, d: dialect };
  }

  async add(record: DelayedJobRecord, policy: ExistsPolicy, now: Date): Promise<AddOutcome> {
    const d = this._ready().d;
    const insert = `INTO delayed_jobs (${COLUMNS.join(', ')}) VALUES (${listOf(1, COLUMNS.length)})`;
    if (d.insertIgnore === undefined) {
      try {
        await this._run(`INSERT ${insert}`, this._values(record, d));
        await this._writeRefs(record);
        return 'added';
      } catch (e) {
        if (!(e instanceof SqlDuplicateError)) {
          throw e;
        }
      }
    } else {
      const { affected } = await this._run(
        `${d.insertIgnore} ${insert.slice('INTO '.length)}`,
        this._values(record, d),
      );
      if (affected > 0) {
        await this._writeRefs(record);
        return 'added';
      }
    }
    if (policy === 'keep') {
      return 'kept';
    }
    const { affected } = await this._run(
      'UPDATE delayed_jobs SET run_at = {1}, data = {2}, attempt = 0, claimed_by = NULL, ' +
        `claimed_until = NULL, parked_at = NULL, last_error = NULL WHERE id = {3} AND ${isIdle(4)}`,
      [d.toTime(record.runAt), JSON.stringify(record.data), record.id, d.toTime(now)],
    );
    if (affected === 0) {
      return 'kept';
    }
    await this._deleteRefs(record.id);
    await this._writeRefs(record);
    return 'replaced';
  }

  async find(id: string): Promise<DelayedJobRecord | undefined> {
    const { rows } = await this._run(
      `SELECT ${COLUMNS.join(', ')} FROM delayed_jobs WHERE id = {1}`,
      [id],
    );
    const [row] = rows;
    if (row === undefined) {
      return undefined;
    }
    const record = this._record(row);
    const refs = await this._run(
      'SELECT ref FROM delayed_job_refs WHERE job_id = {1} ORDER BY ref',
      [id],
    );
    const found = refs.rows.map((i) => (i as unknown as { readonly ref: string }).ref);
    return found.length === 0 ? record : { ...record, refs: found };
  }

  async cancel(id: string, now: Date): Promise<ChangeOutcome> {
    const d = this._ready().d;
    const { affected } = await this._run(
      `DELETE FROM delayed_jobs WHERE id = {1} AND ${isIdle(2)}`,
      [id, d.toTime(now)],
    );
    if (affected === 0) {
      return this._whyNot(id);
    }
    await this._deleteRefs(id);
    return 'done';
  }

  async reschedule(id: string, runAt: Date, now: Date): Promise<ChangeOutcome> {
    const d = this._ready().d;
    const { affected } = await this._run(
      'UPDATE delayed_jobs SET run_at = {1}, attempt = 0, claimed_by = NULL, claimed_until = NULL, ' +
        `parked_at = NULL, last_error = NULL WHERE id = {2} AND ${isIdle(3)}`,
      [d.toTime(runAt), id, d.toTime(now)],
    );
    return affected > 0 ? 'done' : this._whyNot(id);
  }

  async claimDue(options: ClaimDueOptions): Promise<readonly DelayedJobRecord[]> {
    const d = this._ready().d;
    const now = d.toTime(options.now);
    const until = d.toTime(options.until);
    const limit = Math.max(0, options.limit);
    let rows: Row[];
    if (d.claimDue === undefined) {
      rows = await this._claimInSteps(now, until, limit, options.owner);
    } else {
      rows = (await this._run(d.claimDue, [now, limit, options.owner, until])).rows;
    }
    // The rows keep no order: the oldest first, as the claim chose them.
    return rows
      .map((i) => this._record(i))
      .sort((a, b) => Date.parse(a.runAt) - Date.parse(b.runAt) || a.id.localeCompare(b.id));
  }

  async extend(id: string, owner: string, until: Date, now: Date): Promise<boolean> {
    const d = this._ready().d;
    const { affected } = await this._run(
      'UPDATE delayed_jobs SET claimed_until = {1} ' +
        'WHERE id = {2} AND claimed_by = {3} AND claimed_until > {4}',
      [d.toTime(until), id, owner, d.toTime(now)],
    );
    return affected > 0;
  }

  async retry(id: string, owner: string, runAt: Date, failed: FailedTry): Promise<void> {
    await this._release(id, owner, { column: 'run_at', at: runAt }, failed);
  }

  async park(id: string, owner: string, parkedAt: Date, failed: FailedTry): Promise<void> {
    await this._release(id, owner, { column: 'parked_at', at: parkedAt }, failed);
  }

  async remove(id: string, owner: string): Promise<void> {
    const { affected } = await this._run(
      'DELETE FROM delayed_jobs WHERE id = {1} AND claimed_by = {2}',
      [id, owner],
    );
    if (affected > 0) {
      await this._deleteRefs(id);
    }
  }

  async findByRef(ref: string): Promise<readonly string[]> {
    const { rows } = await this._run('SELECT job_id FROM delayed_job_refs WHERE ref = {1}', [ref]);
    return rows.map((i) => (i as unknown as { readonly job_id: string }).job_id);
  }

  /**
   * Writes the references of a job. Not in the job's transaction: a reference left behind finds
   * a job that is gone (its cancel finds nothing), and a missing one leaves the job to be skipped
   * at its time, which `@leyyo/delayed-entity` does anyway.
   */
  private async _writeRefs(record: DelayedJobRecord): Promise<void> {
    for (const ref of record.refs ?? []) {
      await this._run('INSERT INTO delayed_job_refs (ref, job_id) VALUES ({1}, {2})', [
        ref,
        record.id,
      ]);
    }
  }

  private async _deleteRefs(id: string): Promise<void> {
    await this._run('DELETE FROM delayed_job_refs WHERE job_id = {1}', [id]);
  }

  async listParked(page: PageRequest): Promise<ParkedPage> {
    const d = this._ready().d;
    const { rows } = await this._run(
      `SELECT ${COLUMNS.join(', ')} FROM delayed_jobs WHERE parked_at IS NOT NULL ` +
        `ORDER BY parked_at DESC, id ${d.page}`,
      [page.limit, page.offset],
    );
    const counted = await this._run(
      'SELECT COUNT(*) AS total FROM delayed_jobs WHERE parked_at IS NOT NULL',
      [],
    );
    const [first] = counted.rows as unknown as { readonly total: unknown }[];
    return { items: rows.map((i) => this._record(i)), total: Number(first?.total ?? 0) };
  }

  /**
   * The claim of a database without one statement that marks and returns rows: the due ids, a
   * conditional mark of them (a job another pod took in between is not due any more), and the rows
   * this round marked. Pods that claim at the same time may pick the same ids; each row goes to one.
   */
  private async _claimInSteps(
    now: unknown,
    until: unknown,
    limit: number,
    owner: string,
  ): Promise<Row[]> {
    const d = this._ready().d;
    const due = await this._run(d.dueIds, [now, limit]);
    const ids = due.rows.map((i) => i.id);
    if (ids.length === 0) {
      return [];
    }
    await this._run(
      'UPDATE delayed_jobs SET claimed_by = {2}, claimed_until = {3}, attempt = attempt + 1 ' +
        `WHERE parked_at IS NULL AND run_at <= {1} AND ${isIdle(1)} AND id IN (${listOf(4, ids.length)})`,
      [now, owner, until, ...ids],
    );
    const { rows } = await this._run(
      `SELECT ${COLUMNS.join(', ')} FROM delayed_jobs ` +
        `WHERE claimed_by = {1} AND claimed_until = {2} AND id IN (${listOf(3, ids.length)})`,
      [owner, until, ...ids],
    );
    return rows;
  }

  /** Frees the claim of a failed try and writes its time column, its tries and its error. */
  private async _release(
    id: string,
    owner: string,
    change: { readonly column: 'run_at' | 'parked_at'; readonly at: Date },
    failed: FailedTry,
  ): Promise<void> {
    const d = this._ready().d;
    await this._run(
      `UPDATE delayed_jobs SET ${change.column} = {1}, attempt = {2}, last_error = {3}, ` +
        'claimed_by = NULL, claimed_until = NULL WHERE id = {4} AND claimed_by = {5}',
      [d.toTime(change.at), failed.attempt, JSON.stringify(failed.lastError), id, owner],
    );
  }

  /** Why a conditional change found nothing: the job runs, or it is not there. */
  private async _whyNot(id: string): Promise<ChangeOutcome> {
    return (await this.find(id)) === undefined ? 'missing' : 'running';
  }

  /**
   * Runs a statement written with `{n}` markers, in the database's placeholders; the rows come
   * with lower-case keys (Oracle gives them in upper case).
   */
  private async _run(sql: string, values: readonly unknown[]): Promise<SqlResult<Row>> {
    const { db, d } = this._ready();
    const rendered = d.render(sql, values);
    const result = await db.execute(rendered.sql, rendered.params);
    return {
      affected: result.affected,
      rows: result.rows.map(
        (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.toLowerCase(), v])) as Row,
      ),
    };
  }

  private _ready(): { readonly db: SqlBase; readonly d: Dialect } {
    if (this._db === undefined || this._dialect === undefined) {
      throw new DeveloperError(
        'leyyo.delayed.sql.not-open',
        'The SQL store is used before open()',
        {
          store: this.name,
          hint: 'delayedJobs opens its store before the first use; a store used directly must be opened first.',
          fix: 'await store.open() before using it, or give it to delayedJobs.use(store).',
        },
      );
    }
    return { db: this._db, d: this._dialect };
  }

  /** The connection of the reference (`prv.6.3`). */
  private _resolve(): SqlBase {
    const ref = this._ref;
    if (typeof ref === 'string') {
      const found = sqls.find(ref);
      if (found === undefined) {
        throw new DeveloperError(
          'leyyo.delayed.sql.not-found',
          `No SQL connection is named "${ref}"; attach it before the application starts`,
          {
            name: ref,
            hint: 'A name is looked up in the pool of SQL connections (sqls) when the store opens.',
            fix: `Create the connection with the name "${ref}" (e.g. SqlPostgres.named('${ref}').configure(...)), or pass the connection itself.`,
          },
        );
      }
      return found;
    }
    const value: unknown = ref instanceof Token ? container.get(ref) : ref;
    if (!isSql(value)) {
      throw new DeveloperError('leyyo.delayed.sql.wrong-kind', 'The store takes a SQL connection', {
        given: typeof value,
        hint: 'sqlDelayedStore takes a connection of @leyyo/sql: its name in sqls, its token or the object.',
        fix: "sqlDelayedStore('main'), or the connection .attach() returned.",
      });
    }
    return value;
  }

  /** Checks that the table has every column the store uses. */
  private async _checkTable(db: SqlBase): Promise<void> {
    try {
      await this._run(`SELECT ${COLUMNS.join(', ')} FROM delayed_jobs WHERE 1 = 0`, []);
      await this._run('SELECT ref, job_id FROM delayed_job_refs WHERE 1 = 0', []);
    } catch (e) {
      if (e instanceof SqlQueryError) {
        const error = new DeveloperError(
          'leyyo.delayed.sql.missing-table',
          'The tables delayed_jobs and delayed_job_refs are missing or lack columns; make them with the schema step delayed (README) or set shouldCreateTables',
          {
            database: db.name,
            hint: 'The store reads and writes delayed_jobs with the columns of its README; it does not create the table unless asked.',
            fix: "Create the table with the SQL of the README of @leyyo/delayed-sql, or let the store create it: sqlDelayedStore('main', { shouldCreateTables: true }).",
          },
        );
        error.$causes.push(e);
        throw error;
      }
      throw e;
    }
  }

  private _values(record: DelayedJobRecord, d: Dialect): unknown[] {
    return [
      record.id,
      record.job,
      record.key ?? null,
      JSON.stringify(record.data),
      d.toTime(record.runAt),
      d.toTime(record.createdAt),
      record.attempt,
      record.claimedBy ?? null,
      d.toTime(record.claimedUntil),
      d.toTime(record.parkedAt),
      record.lastError === undefined ? null : JSON.stringify(record.lastError),
    ];
  }

  private _record(row: Row): DelayedJobRecord {
    const d = this._ready().d;
    const optional = <T>(key: string, value: T | null | undefined): Partial<Record<string, T>> =>
      value === undefined || value === null ? {} : { [key]: value };
    return {
      id: row.id as string,
      job: row.job as string,
      ...optional('key', row.job_key as string | null),
      data: d.fromJson(row.data),
      runAt: d.fromTime(row.run_at) ?? '',
      createdAt: d.fromTime(row.created_at) ?? '',
      attempt: Number(row.attempt),
      ...optional('claimedBy', row.claimed_by as string | null),
      ...optional('claimedUntil', d.fromTime(row.claimed_until)),
      ...optional('parkedAt', d.fromTime(row.parked_at)),
      ...optional('lastError', d.fromJson(row.last_error) as DelayedJobError | null),
    };
  }
}

/**
 * The store of delayed jobs on a SQL connection, given by name, token or object (`prv.6.3`):
 * `delayedJobs.use(sqlDelayedStore('main', { shouldCreateTables: true }))`.
 */
export function sqlDelayedStore(ref: SqlRef, options: SqlDelayedStoreOptions = {}): DelayedStore {
  return new SqlDelayedStore(ref, options);
}
