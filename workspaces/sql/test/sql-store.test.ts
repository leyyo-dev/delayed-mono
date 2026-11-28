import { afterAll, afterEach, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { sqls, type SqlBase, type SqlServerOptions } from '@leyyo/sql';
import { NewsqlCockroachdb } from '@leyyo/newsql-cockroachdb';
import { NewsqlSpanner } from '@leyyo/newsql-spanner';
import { spanner } from '@leyyo/newsql-spanner/sdk';
import { NewsqlTidb } from '@leyyo/newsql-tidb';
import { NewsqlYugabytedb } from '@leyyo/newsql-yugabytedb';
import { SqlMssql } from '@leyyo/sql-mssql';
import { SqlMysql } from '@leyyo/sql-mysql';
import { SqlOracle } from '@leyyo/sql-oracle';
import { SqlPostgres } from '@leyyo/sql-postgres';
import { SqlSqlite } from '@leyyo/sql-sqlite';
import { delayedStoreSuite } from '@leyyo/delayed/testing/suite';
import { sqlDelayedStore } from '@leyyo/delayed-sql';
import { testMatch, testTool } from '@leyyo/core/testing';

afterEach(async () => {
  // The Spanner connection is the file's own (its block below closes it).
  for (const db of sqls.list().filter((i) => i.name !== 'delayed-spanner')) {
    await db.close();
  }
  sqls.$testReset();
});

let count = 0;
const sqlite = async (): Promise<SqlSqlite> => {
  count++;
  const db = SqlSqlite.create(`delayed-${String(count)}`)
    .configure({ file: ':memory:' })
    .attach();
  await db.connect();
  return db;
};

// SQLite runs in memory, so the shared suite always runs.
delayedStoreSuite('sqlite', async () => {
  const store = sqlDelayedStore(await sqlite(), { shouldCreateTables: true });
  await store.open();
  return store;
});

/** A database of the leyyo catalog: its driver, its env prefix and its default port. */
interface ServerCase {
  readonly name: string;
  readonly prefix: string;
  readonly port: number;
  readonly database: string;
  readonly attach: (name: string, options: SqlServerOptions) => SqlBase;
}

// Each database runs when its `{PREFIX}_HOST` is set, with the other keys of its driver (dsr.7.1);
// the table is dropped before each test.
const SERVERS: readonly ServerCase[] = [
  {
    name: 'postgres',
    prefix: 'SQL_POSTGRES',
    port: 35432,
    database: 'leyyo_test',
    attach: (n, o) => SqlPostgres.create(n).configure(o).attach(),
  },
  {
    name: 'mysql',
    prefix: 'SQL_MYSQL',
    port: 33306,
    database: 'leyyo_test',
    attach: (n, o) => SqlMysql.create(n).configure(o).attach(),
  },
  {
    name: 'mssql',
    prefix: 'SQL_MSSQL',
    port: 31433,
    database: 'master', // The container's certificate is self-signed.
    attach: (n, o) =>
      SqlMssql.create(n)
        .configure(o)
        .native({ options: { trustServerCertificate: true } })
        .attach(),
  },
  {
    name: 'oracle',
    prefix: 'SQL_ORACLE',
    port: 31521,
    database: 'FREEPDB1',
    attach: (n, o) => SqlOracle.create(n).configure(o).attach(),
  },
  {
    name: 'cockroachdb',
    prefix: 'NEWSQL_COCKROACHDB',
    port: 56257,
    database: 'defaultdb',
    attach: (n, o) => NewsqlCockroachdb.create(n).configure(o).attach(),
  },
  {
    name: 'yugabytedb',
    prefix: 'NEWSQL_YUGABYTEDB',
    port: 35433,
    database: 'yugabyte',
    attach: (n, o) => NewsqlYugabytedb.create(n).configure(o).attach(),
  },
  {
    name: 'tidb',
    prefix: 'NEWSQL_TIDB',
    port: 34000,
    database: 'test',
    attach: (n, o) => NewsqlTidb.create(n).configure(o).attach(),
  },
];

for (const server of SERVERS) {
  const env = testTool.envOf(server.prefix);
  const host = env['host'];
  if (host === undefined) {
    continue;
  }
  delayedStoreSuite(server.name, async () => {
    count++;
    const db = server.attach(`delayed-${server.name}-${String(count)}`, {
      host,
      port: Number(env['port'] ?? server.port),
      database: env['database'] ?? server.database,
      user: env['user'] ?? '',
      ...(env['password'] === undefined ? {} : { password: env['password'] }),
    });
    await db.connect();
    for (const table of ['delayed_jobs', 'delayed_job_refs']) {
      try {
        await db.execute(`DROP TABLE ${table}`);
      } catch {
        // Not there yet.
      }
    }
    const store = sqlDelayedStore(db, { shouldCreateTables: true });
    await store.open();
    return store;
  });
}

// Spanner runs on its emulator when SPANNER_EMULATOR_HOST is set (ly-spanner-emulator; read by
// the library itself): one table for the file, emptied before each test. The emulator keeps
// nothing on restart.
const spannerHost = testTool.envOf('SPANNER_EMULATOR')['host'];
describe.skipIf(spannerHost === undefined)('spanner', () => {
  const project = 'leyyo';
  const instanceId = 'delayed';
  let db: NewsqlSpanner | undefined;

  beforeAll(async () => {
    // Off Google Cloud the auth library looks for its metadata server on every call.
    vi.stubEnv('METADATA_SERVER_DETECTION', 'none');
    const client = new spanner.Spanner({ projectId: project });
    try {
      const instance = client.instance(instanceId);
      const [hasInstance] = await instance.exists();
      if (!hasInstance) {
        const [, operation] = await client.createInstance(instanceId, {
          config: 'emulator-config',
          nodes: 1,
          displayName: instanceId,
        });
        await operation.promise();
      }
      const [hasDatabase] = await instance.database(instanceId).exists();
      if (!hasDatabase) {
        const [, operation] = await instance.createDatabase(instanceId);
        await operation.promise();
      }
    } finally {
      await client.close();
    }
    db = NewsqlSpanner.create('delayed-spanner')
      .configure({ projectId: project, instance: instanceId, database: instanceId })
      .attach();
    await db.connect();
    await sqlDelayedStore(db, { shouldCreateTables: true }).open();
  }, 300_000);

  afterAll(async () => {
    await db?.close();
    sqls.$testReset();
  });

  delayedStoreSuite('spanner', async () => {
    if (db === undefined) {
      throw new TypeError('the Spanner connection did not open');
    }
    await db.execute('DELETE FROM delayed_jobs WHERE true', {});
    await db.execute('DELETE FROM delayed_job_refs WHERE true', {});
    const store = sqlDelayedStore(db);
    await store.open();
    return store;
  });
});

describe('opening', () => {
  test('[delayed-t38] finds the connection by its name', async () => {
    await sqlite();
    const store = sqlDelayedStore(`delayed-${String(count)}`, { shouldCreateTables: true });
    await store.open();
    assert.equal(store.name, `sql:delayed-${String(count)}`);
  });

  test('[delayed-t39] a missing table stops the start unless it may be created', async () => {
    const store = sqlDelayedStore(await sqlite());
    await assert.rejects(
      store.open(),
      testMatch.error({ code: 'leyyo.delayed.sql.missing-table' }),
    );
  });

  test('[delayed-t40] an unknown connection name is a developer error', async () => {
    await assert.rejects(
      sqlDelayedStore('nope').open(),
      testMatch.error({ code: 'leyyo.delayed.sql.not-found' }),
    );
  });

  test('[delayed-t66] the schema step makes the table, so a store without shouldCreateTables opens', async () => {
    const db = await sqlite();
    const store = sqlDelayedStore(db);
    assert.ok(
      (await store.planSchema?.())?.[0]?.startsWith('CREATE TABLE IF NOT EXISTS delayed_jobs'),
    );
    await assert.rejects(
      store.open(),
      testMatch.error({ code: 'leyyo.delayed.sql.missing-table' }),
    );
    await store.applySchema?.();
    await store.applySchema?.();
    await store.open();
  });
});
