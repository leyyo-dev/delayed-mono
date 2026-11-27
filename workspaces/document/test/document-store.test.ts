import { afterAll, afterEach, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents, type DocumentBase } from '@leyyo/document';
import { DocumentCosmos } from '@leyyo/document-cosmos';
import { DocumentCouchbase } from '@leyyo/document-couchbase';
import { DocumentDynamodb } from '@leyyo/document-dynamodb';
import { dynamodb } from '@leyyo/document-dynamodb/sdk';
import { DocumentFirestore } from '@leyyo/document-firestore';
import { DocumentMongodb } from '@leyyo/document-mongodb';
import { DocumentMemory } from '@leyyo/document/testing';
import { delayedStoreSuite } from '@leyyo/delayed/testing/suite';
import { documentDelayedStore } from '@leyyo/delayed-document';

let count = 0;
const memory = async (name?: string): Promise<DocumentMemory> => {
  count++;
  const store = DocumentMemory.create(name ?? `delayed-${String(count)}`)
    .configure({})
    .attach();
  await store.connect();
  return store;
};

describe('memory', () => {
  afterEach(async () => {
    for (const store of documents.list()) {
      await store.close();
    }
    documents.$testReset();
  });

  // The memory store of @leyyo/document answers every query, so the shared suite always runs.
  delayedStoreSuite('document memory', async () => {
    const store = documentDelayedStore(await memory(), { shouldCreateCollections: true });
    await store.open();
    return store;
  });

  test('[delayed-t44] finds the document store by its name', async () => {
    await memory('billing');
    const store = documentDelayedStore('billing');
    await store.open();
    assert.equal(store.name, 'document:billing');
  });

  test('[delayed-t45] an unknown store name is a developer error', async () => {
    await assert.rejects(
      documentDelayedStore('nope').open(),
      testMatch.error({ code: 'leyyo.delayed.document.not-found' }),
    );
  });
});

/** Removes every job of the collection, so a test starts empty. */
const empty = async (store: DocumentBase, name: string): Promise<void> => {
  const collection = store.collection(name);
  for (const found of await collection.find({ isConsistent: true })) {
    await collection.remove(found.key);
  }
};

// MongoDB runs when DOCUMENT_MONGODB_URL is set (my-mongo of the container catalog); every test
// gets a collection of its own.
const mongo = testTool.envOf('DOCUMENT_MONGODB');
const mongoUrl = mongo['url'];
describe.skipIf(mongoUrl === undefined)('mongodb', () => {
  let store: DocumentMongodb | undefined;
  const suffix = Date.now().toString(36);
  const made: string[] = [];

  beforeAll(async () => {
    store = DocumentMongodb.create('delayed-mongodb')
      .configure({ url: mongoUrl ?? '', database: mongo['database'] ?? 'leyyo_test' })
      .attach();
    await store.connect();
  });

  afterAll(async () => {
    for (const name of made) {
      await store?.native.db(mongo['database'] ?? 'leyyo_test').dropCollection(name);
    }
    await store?.close();
    documents.$testReset();
  });

  delayedStoreSuite('mongodb', async () => {
    count++;
    const collection = `delayed_jobs_${suffix}_${String(count)}`;
    made.push(collection);
    if (store === undefined) {
      throw new TypeError('the MongoDB store did not open');
    }
    const jobs = documentDelayedStore(store, {
      collection,
      shouldCreateCollections: true,
    });
    await jobs.open();
    return jobs;
  });
});

