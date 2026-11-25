🟩 leyyo
🟩 delayed
🟩 document
🟩 database

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/delayed-document

The store of `@leyyo/delayed` on a store of `@leyyo/document`: one document per delayed job, keyed
by its id, in the collection `delayed_jobs`. Couchbase, MongoDB, Cosmos DB, DynamoDB, Firestore and
every other driver of `@leyyo/document`.

## Setup

```ts
import { delayedJobs } from '@leyyo/delayed';
import { documentDelayedStore } from '@leyyo/delayed-document';
import { DocumentMongodb } from '@leyyo/document-mongodb';

DocumentMongodb.configure(DOCUMENT_MONGODB_CONFIG); // the store `main`
delayedJobs.use(documentDelayedStore('main')); // a name, a token or the store itself
```

| Option                    | Default        | Meaning                                                    |
| ------------------------- | -------------- | ---------------------------------------------------------- |
| `collection`              | `delayed_jobs` | the collection of the jobs                                 |
| `shouldCreateCollections` | `false`        | creates the collection and its index when they are missing |

Without `shouldCreateCollections` DevOps creates the collection and an index on `availableAt`
(`ix_delayed_jobs_available`).

## How it works

- A document is the job's record plus `availableAt`: when a pod may claim it. It is the job's
  `runAt` while it waits, the end of its claim while it runs, and missing while it is parked. So
  one condition, `availableAt <= now`, and one index find the due jobs; some stores have no OR.
- Every change reads the job and writes it guarded by its CAS: a claim, a cancel, a new time, a
  failed try. A write that lost a race reads again (up to 5 times), so of two pods one gets the
  job; the claim of the due jobs leaves a job another pod took in between.
- A new job is an `insert`; a key used again is the store's existing key (`DocumentExistsError`),
  then kept or replaced.
- Times are ISO 8601 text in UTC and the pods' clocks: keep them in sync (NTP).

## Errors

Developer errors: `leyyo.delayed.document.not-found` (no store of the name),
`leyyo.delayed.document.wrong-kind`, `leyyo.delayed.document.not-open`. The errors of the store are
those of `@leyyo/document`; a job that kept changing under 5 tries is `DocumentChangedError`.

## Testing

The shared suite of `@leyyo/delayed/testing` runs on the memory store of `@leyyo/document` always,
on MongoDB when `DOCUMENT_MONGODB_URL` is set (`my-mongo`) and on Couchbase when
`DOCUMENT_COUCHBASE_URL` is set (`my-couchbase`), with the keys of the container catalog; the tests
drop the collections they made. All three passed on 2026-11-25.
