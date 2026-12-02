import type { SqlParams } from '@leyyo/sql';

/**
 * What differs between the databases. Statements are written once with `{n}` for the n-th value
 * (from 1, any number of times); `render` turns them into the database's own placeholders.
 */
export interface Dialect {
  /** The statement with the database's placeholders, and its parameters. */
  readonly render: (sql: string, values: readonly unknown[]) => { sql: string; params: SqlParams };
  /** A value to write into a time column. */
  readonly toTime: (value: Date | string | undefined) => unknown;
  /** The ISO 8601 text of a time column's value. */
  readonly fromTime: (value: unknown) => string | undefined;
  /** The value of a JSON column as JSON gives it back. */
  readonly fromJson: (value: unknown) => unknown;
  /** The ids of at most `{2}` jobs due at `{1}`, the oldest first. */
  readonly dueIds: string;
  /**
   * An insert that skips a taken id and says so by touching no row (`INSERT OR IGNORE INTO`);
   * without it the store catches the database's duplicate key. Spanner answers a failing statement
   * slowly and the client tries it again, so it never takes the error path.
   */
  readonly insertIgnore?: string;
  /** The end of an ordered select that gives `{1}` rows after skipping `{2}`. */
  readonly page: string;
  /**
   * The claim in one statement that marks and returns the due jobs and raises their tries (`{1}`
   * now, `{2}` the limit, `{3}` the owner, `{4}` until); without it the store claims in three steps (section "How it
   * works" of the README).
   */
  readonly claimDue?: string;
  /**
   * The statements that create the tables and the index when they are missing: `delayed_jobs`, and
   * `delayed_job_refs`, the jobs of each record reference (`findByRef`).
   */
  readonly ddl: readonly string[];
}

const MARKER = /\{(\d+)\}/g;

/** The values of the markers in the order they stand, for `?` placeholders. */
const inOrder = (sql: string, values: readonly unknown[]): unknown[] =>
  [...sql.matchAll(MARKER)].map((m) => values[Number(m[1]) - 1]);

/**
 *
 */
const isoOf = (value: unknown): string | undefined =>
  value === null || value === undefined
    ? undefined
    : new Date(value as string | Date).toISOString();

/** Times as epoch milliseconds: the same moment whatever the zone of the server or the session. */
const epochOf = (value: Date | string | undefined): number | null =>
  value === undefined ? null : new Date(value).getTime();
/**
 *
 */
const fromEpoch = (value: unknown): string | undefined =>
  value === null || value === undefined ? undefined : new Date(Number(value)).toISOString();

/** A JSON column that comes back parsed (JSONB, MySQL's and Oracle's JSON); a scalar too. */
const asIs = (value: unknown): unknown => value ?? null;
/** A JSON column kept as text. */
const parsed = (value: unknown): unknown =>
  value === null || value === undefined ? null : (JSON.parse(value as string) as unknown);

/** Due and not running at `{1}`, not parked. */
const DUE =
  'parked_at IS NULL AND run_at <= {1} AND (claimed_until IS NULL OR claimed_until <= {1})';

/** PostgreSQL and the databases that speak it (CockroachDB, YugabyteDB). */
const postgres: Dialect = {
  page: 'LIMIT {1} OFFSET {2}',
  /**
   *
   */
  render: (sql, values) => ({ sql: sql.replace(MARKER, '$$$1'), params: [...values] }),
  /**
   *
   */
  toTime: (value) => (value === undefined ? null : new Date(value)),
  fromTime: isoOf,
  fromJson: asIs,
  dueIds: `SELECT id FROM delayed_jobs WHERE ${DUE} ORDER BY run_at, id LIMIT {2}`,
  // SKIP LOCKED: pods that claim at the same time take different jobs instead of waiting.
  claimDue:
    'UPDATE delayed_jobs SET claimed_by = {3}, claimed_until = {4}, attempt = attempt + 1 WHERE id IN (' +
    `SELECT id FROM delayed_jobs WHERE ${DUE} ORDER BY run_at, id LIMIT {2} FOR UPDATE SKIP LOCKED) RETURNING *`,
  ddl: [
    'CREATE TABLE IF NOT EXISTS delayed_jobs (id TEXT PRIMARY KEY, job TEXT NOT NULL, job_key TEXT, ' +
      'data JSONB, run_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL, attempt INTEGER NOT NULL, ' +
      'claimed_by TEXT, claimed_until TIMESTAMPTZ, parked_at TIMESTAMPTZ, last_error JSONB)',
    'CREATE INDEX IF NOT EXISTS ix_delayed_jobs_run_at ON delayed_jobs (run_at, id) WHERE parked_at IS NULL',
    'CREATE TABLE IF NOT EXISTS delayed_job_refs (ref TEXT NOT NULL, job_id TEXT NOT NULL, PRIMARY KEY (ref, job_id))',
  ],
};