// Couchbase runs when DOCUMENT_COUCHBASE_URL is set (my-couchbase of the container catalog); one
// collection for the file, emptied before each test.
const couchbase = testTool.envOf('DOCUMENT_COUCHBASE');
const couchbaseUrl = couchbase['url'];
describe.skipIf(couchbaseUrl === undefined)('couchbase', () => {
  let store: DocumentCouchbase | undefined;
  const collection = `delayed_jobs_${Date.now().toString(36)}`;

  beforeAll(async () => {
    store = DocumentCouchbase.create('delayed-couchbase')
      .configure({
        url: couchbaseUrl ?? '',
        bucket: couchbase['bucket'] ?? 'leyyo_test',
        scope: '_default',
        username: couchbase['username'] ?? '',
        password: couchbase['password'] ?? '',
      })
      // Generous: the tests share a busy machine.
      .native({
        timeouts: {
          connectTimeout: 120_000,
          bootstrapTimeout: 120_000,
          kvTimeout: 60_000,
          queryTimeout: 120_000,
          managementTimeout: 120_000,
        },
      })
      .attach();
    await store.connect();
    const jobs = documentDelayedStore(store, { collection, shouldCreateCollections: true });
    await jobs.open();
    // A new collection takes a moment before it takes writes and queries.
    for (let attempt = 0; attempt < 60; attempt++) {
      try {
        await store.collection(collection).insert('probe', {});
        await store.collection(collection).remove('probe');
        await store.collection(collection).find({ limit: 1, isConsistent: true });
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }, 300_000);

  afterAll(async () => {
    if (store?.isConnected === true) {
      await store.connected.bucket.collections().dropCollection(collection, '_default');
      await store.close();
    }
    documents.$testReset();
  }, 300_000);

  delayedStoreSuite('couchbase', async () => {
    if (store === undefined) {
      throw new TypeError('the Couchbase store did not open');
    }
    const base = store;
    await empty(base, collection);
    const jobs = documentDelayedStore(base, { collection });
    await jobs.open();
    return jobs;
  });
});

// Firestore runs when FIRESTORE_EMULATOR_HOST is set (my-firestore-emulator); every test gets a
// collection of its own, and the emulator keeps nothing on restart.
const firestoreHost = testTool.envOf('FIRESTORE')['emulatorHost'];
describe.skipIf(firestoreHost === undefined)('firestore', () => {
  let store: DocumentFirestore | undefined;
  const suffix = Date.now().toString(36);

  beforeAll(async () => {
    store = DocumentFirestore.create('delayed-firestore')
      .configure({ projectId: 'leyyo-test', emulatorHost: firestoreHost ?? '' })
      .attach();
    await store.connect();
  }, 120_000);

  afterAll(async () => {
    await store?.close();
    documents.$testReset();
  });

  delayedStoreSuite('firestore', async () => {
    if (store === undefined) {
      throw new TypeError('the Firestore store did not open');
    }
    count++;
    const jobs = documentDelayedStore(store, {
      collection: `delayed_jobs_${suffix}_${String(count)}`,
      shouldCreateCollections: true,
    });
    await jobs.open();
    return jobs;
  });
});

// DynamoDB runs when DOCUMENT_DYNAMODB_ENDPOINT is set (my-dynamodb); one table for the file,
// emptied before each test and deleted at the end.
const dynamoEndpoint = testTool.envOf('DOCUMENT_DYNAMODB')['endpoint'];
describe.skipIf(dynamoEndpoint === undefined)('dynamodb', () => {
  let store: DocumentDynamodb | undefined;
  const collection = `delayed_jobs_${Date.now().toString(36)}`;

  beforeAll(async () => {
    store = DocumentDynamodb.create('delayed-dynamodb')
      .configure({ endpoint: dynamoEndpoint ?? '', region: 'local', tablePrefix: 'leyyo_test_' })
      .native({ credentials: { accessKeyId: 'local', secretAccessKey: 'local' } })
      .attach();
    await store.connect();
    await documentDelayedStore(store, { collection, shouldCreateCollections: true }).open();
  }, 120_000);

  afterAll(async () => {
    if (store?.isConnected === true) {
      await store.connected.raw.send(
        new dynamodb.DeleteTableCommand({ TableName: store.collection(collection).table }),
      );
      await store.close();
    }
    documents.$testReset();
  });

  delayedStoreSuite('dynamodb', async () => {
    if (store === undefined) {
      throw new TypeError('the DynamoDB store did not open');
    }
    await empty(store, collection);
    const jobs = documentDelayedStore(store, { collection });
    await jobs.open();
    return jobs;
  });
});

// Cosmos DB runs when DOCUMENT_COSMOS_ENDPOINT is set (my-cosmos, or an account); one container
// for the file, emptied before each test and deleted at the end.
const cosmos = testTool.envOf('DOCUMENT_COSMOS');
const cosmosEndpoint = cosmos['endpoint'];
describe.skipIf(cosmosEndpoint === undefined)('cosmos', () => {
  let store: DocumentCosmos | undefined;
  const collection = `delayed_jobs_${Date.now().toString(36)}`;

  beforeAll(async () => {
    store = DocumentCosmos.create('delayed-cosmos')
      .configure({
        endpoint: cosmosEndpoint ?? '',
        key: cosmos['key'] ?? '',
        database: cosmos['database'] ?? 'leyyo_test',
        container: collection,
      })
      .attach();
    await store.connect();
    await documentDelayedStore(store, { collection, shouldCreateCollections: true }).open();
  }, 300_000);

  afterAll(async () => {
    if (store?.isConnected === true) {
      await store.collection(collection).native.delete();
      await store.close();
    }
    documents.$testReset();
  }, 300_000);

  delayedStoreSuite('cosmos', async () => {
    if (store === undefined) {
      throw new TypeError('the Cosmos DB store did not open');
    }
    await empty(store, collection);
    const jobs = documentDelayedStore(store, { collection });
    await jobs.open();
    return jobs;
  });
});
