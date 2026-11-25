<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
       ░██          ░██                                    ░██
       ░██          ░██                                    ░██
 ░████████ ░███████ ░██ ░██████ ░██    ░██ ░███████  ░████████
░██    ░██░██    ░██░██      ░██░██    ░██░██    ░██░██    ░██
░██    ░██░█████████░██ ░███████░██    ░██░█████████░██    ░██
░██   ░███░██       ░██░██   ░██░██   ░███░██       ░██   ░███
 ░█████░██ ░███████ ░██ ░█████░██░█████░██ ░███████  ░█████░██
                                       ░██
                                 ░███████

                    ░██
                    ░██
 ░███████  ░████████░██
░██       ░██    ░██░██
 ░███████ ░██    ░██░██
       ░██░██   ░███░██
 ░███████  ░█████░██░██
                 ░██
                 ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 delayed
🟩 sql
🟩 database

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/delayed-sql

The store of `@leyyo/delayed` on a SQL connection of `@leyyo/sql`: delayed jobs wait in the table
`delayed_jobs`, survive restarts and are claimed by one pod at a time.

| Database    | `tech`        | Driver                      | Times                  | Claim                        |
| ----------- | ------------- | --------------------------- | ---------------------- | ---------------------------- |
| PostgreSQL  | `postgres`    | `@leyyo/sql-postgres`       | `TIMESTAMPTZ`          | one statement, `SKIP LOCKED` |
| CockroachDB | `cockroachdb` | `@leyyo/newsql-cockroachdb` | `TIMESTAMPTZ`          | one statement, `SKIP LOCKED` |
| YugabyteDB  | `yugabytedb`  | `@leyyo/newsql-yugabytedb`  | `TIMESTAMPTZ`          | one statement, `SKIP LOCKED` |
| SQLite      | `sqlite`      | `@leyyo/sql-sqlite`         | ISO 8601 text          | one statement                |
| MySQL       | `mysql`       | `@leyyo/sql-mysql`          | epoch ms, `BIGINT`     | in steps                     |
| TiDB        | `tidb`        | `@leyyo/newsql-tidb`        | epoch ms, `BIGINT`     | in steps                     |
| SQL Server  | `mssql`       | `@leyyo/sql-mssql`          | epoch ms, `BIGINT`     | in steps                     |
| Oracle 23ai | `oracle`      | `@leyyo/sql-oracle`         | epoch ms, `NUMBER(19)` | in steps                     |

Spanner is not supported yet; another database stops the start (`leyyo.delayed.sql.unsupported-database`).

## Setup

```ts
import { delayedJobs } from '@leyyo/delayed';
import { sqlDelayedStore } from '@leyyo/delayed-sql';
import { SqlPostgres } from '@leyyo/sql-postgres';

SqlPostgres.configure(SQL_POSTGRES_CONFIG); // the connection `main`
delayedJobs.use(sqlDelayedStore('main')); // a name, a token or the connection itself
```

`sqlDelayedStore(ref, { shouldCreateTables: true })` creates the table and its index when they are
missing; without it a missing table stops the start (`leyyo.delayed.sql.missing-table`), and DevOps
creates it with the SQL below.

## Table

`shouldCreateTables` writes the table of each database (the `ddl` of `src/dialects.ts`). PostgreSQL
(CockroachDB and YugabyteDB the same; SQLite uses `TEXT` for times and JSON):

```sql
CREATE TABLE IF NOT EXISTS delayed_jobs (
  id TEXT PRIMARY KEY,
  job TEXT NOT NULL,
  job_key TEXT,
  data JSONB,
  run_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  attempt INTEGER NOT NULL,
  claimed_by TEXT,
  claimed_until TIMESTAMPTZ,
  parked_at TIMESTAMPTZ,
  last_error JSONB
);
CREATE INDEX IF NOT EXISTS ix_delayed_jobs_run_at ON delayed_jobs (run_at, id) WHERE parked_at IS NULL;
```

## How it works

- A job's id is its primary key: a key used again finds the same row (`ON CONFLICT (id)`).
- The due jobs are claimed in one statement, `UPDATE ... WHERE id IN (SELECT ... ORDER BY run_at
LIMIT n) RETURNING *`; on PostgreSQL the select takes `FOR UPDATE SKIP LOCKED`, so pods that claim
  at the same time take different jobs instead of waiting for each other. SQLite has one writer.
- A cancel, a new time and a replace are one conditional statement each: they change a job only
  while no pod holds its claim (`claimed_until` missing or passed).
- Times are the pods' clocks: keep them in sync (NTP), as a claim ends at the time its pod wrote.

## Errors

Developer errors: `leyyo.delayed.sql.not-found` (no connection of the name),
`leyyo.delayed.sql.wrong-kind`, `leyyo.delayed.sql.unsupported-database` (not PostgreSQL or
SQLite), `leyyo.delayed.sql.missing-table`, `leyyo.delayed.sql.not-open`. The errors of the
database are those of `@leyyo/sql` (`SqlUnavailableError`, ...).

## Testing

The shared suite of `@leyyo/delayed/testing` runs on SQLite in memory always, and on each other
database when its `{PREFIX}_HOST` is set, with the keys of the container catalog: `SQL_POSTGRES_*`
(`my-postgres`), `SQL_MYSQL_*` (`my-mysql`), `SQL_MSSQL_*` (`my-mssql`), `SQL_ORACLE_*`
(`my-oracle`), `NEWSQL_COCKROACHDB_*` (`my-cockroach`), `NEWSQL_YUGABYTEDB_*` (`my-yugabyte`),
`NEWSQL_TIDB_*` (`my-tidb`). All eight passed on 2026-11-25.