const sqlite: Dialect = {
  page: 'LIMIT {1} OFFSET {2}',
  // Numbered (`?N`): statements refer to some values twice.
  /**
   *
   */
  render: (sql, values) => ({ sql: sql.replace(MARKER, '?$1'), params: [...values] }),
  // ISO 8601 text, the form of toISOString, so times compare as text.
  /**
   *
   */
  toTime: (value) => (value === undefined ? null : new Date(value).toISOString()),
  fromTime: isoOf,
  fromJson: parsed,
  dueIds: `SELECT id FROM delayed_jobs WHERE ${DUE} ORDER BY run_at, id LIMIT {2}`,
  // SQLite has one writer at a time, so the statement is atomic as it is.
  claimDue:
    'UPDATE delayed_jobs SET claimed_by = {3}, claimed_until = {4}, attempt = attempt + 1 WHERE id IN (' +
    `SELECT id FROM delayed_jobs WHERE ${DUE} ORDER BY run_at, id LIMIT {2}) RETURNING *`,
  ddl: [
    'CREATE TABLE IF NOT EXISTS delayed_jobs (id TEXT PRIMARY KEY, job TEXT NOT NULL, job_key TEXT, ' +
      'data TEXT, run_at TEXT NOT NULL, created_at TEXT NOT NULL, attempt INTEGER NOT NULL, ' +
      'claimed_by TEXT, claimed_until TEXT, parked_at TEXT, last_error TEXT)',
    'CREATE INDEX IF NOT EXISTS ix_delayed_jobs_run_at ON delayed_jobs (run_at, id) WHERE parked_at IS NULL',
    'CREATE TABLE IF NOT EXISTS delayed_job_refs (ref TEXT NOT NULL, job_id TEXT NOT NULL, PRIMARY KEY (ref, job_id))',
  ],
};

/** MySQL and TiDB: `?` placeholders, a value per place. */
const mysql: Dialect = {
  page: 'LIMIT {1} OFFSET {2}',
  /**
   *
   */
  render: (sql, values) => ({ sql: sql.replace(MARKER, '?'), params: inOrder(sql, values) }),
  toTime: epochOf,
  fromTime: fromEpoch,
  fromJson: asIs,
  dueIds: `SELECT id FROM delayed_jobs WHERE ${DUE} ORDER BY run_at, id LIMIT {2}`,
  ddl: [
    'CREATE TABLE IF NOT EXISTS delayed_jobs (id VARCHAR(191) NOT NULL PRIMARY KEY, ' +
      'job VARCHAR(512) NOT NULL, job_key TEXT, data JSON, run_at BIGINT NOT NULL, ' +
      'created_at BIGINT NOT NULL, attempt INT NOT NULL, claimed_by VARCHAR(255), ' +
      'claimed_until BIGINT, parked_at BIGINT, last_error JSON, ' +
      'INDEX ix_delayed_jobs_run_at (parked_at, run_at, id))',
    'CREATE TABLE IF NOT EXISTS delayed_job_refs (ref VARCHAR(512) NOT NULL, job_id VARCHAR(64) NOT NULL, PRIMARY KEY (ref, job_id))',
  ],
};

/** SQL Server: an array binds `@p0`, `@p1`, ... */
const mssql: Dialect = {
  page: 'OFFSET {2} ROWS FETCH NEXT {1} ROWS ONLY',
  /**
   *
   */
  render: (sql, values) => ({
    sql: sql.replace(MARKER, (_, n: string) => `@p${String(Number(n) - 1)}`),
    params: [...values],
  }),
  toTime: epochOf,
  fromTime: fromEpoch,
  fromJson: parsed,
  dueIds: `SELECT TOP ({2}) id FROM delayed_jobs WHERE ${DUE} ORDER BY run_at, id`,
  ddl: [
    "IF OBJECT_ID(N'delayed_jobs', N'U') IS NULL CREATE TABLE delayed_jobs (" +
      'id NVARCHAR(450) NOT NULL PRIMARY KEY, job NVARCHAR(450) NOT NULL, job_key NVARCHAR(MAX), ' +
      'data NVARCHAR(MAX), run_at BIGINT NOT NULL, created_at BIGINT NOT NULL, attempt INT NOT NULL, ' +
      'claimed_by NVARCHAR(450), claimed_until BIGINT, parked_at BIGINT, last_error NVARCHAR(MAX))',
    "IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ix_delayed_jobs_run_at') " +
      'CREATE INDEX ix_delayed_jobs_run_at ON delayed_jobs (run_at, id) WHERE parked_at IS NULL',
    "IF OBJECT_ID(N'delayed_job_refs', N'U') IS NULL CREATE TABLE delayed_job_refs (ref NVARCHAR(380) NOT NULL, job_id NVARCHAR(64) NOT NULL, PRIMARY KEY (ref, job_id))",
  ],
};

