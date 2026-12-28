import type { AddOutcome } from './add-outcome.ts';
import type { JobChangeOutcome } from './job-change-outcome.ts';
import type { ExistsPolicy } from './exists-policy.ts';

/** The error of the last failed try of a job, as it is kept. */
export interface DelayedJobError {
  /** The error's class name. */
  readonly name: string;
  readonly message: string;
}

/** A delayed job as a store keeps it. */
export interface DelayedJobRecord {
  /** A UUID: from the job and its key when it has one, the same on every pod; else a new one. */
  readonly id: string;
  /** The job's identity: its class's FQN. */
  readonly job: string;
  /** The key the job was scheduled with, if any. */
  readonly key?: string;
  /**
   * The references of the records the job is tied to (`refsOf` of its class), so the jobs of a
   * removed record are found at once (`findByRef`); none when the job is tied to no record.
   */
  readonly refs?: readonly string[];
  /** The data of the job, as JSON gives it back. */
  readonly data: unknown;
  /**
   * The isolation values (the tenant) of the call that scheduled the job, which it runs in; set on
   * the records `delayedJobs.find` and `listParked` answer. A store never gets this field: the
   * values ride in the `data` it keeps (`{ leyyoIsolated: { isolation, data } }`).
   */
  readonly isolation?: Readonly<Record<string, string>>;
  /**
   * When it is due, ISO 8601 in UTC.
   * @see ISO 8601
   */
  readonly runAt: string;
  /** When it was scheduled, ISO 8601 in UTC. */
  readonly createdAt: string;
  /**
   * The tries started so far; 0 before the first. A claim counts its try before the job runs, so a
   * try that ended its process (a crash, an out-of-memory kill) counts too.
   */
  readonly attempt: number;
  /**
   * The token of the claim that runs it now: the pod's name and the round that claimed it, so a
   * second claim of the same job, by any pod, has another token. Set with `claimedUntil`; only the
   * holder of the token holds the claim longer or writes how the try ended (a fenced claim).
   */
  readonly claimedBy?: string;
  /** Until when the claim holds, ISO 8601 in UTC; a claim that passed it holds nothing. */
  readonly claimedUntil?: string;
  /** When it was parked after its last try, ISO 8601 in UTC; a parked job is never due. */
  readonly parkedAt?: string;
  /** The error of its last failed try. */
  readonly lastError?: DelayedJobError;
}

/** What `claimDue` claims. */
export interface ClaimDueOptions {
  /** Jobs due at or before it, by `runAt`, the oldest first. */
  readonly now: Date;
  /** At most this many. */
  readonly limit: number;
  /** The token of the claim (`DelayedJobRecord.claimedBy`). */
  readonly owner: string;
  /** Until when the claims hold. */
  readonly until: Date;
}

/** A page of a list: how many to skip and how many to give. */
export interface PageRequest {
  readonly limit: number;
  readonly offset: number;
}

/** The parked jobs of a page, the latest parked first, and how many there are in all. */
export interface ParkedPage {
  readonly items: readonly DelayedJobRecord[];
  readonly total: number;
}

/** What a failed try leaves: the next try, or parking. */
export interface FailedTry {
  /** The tries started, this one included. */
  readonly attempt: number;
  readonly lastError: DelayedJobError;
}

/**
 * Where delayed jobs wait. The application attaches one (`@leyyo/delayed-records`, on any entity
 * store); a memory store for tests is in `@leyyo/delayed/testing`. Every
 * method that changes a job is atomic for it, also across pods: of two pods that claim a job at the
 * same time, one gets it.
 *
 * A job is **running** while its claim holds (`claimedUntil` after now); a claim that passed holds
 * nothing, so another pod may claim the job again.
 */
export interface DelayedStore {
  /** For logs: `memory`, `sql:billing`. */
  readonly name: string;
  /** Resolves what the store is plugged into and checks it; called once, before the first use. */
  open(): Promise<void>;
  /**
   * The store's clock. `delayedJobs` takes its times from it (the `now` of a round and of its
   * claims, the end of a claim, the `now` that tells a running job), so pods whose clocks differ
   * agree on due times and claims; without it they use the process clock.
   */
  now?(): Promise<Date>;
  /**
   * What the schema step `delayed` would make (`leyyo run core.schema --dry-run`): one line per
   * table or collection with its index. A store without a schema of its own leaves it out.
   */
  planSchema?(): Promise<readonly string[]>;
  /**
   * Makes the table or collection and its index when they are missing, leaving what exists; may run
   * again and on several pods. The step `delayed` of `leyyo run core.schema` calls it, and the start
   * of the application before `open` when the schema is made at start (`schemaSteps.isOnStart`).
   */
  applySchema?(): Promise<void>;
  /**
   * Adds the job. When a job with its id is there (a key used again), `keep` leaves it and
   * `replace` writes the new `runAt` and `data` into it and clears its tries, its park and its
   * error; a running job is always kept.
   */
  add(record: DelayedJobRecord, policy: ExistsPolicy, now: Date): Promise<AddOutcome>;
  /** The job, or `undefined`. */
  find(id: string): Promise<DelayedJobRecord | undefined>;
  /** Removes the job unless it is running; a parked job is removed too. */
  cancel(id: string, now: Date): Promise<JobChangeOutcome>;
  /**
   * Gives the job another `runAt` unless it is running; a parked job is waiting again, with its
   * tries back at 0.
   */
  reschedule(id: string, runAt: Date, now: Date): Promise<JobChangeOutcome>;
  /**
   * Claims the due jobs for `owner`: not parked, `runAt` at or before `now`, not running; the
   * oldest first, at most `limit`. Raises the `attempt` of each before it is given (in the claim's
   * write, or in a write fenced by the claim right after it, as the records store does), so a try
   * counts before it runs. Gives them as claimed.
   */
  claimDue(options: ClaimDueOptions): Promise<readonly DelayedJobRecord[]>;
  /**
   * Holds the claim longer, until `until`: only while `owner` holds it and it has not ended at
   * `now`; `false` otherwise. The runner calls it right before a job runs, and while it runs.
   */
  extend(id: string, owner: string, until: Date, now: Date): Promise<boolean>;
  /**
   * Releases a still-owned claim whose handler never started. Restores the previous attempt count
   * and preserves the schedule and last error. Stores without it rely on lease expiry.
   */
  releaseUnstarted?(id: string, owner: string): Promise<void>;
  /** A failed try that is tried again: the new `runAt`, the tries and the error; frees the claim. */
  retry(id: string, owner: string, runAt: Date, failed: FailedTry): Promise<void>;
  /** A failed last try: parks the job with its tries and error; frees the claim. */
  park(id: string, owner: string, parkedAt: Date, failed: FailedTry): Promise<void>;
  /** Removes a job that ran or was skipped; only while `owner` holds its claim. */
  remove(id: string, owner: string): Promise<void>;
  /**
   * The ids of the jobs tied to the record of the reference (`refs`). A store without it leaves it
   * out; the jobs of a removed record are then skipped at their time instead of cancelled at once.
   */
  findByRef?(ref: string): Promise<readonly string[]>;
  /** The parked jobs, the latest parked first (then by id), and how many are parked in all. */
  listParked(page: PageRequest): Promise<ParkedPage>;
}