/** Oracle Database 23ai: named binds `:p1`, ... */
const oracle: Dialect = {
  page: 'OFFSET {2} ROWS FETCH NEXT {1} ROWS ONLY',
  /**
   *
   */
  render: (sql, values) => ({
    sql: sql.replace(MARKER, ':p$1'),
    params: Object.fromEntries(values.map((v, index) => [`p${String(index + 1)}`, v])),
  }),
  toTime: epochOf,
  fromTime: fromEpoch,
  fromJson: asIs,
  dueIds: `SELECT id FROM delayed_jobs WHERE ${DUE} ORDER BY run_at, id FETCH FIRST {2} ROWS ONLY`,
  ddl: [
    'CREATE TABLE IF NOT EXISTS delayed_jobs (id VARCHAR2(450) PRIMARY KEY, job VARCHAR2(450) NOT NULL, ' +
      'job_key VARCHAR2(4000), data JSON, run_at NUMBER(19) NOT NULL, created_at NUMBER(19) NOT NULL, ' +
      'attempt NUMBER(10) NOT NULL, claimed_by VARCHAR2(450), claimed_until NUMBER(19), ' +
      'parked_at NUMBER(19), last_error JSON)',
    'CREATE INDEX IF NOT EXISTS ix_delayed_jobs_run_at ON delayed_jobs (run_at, id)',
    'CREATE TABLE IF NOT EXISTS delayed_job_refs (ref VARCHAR2(512) NOT NULL, job_id VARCHAR2(64) NOT NULL, PRIMARY KEY (ref, job_id))',
  ],
};

/**
 * Spanner (GoogleSQL): named parameters `@p1`, ... given as an object. Times are `TIMESTAMP` (a
 * NULL is sent typed as `STRING`, which only `STRING`, `DATE` and `TIMESTAMP` columns take), JSON is
 * text. No `SKIP LOCKED`, so it claims in steps; no partial index.
 */
const spanner: Dialect = {
  insertIgnore: 'INSERT OR IGNORE INTO',
  page: 'LIMIT {1} OFFSET {2}',
  /** Named parameters given as an object. */
  render: (sql, values) => ({
    sql: sql.replace(MARKER, '@p$1'),
    params: Object.fromEntries(values.map((v, index) => [`p${String(index + 1)}`, v])),
  }),
  /** A `Date` for a `TIMESTAMP` column. */
  toTime: (value) => (value === undefined ? null : new Date(value)),
  fromTime: isoOf,
  fromJson: parsed,
  dueIds: `SELECT id FROM delayed_jobs WHERE ${DUE} ORDER BY run_at, id LIMIT {2}`,
  ddl: [
    'CREATE TABLE IF NOT EXISTS delayed_jobs (id STRING(MAX) NOT NULL, job STRING(MAX) NOT NULL, ' +
      'job_key STRING(MAX), data STRING(MAX), run_at TIMESTAMP NOT NULL, created_at TIMESTAMP NOT NULL, ' +
      'attempt INT64 NOT NULL, claimed_by STRING(MAX), claimed_until TIMESTAMP, parked_at TIMESTAMP, ' +
      'last_error STRING(MAX)) PRIMARY KEY (id)',
    'CREATE INDEX IF NOT EXISTS ix_delayed_jobs_run_at ON delayed_jobs (run_at, id)',
    'CREATE TABLE IF NOT EXISTS delayed_job_refs (ref STRING(MAX) NOT NULL, job_id STRING(MAX) NOT NULL) PRIMARY KEY (ref, job_id)',
  ],
};

/** The dialects by the `tech` of a connection. */
export const DIALECTS: Readonly<Record<string, Dialect>> = {
  postgres,
  cockroachdb: postgres,
  yugabytedb: postgres,
  sqlite,
  mysql,
  tidb: mysql,
  mssql,
  oracle,
  spanner,
};
