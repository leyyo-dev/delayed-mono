import {
  backgroundWork,
  BaseError,
  callHandler,
  DeveloperError,
  HandlerTimeoutError,
  HookSet,
  logger,
  messaging,
  config,
  deployment,
  developerWarnings,
  healthChecks,
  schemaSteps,
  container as globalContainer,
  settings,
  systemInfo,
  ServiceUnavailableError,
  testResets,
  timeLimits,
  type HandlerContext,
  type StopWork,
  type HookTransport,
  type Container,
} from '@leyyo/core';
import { retryTool } from '@leyyo/util-retry';
import type { AddOutcome } from './add-outcome.ts';
import type { JobChangeOutcome } from './job-change-outcome.ts';
import { DelayedJobLostError } from './delayed-job-lost.error.ts';
import { DelayedJobNotFoundError } from './delayed-job-not-found.error.ts';
import type { DelayedJobOutcome } from './delayed-job-outcome.ts';
import { DelayedJobRunningError } from './delayed-job-running.error.ts';
import { DelayedMemoryConfig } from './config/delayed-memory.config.ts';
import { DelayedSchemaConfig } from './config/delayed-schema.config.ts';
import { DelayedSettings } from './delayed.settings.ts';
import type { ExistsPolicy } from './exists-policy.ts';
import type { DelayedJobFinished, DelayedJobHook } from './hook.ts';
import { inputTool, type DelayedTime } from './input-tool.ts';
import { jobCatalog, type KnownJob } from './job-catalog.ts';
import { delayedJobDef, type BaseDelayedJob, type DelayedJobContext } from './job.ts';
import { jobIds } from './job-ids.ts';
import { jobIsolation, type DelayedIsolation } from './job-isolation.ts';
import { delayedMetrics } from './metrics.ts';
import type { DelayedJobError, DelayedJobRecord, DelayedStore } from './store.ts';
import { storeLimit } from './store-limit.ts';
import { memoryDelayedStore } from './testing/memory.ts';
import { FQN } from './leyyo/namespace.ts';

/** The name of the store `delayedJobs.getStore()` answers without a name; the runner reads it. */
export const DELAYED_DEFAULT_NAME = 'main';

/** How a store of delayed jobs is attached: the exception of a memory store. */
export interface DelayedAttachOptions {
  /**
   * Lets a memory store run outside `development` and `test`, with the reason; it loses its jobs
   * when the pod dies. `DELAYED_MEMORY_REASON` does the same for every memory store.
   */
  readonly memory?: { readonly reason: string };
}

/** A class of `@DelayedJob` with data `D`. */
export type DelayedJobClass<D> = abstract new (...args: never[]) => BaseDelayedJob<D>;

/** What `schedule` takes besides the job. */
export type ScheduleInput<D> = DelayedTime & {
  /** The job's data; JSON, as JSON gives it back to `run`. */
  readonly data: D;
  /**
   * Makes the job one of its kind: a second `schedule` with the key finds it (`onExists`), and its
   * id is the same on every pod.
   */
  readonly key?: string;
  /** What a second `schedule` with the key does; `keep` by default. */
  readonly onExists?: ExistsPolicy;
};

/** What `schedule` did. */
export interface ScheduledJob {
  readonly id: string;
  readonly outcome: AddOutcome;
  /** When it is due, ISO 8601 in UTC; of the waiting job when it was kept. */
  readonly runAt: string;
}

/** What one round of `runDue` did, by outcome. */
export type DueRound = Readonly<Record<DelayedJobOutcome, number>>;

/** A list of parked jobs, in the shape of every list (`pag`). */
export interface ParkedJobs {
  readonly items: readonly DelayedJobRecord[];
  readonly pagination: { readonly limit: number; readonly offset: number; readonly total: number };
}

/** The delayed jobs of the process. */
export interface DelayedJobs {
  /**
   * Adds a store by name; the setups of the store packages call it
   * (`DelayedRecords.create().configure({ store: 'main' }).attach()`). The jobs wait in `main`.
   * @throws {DeveloperError} `leyyo.delayed.name-taken` for a name attached before;
   * `leyyo.delayed.invalid-name` for a name that is not kebab-case.
   */
  attach(name: string, store: DelayedStore, options?: DelayedAttachOptions): DelayedStore;
  /**
   * Adds a memory store (`main` by default): the jobs of one process, lost when it dies. Without
   * an attached `main` one is made by itself when the jobs first need it; outside `development`
   * and `test` it needs a reason (`memory: { reason }`, `DELAYED_MEMORY_REASON`).
   */
  attachMemory(name?: string, options?: DelayedAttachOptions): DelayedStore;
  /**
   * The store of a name (`main` by default). Without an attached `main`, a memory one is made for
   * it; made after a start that found nothing to start (`DelayedHost`), its runner starts then, as
   * for a `main` attached late.
   * @throws {DeveloperError} `leyyo.delayed.unknown` for another name never attached;
   * `leyyo.delayed.memory-refused` when the memory `main` is made after the start outside
   * `development` and `test` without a reason.
   */
  getStore(name?: string): DelayedStore;
  /** The store of a name, or `undefined`; makes none. */
  findStore(name?: string): DelayedStore | undefined;
  /** The names of the attached stores. */
  readonly names: readonly string[];
  /**
   * Attaches how the isolation (the tenant) of a call is read and given back
   * (`entityJobIsolation` of `@leyyo/delayed-entity`): `schedule` keeps the isolation values of
   * its call with the job, never the caller's identity, and the job runs in them, so a job of
   * tenant A never runs as no tenant or as B. A key is one per isolation: two tenants scheduling
   * one key get a job each. Without it a job keeps none.
   */
  useIsolation(isolation: DelayedIsolation): void;
  /**
   * Attaches a hook: told when a try of a job ends (`DelayedJobHook`). Only the application
   * attaches.
   */
  hook(hook: DelayedJobHook | HookTransport): void;
  /**
   * Schedules a job to run once at a time.
   * @throws {InvalidRunAtError} for a time that is not ISO 8601 with a zone.
   * @throws {DeveloperError} `leyyo.delayed.memory-refused`, `leyyo.delayed.not-a-job`,
   * `leyyo.delayed.invalid-time` (both or none of `runAt` and `delayMs`, a wrong `delayMs`),
   * `leyyo.delayed.invalid-key`.
   */
  schedule<D>(job: DelayedJobClass<D>, input: ScheduleInput<D>): Promise<ScheduledJob>;
  /**
   * Gives a waiting job another time; a parked job waits again, with its tries back at 0.
   * @throws {DelayedJobNotFoundError} when no job has the id.
   * @throws {DelayedJobRunningError} when the job started.
   * @throws {InvalidRunAtError} for a time that is not ISO 8601 with a zone.
   */
  reschedule(id: string, when: DelayedTime): Promise<void>;
  /**
   * Removes a job that has not started, parked ones too: `done`; `running` when it started (it
   * finishes), `missing` when there is none.
   */
  cancel(id: string): Promise<JobChangeOutcome>;
  /** The job, or `undefined`; with the isolation values it keeps (`isolation`). */
  find(id: string): Promise<DelayedJobRecord | undefined>;
  /**
   * Cancels the waiting jobs tied to the record of the reference (`refsOf` of their class), e.g.
   * when the record was removed; gives how many were cancelled. A job that started finishes; a
   * store without `findByRef` cancels nothing, and its jobs are skipped at their time.
   */
  cancelByRef(ref: string): Promise<number>;
  /**
   * The parked jobs, the latest parked first, for a developer to look at; `reschedule` lets one
   * wait again, `cancel` removes it. `limit` is 1 to 100 (20 by default) and `offset` 0 or more;
   * a value outside is corrected, never refused (`pag.2.7`).
   */
  listParked(page?: { readonly limit?: number; readonly offset?: number }): Promise<ParkedJobs>;
  /**
   * Runs the jobs due at `at` (by default the store's clock, `DelayedStore.now`, else the process
   * clock), at most a batch: one round, what the timer of the
   * runner does; a test calls it too. A platform's trigger calls `tick`. It claims only as many
   * jobs as there are free workers (`concurrency`) and claims again as workers free up, so a claimed
   * job starts at once; each is checked to be still its claim's right before it runs.
   */
  runDue(at?: Date): Promise<DueRound>;
  /**
   * Runs rounds of due jobs until a round finds less than a batch or the deadline passes: what a
   * platform's scheduled trigger calls where no process keeps a timer (`DelayedSettings.isTimed:
   * false`; a function, an edge isolate). No handler starts after the deadline. Returns the outcomes
   * of work that already started, summed.
   */
  tick(options?: { readonly at?: Date; readonly deadline?: Date }): Promise<DueRound>;
  /**
   * Opens the store and starts the runner's timer; done by the lifecycle (`DelayedHost`). Before it
   * opens the store it makes its schema when `schemaSteps.isOnStart` says so
   * (`DELAYED_SCHEMA_ON_START`, else `SCHEMA_ON_START`, else in `development` and `test`).
   */
  start(options?: {
    readonly isStartupComplete?: (() => boolean) | undefined;
    readonly signal?: AbortSignal | undefined;
    /**
     * The container whose `@DelayedJob` classes the runner knows (`containerOf` of the host, the
     * application's); the global one by default. A job class of another container is not run.
     */
    readonly container?: Container | undefined;
    /**
     * Called once when the runner started, also the runner of a `main` that came after this call
     * (attached, or made in memory by a first use): the host states its drain budget there.
     */
    readonly onStarted?: (() => void) | undefined;
  }): Promise<void>;
  /** What the schema step `delayed` would make: the plan of the store, `[]` without a store. */
  planSchema(): Promise<readonly string[]>;
  /** Makes the schema of the store (the step `delayed` of `leyyo run core.schema`); nothing without one. */
  applySchema(): Promise<void>;
  /** Stops the timer, aborts the running jobs, and waits up to the supplied budget if given. */
  stop(timeoutMs?: number): Promise<void>;
  /** Whether a `main` store is attached (a memory one too). */
  readonly isConfigured: boolean;
  /** Whether the runner started and has not stopped. */
  readonly isStarted: boolean;
  /** Only for tests: forgets the stores, the hooks and the jobs, and stops the timer. */
  $testReset(): void;
}

/** What a try that runs too long is ended with: the signal of its job and of its outgoing calls. */
interface TryLimit {
  readonly record: DelayedJobRecord;
  readonly late: AbortController;
  readonly call: AbortController;
}

/** A try of a claimed job. */
interface TryAttempt {
  readonly store: DelayedStore;
  readonly record: DelayedJobRecord;
  /** The job; one whose class could not be loaded has its FQN and no options. */
  readonly known: Pick<KnownJob, 'id' | 'options'>;
  /** The token of the claim. */
  readonly owner: string;
  /** The try, 1 for the first one. */
  readonly number: number;
  /** When the try ended, on the clock of the round. */
  readonly at: Date;
  /** Aborted by a stop; none for a try whose job did not run. */
  readonly signal?: AbortSignal;
}

/** How a try ended, before it is written. */
interface TryEnd {
  readonly outcome: DelayedJobOutcome;
  readonly reason?: string;
  readonly error?: DelayedJobError;
  /** A failure that no later try mends (a 4xx but 408, 409 and 429): parked at once. */
  readonly isFinal?: boolean;
}

/**
 * Whether an error of the status is the caller's own, which no later try mends: a 4xx but 408
 * (timeout), 409 (a conflict, e.g. a revision that moved: a later try reads again) and 429.
 */
const isFinalStatus = (status: number): boolean =>
  status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429;

const log = logger.named(FQN.of('DelayedJobs'));

/** The longest a timer of Node waits. */
const MAX_TIMER_MS = 2_147_483_647;

/** The page of `listParked` without a limit, and its largest. */
const DEFAULT_PAGE = 20;
const MAX_PAGE = 100;

/** The longest wait before a failed job is tried again. */
const MAX_RETRY_MS = 300_000;

/** The longest wait between two rounds while they fail; an `intervalMs` above it stays. */
const MAX_FAILED_WAIT_MS = 30_000;

/** The tries to write how a job ended: about 8 s. */
const SETTLE_RETRY = { times: 4, delayMs: 500, isBackoff: true, jitter: 'none' } as const;

/** The health check of the runner. */
const HEALTH_CHECK = 'delayed';

/** Retest startup promptly even when the normal poll interval is long. */
const STARTUP_POLL_MS = 100;

/** Whether a signal aborted; read in a function, as it changes while an end is written. */
const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

const emptyRound = (): Record<DelayedJobOutcome, number> => ({
  ran: 0,
  skipped: 0,
  failed: 0,
  parked: 0,
  cancelled: 0,
});

/** What `start` takes. */
interface StartOptions {
  readonly isStartupComplete?: (() => boolean) | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly container?: Container | undefined;
  readonly onStarted?: (() => void) | undefined;
}

/** An attached store and how it was attached. */
interface DelayedEntry {
  readonly name: string;
  readonly store: DelayedStore;
  readonly options: DelayedAttachOptions;
  readonly isMemory: boolean;
  /** Whether a memory store passed the check against the environment: checked, and logged, once. */
  isChecked: boolean;
}

const NAME = /^[a-z][a-z0-9-]{0,62}$/;

class DelayedJobsImpl implements DelayedJobs {
  private readonly _stores = new Map<string, DelayedEntry>();
  /** Set by the first `start`: a memory store made since is checked when it is made. */
  private _isOpened = false;
  private _isOpen = false;
  private _isStarted = false;
  /**
   * The options of a `start` that found neither a `main` nor a job class and started nothing: a
   * `main` attached since is started with them (record-39). Kept when that late start failed, so
   * the next use of the store starts the runner again. Forgotten by `stop`.
   */
  private _waiting: StartOptions | undefined;
  /** The start of a `main` attached after `start`, while it runs: a use of the store waits for it. */
  private _lateStart: Promise<void> | undefined;
  private _isStartupComplete: (() => boolean) | undefined;
  /** Cancels the planned round (`backgroundWork.retryLater`). */
  private _cancelNext: StopWork | undefined;
  private _round: Promise<unknown> | undefined;
  private _rounds = new AbortController();
  /** The rounds of the timer that failed since the last one that ended well. */
  private _failedRounds = 0;
  /** When a round of the timer last ended well; the start of the runner before the first. */
  private _lastRoundAt: Date | undefined;
  private readonly _running = new Set<AbortController>();
  /** The jobs of the timed rounds, also those a round left running; they share `concurrency`. */
  private _timed = new Set<Promise<void>>();
  private readonly _hooks = new HookSet<DelayedJobHook>('delayed', '@leyyo/delayed');
  /** The name of this pod; a claim's token is it and the claim's own id. */
  private readonly _owner =
    systemInfo.pid === undefined
      ? systemInfo.instance
      : `${systemInfo.instance}:${String(systemInfo.pid)}`;

  get isStarted(): boolean {
    return this._isStarted;
  }

  get isConfigured(): boolean {
    return this._stores.has(DELAYED_DEFAULT_NAME);
  }

  get names(): readonly string[] {
    return [...this._stores.keys()];
  }

  attach(name: string, store: DelayedStore, options: DelayedAttachOptions = {}): DelayedStore {
    const entry = this._add(name, store, options, false);
    this._startLate(entry);
    return entry.store;
  }

  attachMemory(name = DELAYED_DEFAULT_NAME, options: DelayedAttachOptions = {}): DelayedStore {
    const entry = this._add(name, memoryDelayedStore(), options, true);
    this._startLate(entry);
    return entry.store;
  }

  getStore(name = DELAYED_DEFAULT_NAME): DelayedStore {
    const found = this._stores.get(name);
    if (found !== undefined) {
      return found.store;
    }
    if (name !== DELAYED_DEFAULT_NAME) {
      throw new DeveloperError('leyyo.delayed.unknown', `No store of delayed jobs named ${name}`, {
        name,
        known: this.names,
        fix: `Attach it at start, e.g. DelayedRecords.create('${name}').configure({ store: 'main' }).attach() of @leyyo/delayed-records.`,
      });
    }
    // Made by its first use. After a start that found nothing to start, its runner starts now, as
    // for a `main` attached late: a job scheduled into it would wait for ever otherwise.
    const entry = this._add(name, memoryDelayedStore(), {}, true);
    this._startLate(entry);
    return entry.store;
  }

  findStore(name = DELAYED_DEFAULT_NAME): DelayedStore | undefined {
    return this._stores.get(name)?.store;
  }

  hook(hook: DelayedJobHook | HookTransport): void {
    this._hooks.add(hook);
  }

  useIsolation(isolation: DelayedIsolation): void {
    jobIsolation.use(isolation);
  }

  async schedule<D>(job: DelayedJobClass<D>, input: ScheduleInput<D>): Promise<ScheduledJob> {
    const known = jobCatalog.know(job);
    if (input.key?.trim() === '') {
      throw new DeveloperError('leyyo.delayed.invalid-key', 'A key of a delayed job is not empty', {
        job: known.id,
        hint: 'A key makes a job one of its kind (one reminder per invoice); an empty key would make every job of the class the same one.',
        fix: 'Give a key that names what the job is about, e.g. `invoice-reminder:${invoiceId}`, or leave it out.',
      });
    }
    const store = await this._open();
    const now = await this._now(store);
    // A wait (`delayMs`) counts from the store's clock, like the rounds that run the job.
    const runAt = inputTool.timeOf(input, now);
    const data = inputTool.jsonOf(input.data);
    const refs = (known.cls.prototype as BaseDelayedJob).refsOf(data);
    // The tenant of the call goes with the job (finding of review 2, common-1594).
    const isolation = jobIsolation.capture();
    const isolationKey = jobIsolation.keyOf(isolation);
    const record: DelayedJobRecord = {
      id:
        input.key === undefined ? jobIds.create() : jobIds.keyed(known.id, input.key, isolationKey),
      job: known.id,
      ...(input.key === undefined ? {} : { key: input.key }),
      ...(refs.length === 0 ? {} : { refs: [...new Set(refs)] }),
      data: jobIsolation.wrap(data, isolation),
      runAt: runAt.toISOString(),
      createdAt: now.toISOString(),
      attempt: 0,
    };
    const outcome = await store.add(record, input.onExists ?? 'keep', now);
    if (outcome === 'kept') {
      const waiting = await store.find(record.id);
      return { id: record.id, outcome, runAt: waiting?.runAt ?? record.runAt };
    }
    return { id: record.id, outcome, runAt: record.runAt };
  }

  async reschedule(id: string, when: DelayedTime): Promise<void> {
    // Checked before the store opens; counted from the store's clock below.
    inputTool.timeOf(when);
    const store = await this._open();
    const now = await this._now(store);
    const outcome = await store.reschedule(id, inputTool.timeOf(when, now), now);
    if (outcome === 'missing') {
      throw new DelayedJobNotFoundError({ id });
    }
    if (outcome === 'running') {
      throw new DelayedJobRunningError({ id });
    }
  }

  async cancel(id: string): Promise<JobChangeOutcome> {
    const store = await this._open();
    const found = await store.find(id);
    const outcome = await store.cancel(id, await this._now(store));
    if (outcome === 'done' && found !== undefined) {
      this._finished(found, found.attempt + 1, { outcome: 'cancelled' });
    }
    return outcome;
  }

  async cancelByRef(ref: string): Promise<number> {
    const store = await this._open();
    if (store.findByRef === undefined) {
      return 0;
    }
    let count = 0;
    for (const id of await store.findByRef(ref)) {
      if ((await this.cancel(id)) === 'done') {
        count++;
      }
    }
    return count;
  }

  async find(id: string): Promise<DelayedJobRecord | undefined> {
    const store = await this._open();
    const found = await store.find(id);
    return found === undefined ? undefined : this._unwrapped(found);
  }

  async listParked(
    page: { readonly limit?: number; readonly offset?: number } = {},
  ): Promise<ParkedJobs> {
    const store = await this._open();
    const limit = Math.min(MAX_PAGE, Math.max(1, Math.trunc(page.limit ?? DEFAULT_PAGE)));
    const offset = Math.max(0, Math.trunc(page.offset ?? 0));
    const found = await store.listParked({ limit, offset });
    return {
      items: found.items.map((r) => this._unwrapped(r)),
      pagination: { limit, offset, total: found.total },
    };
  }

  runDue(time?: Date): Promise<DueRound> {
    return this._runDue(this._rounds.signal, time);
  }

  /**
   * One round. A timed one waits for its jobs no longer than `intervalMs`: a job that takes long, or
   * never ends, goes on in its place while the next rounds run the others.
   */
  private async _runDue(
    signal: AbortSignal,
    time?: Date,
    deadlineMs?: number,
    isTimed = false,
  ): Promise<DueRound> {
    const stopped = (): boolean =>
      signal.aborted || (deadlineMs !== undefined && !(Date.now() < deadlineMs));
    const round = emptyRound();
    if (stopped()) {
      return round;
    }
    const store = await this._open();
    if (stopped()) {
      return round;
    }
    const at = time ?? (await this._now(store));
    const options = settings.get(DelayedSettings);
    const batch = Math.max(1, options.batchSize);
    const slots = Math.max(1, options.concurrency);
    // The round's clock: `at`, moving on with the time the round takes.
    const started = Date.now();
    const clock = (): Date => new Date(at.getTime() + (Date.now() - started));
    const running = isTimed ? this._timed : new Set<Promise<void>>();
    const own = new Set<Promise<void>>();
    let isEnded = false;
    let failure: { readonly e: unknown } | undefined;
    let taken = 0;
    let isDrained = false;
    // A claim takes only as many jobs as there are free workers, so every claimed job starts at
    // once and its claim is held from the start; a job waiting in a queue would lose it.
    while (!stopped() && failure === undefined && !isDrained && taken < batch) {
      const free = Math.min(slots - running.size, batch - taken);
      if (free > 0) {
        const now = clock();
        const claim = { now, owner: `${this._owner}/${jobIds.create()}` };
        const claimed = await store
          .claimDue({
            ...claim,
            limit: free,
            until: new Date(now.getTime() + Math.max(1, options.leaseMs)),
          })
          .catch((e: unknown) => {
            failure ??= { e };
            return [];
          });
        taken += claimed.length;
        isDrained = claimed.length < free;
        for (const record of claimed) {
          const work: Promise<void> = this._try(store, record, claim.owner, { clock, stopped })
            .then((outcome) => {
              if (outcome !== undefined) {
                round[outcome]++;
              }
            })
            .catch((e: unknown) => {
              failure ??= { e };
              if (isEnded) {
                log.warn('a delayed job its round did not wait for could not be ended', e, {
                  job: record.job,
                  jobId: record.id,
                });
              }
            })
            .finally(() => {
              running.delete(work);
              own.delete(work);
            });
          running.add(work);
          own.add(work);
        }
      }
      if (running.size > 0 && !isDrained && taken < batch) {
        await Promise.race(running);
      }
    }
    const ended = Promise.all(own);
    if (isTimed && (await timeLimits.outlasts(ended, Math.max(1, options.intervalMs)))) {
      // The stop of the application still waits for them.
      backgroundWork.defer(ended);
    } else {
      await ended;
    }
    isEnded = true;
    if (failure !== undefined) {
      throw failure.e;
    }
    return round;
  }

  async tick(options: { readonly at?: Date; readonly deadline?: Date } = {}): Promise<DueRound> {
    const total = emptyRound();
    const signal = this._rounds.signal;
    const batchSize = Math.max(1, settings.get(DelayedSettings).batchSize);
    const deadlineMs = options.deadline?.getTime();
    for (;;) {
      const round = await this._runDue(signal, options.at, deadlineMs);
      let count = 0;
      for (const outcome of Object.keys(round) as DelayedJobOutcome[]) {
        total[outcome] += round[outcome];
        count += round[outcome];
      }
      if (
        count < batchSize ||
        signal.aborted ||
        (deadlineMs !== undefined && Date.now() >= deadlineMs)
      ) {
        return total;
      }
    }
  }

  async start(options: StartOptions = {}): Promise<void> {
    if (this._isStarted) {
      return;
    }
    this._waiting = undefined;
    this._isOpened = true;
    const container = options.container ?? globalContainer;
    const jobs = container.classesBy(delayedJobDef);
    let entry = this._stores.get(DELAYED_DEFAULT_NAME);
    if (entry === undefined) {
      if (jobs.length === 0) {
        // Nothing to start yet: a `main` attached from here on is started as it is attached. The
        // signal of the hook is not kept; it belongs to the start that ended.
        this._waiting = {
          isStartupComplete: options.isStartupComplete,
          container,
          onStarted: options.onStarted,
        };
        return;
      }
      // Jobs without an attached store: a memory `main`, checked when it is made.
      entry = this._add(DELAYED_DEFAULT_NAME, memoryDelayedStore(), {}, true);
    } else if (entry.isMemory) {
      this._checkMemory(entry);
    }
    const store = entry.store;
    const signal = this._rounds.signal;
    jobCatalog.use(container);
    for (const cls of jobs) {
      jobCatalog.know(cls);
    }
    // Only a store with a schema of its own asks the config, so a store of a test needs none.
    if (
      store.applySchema !== undefined &&
      schemaSteps.isOnStart(config.get(DelayedSchemaConfig).onStart)
    ) {
      await store.applySchema();
    }
    await this._open(true);
    options.signal?.throwIfAborted();
    if (signal.aborted) {
      return;
    }
    this._isStarted = true;
    this._isStartupComplete = options.isStartupComplete;
    this._failedRounds = 0;
    this._lastRoundAt = new Date();
    this._registerCheck();
    options.onStarted?.();
    const isTimed = settings.get(DelayedSettings).isTimed;
    log.info('started', { store: store.name, jobs: jobCatalog.ids, isTimed });
    if (isTimed) {
      this._next(0);
    }
  }

  async planSchema(): Promise<readonly string[]> {
    const lines: string[] = [];
    for (const store of this._durableStores()) {
      lines.push(...((await store.planSchema?.()) ?? []));
    }
    return lines;
  }

  async applySchema(): Promise<void> {
    for (const store of this._durableStores()) {
      await store.applySchema?.();
    }
  }

  async stop(timeoutMs?: number): Promise<void> {
    // A leyyo error as the reason: a job reading `signal.reason` never gets a DOMException.
    const stopping = new ServiceUnavailableError('The delayed jobs are stopping');
    this._rounds.abort(stopping);
    this._rounds = new AbortController();
    this._isStarted = false;
    this._waiting = undefined;
    this._isStartupComplete = undefined;
    this._cancelNext?.();
    this._cancelNext = undefined;
    for (const controller of this._running) {
      controller.abort(stopping);
    }
    const running = Promise.all([this._round, ...this._timed]);
    if (timeoutMs !== undefined && (await timeLimits.outlasts(running, timeoutMs))) {
      log.warn('a delayed job round did not stop in time', { timeoutMs });
      return;
    }
    await running;
  }

  $testReset(): void {
    this._rounds.abort();
    this._rounds = new AbortController();
    this._cancelNext?.();
    this._cancelNext = undefined;
    this._stores.clear();
    this._isOpened = false;
    this._isOpen = false;
    this._isStarted = false;
    this._waiting = undefined;
    this._lateStart = undefined;
    this._isStartupComplete = undefined;
    this._round = undefined;
    this._timed = new Set();
    this._failedRounds = 0;
    this._lastRoundAt = undefined;
    jobCatalog.clear();
    jobIsolation.$testReset();
    this._running.clear();
    this._hooks.$testReset();
  }

  /**
   * Waits `ms` and runs a round; the next wait is 0 after a full batch, else the interval. The wait
   * is a planned try of `backgroundWork` (unref'd on Node.js, due at the next tick on an isolate),
   * and the round is deferred work, so the stop of the application waits for its last writes.
   */
  private _next(ms: number, signal = this._rounds.signal): void {
    if (!this._isStarted || signal.aborted) {
      return;
    }
    this._cancelNext = backgroundWork.retryLater('leyyo.delayed.DelayedJobs.round', ms, () => {
      if (this._isStartupComplete?.() === false) {
        this._next(STARTUP_POLL_MS, signal);
        return Promise.resolve();
      }
      const options = settings.get(DelayedSettings);
      const round = this._runDue(signal, undefined, undefined, true)
        .then((done) => {
          if (this._failedRounds > 0) {
            log.info('the rounds of delayed jobs run again', { failedRounds: this._failedRounds });
          }
          this._failedRounds = 0;
          this._lastRoundAt = new Date();
          const count = Object.values(done).reduce((sum, i) => sum + i, 0);
          this._next(count >= Math.max(1, options.batchSize) ? 0 : options.intervalMs, signal);
        })
        .catch((e: unknown) => {
          if (signal.aborted) {
            return;
          }
          this._failedRounds++;
          const waitMs = this._failedWaitOf(options.intervalMs);
          if (this._failedRounds === 1) {
            // Once per outage, not once per round of every pod; the health check tells it goes on.
            log.warn('a round of delayed jobs failed; the next ones try again, waiting longer', e);
          } else {
            const { name, message } = this._errorOf(e);
            const fields = { failedRounds: this._failedRounds, waitMs, name, error: message };
            log.debug('a round of delayed jobs failed again', fields);
          }
          this._next(waitMs, signal);
        });
      this._round = round;
      backgroundWork.defer(round);
      return round;
    });
  }

  /** The wait after a failed round: the interval, doubled with every further failure. */
  private _failedWaitOf(intervalMs: number): number {
    const delayMs = Math.max(1, intervalMs);
    const maxDelayMs = Math.max(delayMs, MAX_FAILED_WAIT_MS);
    return retryTool.delayOf(
      { times: this._failedRounds, delayMs, maxDelayMs, jitter: 0.2 },
      this._failedRounds,
    );
  }

  /** Registers the health check of the runner, once per process: `DOWN` while its rounds fail. */
  private _registerCheck(): void {
    if (healthChecks.has(HEALTH_CHECK)) {
      return;
    }
    healthChecks.register({
      name: HEALTH_CHECK,
      critical: false,
      check: () =>
        Promise.resolve({
          status: this._isStarted && this._failedRounds > 0 ? 'DOWN' : 'UP',
          details: {
            isStarted: this._isStarted,
            failedRounds: this._failedRounds,
            ...(this._lastRoundAt === undefined
              ? {}
              : { lastRoundAt: this._lastRoundAt.toISOString() }),
          },
        }),
    });
  }

  /**
   * One try of a claimed job: its claim checked right before it runs, its checks, its work, and
   * what is written after; `undefined` when the claim was lost before the job ran.
   */
  private async _try(
    store: DelayedStore,
    record: DelayedJobRecord,
    owner: string,
    { clock, stopped }: { readonly clock: () => Date; readonly stopped: () => boolean },
  ): Promise<DelayedJobOutcome | undefined> {
    if (stopped()) {
      return this._releaseUnstarted(store, record, owner);
    }
    // The claim raised `attempt`: this try counts before it runs.
    const attempt = record.attempt;
    let known = jobCatalog.findByName(record.job);
    if (known === undefined) {
      try {
        // A class of a unit not loaded yet: due now, so its unit is loaded now (record-39).
        known = await jobCatalog.load(record.job);
      } catch (e) {
        if (stopped()) {
          return this._releaseUnstarted(store, record, owner);
        }
        log.warn('the class of a delayed job could not be loaded', e, {
          job: record.job,
          jobId: record.id,
        });
        const failed = { id: record.job, options: {} };
        return this._write(
          { store, record, known: failed, owner, number: attempt, at: clock() },
          { outcome: 'failed', error: this._errorOf(e) },
        );
      }
    }
    if (known === undefined) {
      return this._parkUnknown(store, record, owner, clock());
    }
    const options = settings.get(DelayedSettings);
    const maxAttempts = Math.max(1, known.options.maxAttempts ?? options.maxAttempts);
    if (attempt > maxAttempts) {
      // Every try was claimed and none wrote how it ended: the job ended its process each time.
      const tries = attempt - 1;
      const error = this._errorOf(new DelayedJobLostError({ id: record.id, attempt: tries }));
      log.error('a delayed job whose tries ended without a result was parked', {
        job: known.id,
        jobId: record.id,
        attempt: tries,
      });
      await store.park(record.id, owner, clock(), { attempt: tries, lastError: error });
      this._finished(record, tries, { outcome: 'parked', error });
      return 'parked';
    }
    const { data, isolation } = jobIsolation.unwrap(record.data);
    if (isolation !== undefined && !jobIsolation.isAttached) {
      return this._parkUnisolated(store, record, owner, clock());
    }
    const leaseMs = Math.max(1, options.leaseMs);
    const hold = async (): Promise<boolean> => {
      const now = clock();
      return store.extend(record.id, owner, new Date(now.getTime() + leaseMs), now);
    };
    // Still ours and not ended, right before the work: a claim that ended may be another pod's now.
    const isHeld = await hold();
    if (stopped()) {
      return this._releaseUnstarted(store, record, owner);
    }
    if (!isHeld) {
      log.warn('the claim of a delayed job ended before it ran; it is left to its new holder', {
        job: known.id,
        jobId: record.id,
      });
      return undefined;
    }
    const controller = new AbortController();
    const late = new AbortController();
    const call = new AbortController();
    this._running.add(controller);
    const stopRenewal = this._renewWhileRunning(record.id, leaseMs, { controller, call }, hold);
    try {
      // Measured now, counted only for a try that really started (not released unstarted).
      const lagSeconds = (clock().getTime() - Date.parse(record.runAt)) / 1000;
      const ctx: DelayedJobContext = {
        job: known.id,
        jobId: record.id,
        key: record.key,
        attempt,
        runAt: new Date(record.runAt),
        data,
        ...(isolation === undefined ? {} : { isolation }),
        signal: AbortSignal.any([controller.signal, late.signal]),
      };
      // The job runs in the isolation of the call that scheduled it, never in the round's.
      const end = await jobIsolation.run(isolation, () =>
        this._inTime(
          this._invoke(known, ctx, { stopped, call: call.signal }),
          this._limitOf(known, options),
          { record, late, call },
        ),
      );
      if (end === undefined) {
        await this._releaseUnstarted(store, record, owner);
        return undefined;
      }
      delayedMetrics.started(known.id, lagSeconds);
      return await this._write(
        {
          store,
          record,
          known,
          owner,
          number: attempt,
          at: clock(),
          signal: controller.signal,
        },
        end,
      );
    } finally {
      stopRenewal();
      this._running.delete(controller);
    }
  }

  /**
   * How long a try of the job may run: `jobTimeoutMs`, or the `@Timeout` of the job when that is
   * longer, so a job that says it takes an hour gets its hour; 0 for no limit.
   */
  private _limitOf(known: KnownJob, { jobTimeoutMs }: DelayedSettings): number {
    return jobTimeoutMs > 0
      ? Math.min(MAX_TIMER_MS, Math.max(jobTimeoutMs, known.timeoutMs ?? 0))
      : 0;
  }

  /**
   * The end of a try, failed with `HandlerTimeoutError` once it ran `limitMs`: its signal and its
   * outgoing calls are aborted, and the failure is given when the job ended or its grace passed. A
   * job still running then is given up, so its place is free; its next try may run beside it.
   */
  private async _inTime(
    running: Promise<TryEnd | undefined>,
    limitMs: number,
    { record, late, call }: TryLimit,
  ): Promise<TryEnd | undefined> {
    if (limitMs === 0) {
      return running;
    }
    let timer: NodeJS.Timeout | undefined;
    const passed = new Promise<'passed'>((resolve) => {
      timer = setTimeout(() => {
        resolve('passed');
      }, limitMs);
      // Never keeps a process alive whose stop gave the job up.
      timer.unref();
    });
    try {
      const first = await Promise.race([running, passed]);
      if (first !== 'passed') {
        return first;
      }
    } finally {
      clearTimeout(timer);
    }
    const error = new HandlerTimeoutError({ timeoutMs: limitMs });
    late.abort(error);
    call.abort(error);
    const isGivenUp = await timeLimits.outlasts(running, timeLimits.graceOf(limitMs));
    log.warn('a delayed job ran longer than it may', {
      job: record.job,
      jobId: record.id,
      timeoutMs: limitMs,
      isStillRunning: isGivenUp,
    });
    return { outcome: 'failed', error: this._errorOf(error) };
  }

  private async _releaseUnstarted(
    store: DelayedStore,
    record: DelayedJobRecord,
    owner: string,
  ): Promise<undefined> {
    try {
      await store.releaseUnstarted?.(record.id, owner);
    } catch (e) {
      log.warn('an unstarted delayed job could not be released', e, { jobId: record.id });
    }
    return undefined;
  }

  /** Starts a heartbeat that never overlaps its writes and stops when the job aborts. */
  private _renewWhileRunning(
    jobId: string,
    leaseMs: number,
    { controller, call }: { readonly controller: AbortController; readonly call: AbortController },
    hold: () => Promise<boolean>,
  ): () => void {
    // A plain timer on purpose, not `backgroundWork.every`: it lives only while this job runs, which
    // the round (and so the stop) waits for; on an isolate a loop of `backgroundWork` runs only at
    // the next tick, and the claim would end under a job run by a platform cron.
    let renewing = false;
    let renew: NodeJS.Timeout | undefined = setInterval(
      () => {
        if (renewing) {
          return;
        }
        renewing = true;
        void hold()
          .then((isHeld) => {
            if (!isHeld && renew !== undefined) {
              log.warn('the claim of a running delayed job was lost', { jobId });
              const lost = new ServiceUnavailableError(
                'The claim of a running delayed job was lost',
                { jobId },
              );
              controller.abort(lost);
              call.abort(lost);
            }
          })
          .catch((e: unknown) => {
            if (renew !== undefined) {
              log.warn('the claim of a running delayed job was not held longer', e);
            }
          })
          .finally(() => {
            renewing = false;
          });
      },
      Math.max(1, Math.floor(leaseMs / 3)),
    );
    renew.unref();
    const stopRenewal = (): void => {
      clearInterval(renew);
      renew = undefined;
    };
    controller.signal.addEventListener('abort', stopRenewal, { once: true });
    return () => {
      controller.signal.removeEventListener('abort', stopRenewal);
      stopRenewal();
    };
  }

  /**
   * Asks the job's checks, then runs it; never throws. The outgoing calls of the job end with
   * `call`: at its time limit and when its claim is lost, never because the runner stops, so a
   * deploy cuts no request in flight (a payment).
   */
  private async _invoke(
    known: KnownJob,
    ctx: DelayedJobContext,
    { stopped, call }: { readonly stopped: () => boolean; readonly call: AbortSignal },
  ): Promise<TryEnd | undefined> {
    const cannotStart = (): boolean => ctx.signal.aborted || stopped();
    if (cannotStart()) {
      return undefined;
    }
    const prepare = (handler: HandlerContext): void => {
      handler.$leyyo.follow(call);
      messaging.setAll({
        system: 'delayed',
        destination: known.id,
        messageId: ctx.jobId,
        attempt: ctx.attempt,
      });
      callHandler.set('source', known.id);
    };
    const checked = await known.check.invoke(ctx, prepare);
    if (cannotStart()) {
      return undefined;
    }
    if (!checked.ok) {
      return {
        outcome: 'failed',
        error: this._errorOf(checked.error),
        isFinal: isFinalStatus(checked.status),
      };
    }
    if (typeof checked.body === 'string') {
      return { outcome: 'skipped', reason: checked.body };
    }
    const result = await known.run.invoke(ctx, prepare);
    return result.ok
      ? { outcome: 'ran' }
      : {
          outcome: 'failed',
          error: this._errorOf(result.error),
          isFinal: isFinalStatus(result.status),
        };
  }

  /** Writes how a try ended: removed, tried again later or parked. */
  private async _write(attempt: TryAttempt, end: TryEnd): Promise<DelayedJobOutcome> {
    const { store, record, known, owner, at } = attempt;
    if (end.outcome !== 'failed' || end.error === undefined) {
      await this._settle(attempt, () => store.remove(record.id, owner));
      this._finished(record, attempt.number, end);
      return end.outcome;
    }
    const options = settings.get(DelayedSettings);
    const maxAttempts = Math.max(1, known.options.maxAttempts ?? options.maxAttempts);
    const failed = { attempt: attempt.number, lastError: end.error };
    if (attempt.number >= maxAttempts || end.isFinal === true) {
      log.error('a delayed job failed its last try and was parked', {
        job: known.id,
        jobId: record.id,
        attempt: attempt.number,
        error: end.error,
      });
      await this._settle(attempt, () => store.park(record.id, owner, at, failed));
      this._finished(record, attempt.number, { outcome: 'parked', error: end.error });
      return 'parked';
    }
    const waitMs = retryTool.delayOf(
      {
        times: maxAttempts,
        delayMs: Math.max(0, options.retryMs),
        maxDelayMs: MAX_RETRY_MS,
        jitter: 0.2,
      },
      attempt.number,
    );
    const runAt = new Date(at.getTime() + waitMs);
    await this._settle(attempt, () => store.retry(record.id, owner, runAt, failed));
    this._finished(record, attempt.number, end);
    return 'failed';
  }

  /**
   * Writes the end of a try, tried again for some seconds while its claim is held: a job that ran
   * runs a second time when its end is not written. Written twice, it changes nothing: the first
   * write ends the claim of `owner`. A stop, also one during a wait, leaves one last write.
   */
  private async _settle(attempt: TryAttempt, write: () => Promise<unknown>): Promise<void> {
    const { signal, record } = attempt;
    if (!isAborted(signal)) {
      try {
        await retryTool.run(write, {
          ...SETTLE_RETRY,
          signal,
          onRetry: ({ error }) => {
            log.warn('the end of a delayed job could not be written; trying again', error, {
              job: record.job,
              jobId: record.id,
            });
          },
        });
        return;
      } catch (e) {
        if (!isAborted(signal)) {
          throw e;
        }
      }
    }
    // Stopping: the claim is not renewed any more.
    await write();
  }

  /** Counts a try that ended and tells the hooks, after the work and without waiting. */
  private _finished(record: DelayedJobRecord, attempt: number, end: TryEnd): void {
    delayedMetrics.finished(record.job, end.outcome);
    if (this._hooks.isEmpty) {
      return;
    }
    this._hooks.$leyyo.emit('finished', (): DelayedJobFinished => ({
      job: record.job,
      jobId: record.id,
      ...(record.key === undefined ? {} : { key: record.key }),
      outcome: end.outcome,
      ...(end.reason === undefined ? {} : { reason: end.reason }),
      attempt,
      runAt: record.runAt,
      at: new Date().toISOString(),
      ...(end.error === undefined ? {} : { error: end.error }),
    }));
  }

  /**
   * Parks a job no class of the runner's container runs and no unit brings: a version of the code
   * that is gone or not deployed yet, or a class the application does not see. Never spun.
   */
  private async _parkUnknown(
    store: DelayedStore,
    record: DelayedJobRecord,
    owner: string,
    at: Date,
  ): Promise<DelayedJobOutcome> {
    const { job, id: jobId, attempt } = record;
    const isLoaded = jobCatalog.isLoaded(job);
    const refused = new DeveloperError(
      'leyyo.delayed.unknown-job',
      isLoaded
        ? `The @DelayedJob class ${job} is loaded, but the container of the runner does not see it`
        : `No @DelayedJob class is known as ${job} in this process`,
      {
        job,
        jobId,
        hint: isLoaded
          ? 'The runner runs the job classes of its application (containerOf of DelayedHost), not every class of the process.'
          : 'The runner knows the job classes that are loaded, and those a unit lists; the class was removed, renamed, not deployed yet, or is in a module that nothing imported before the job was due.',
        fix: isLoaded
          ? `Add the class to the classes of the application's container, then wait again: await delayedJobs.reschedule('${jobId}', { delayMs: 0 }).`
          : `Import its module at startup, or list it in a unit so it loads when it is due: defineUnit('app.jobs', { entries: { '${job}': () => import('./the-job.ts') } }). Then wait again: await delayedJobs.reschedule('${jobId}', { delayMs: 0 }).`,
      },
    );
    log.error('a delayed job of an unknown class was parked', refused, { job, jobId });
    const error = this._errorOf(refused);
    await store.park(jobId, owner, at, { attempt, lastError: error });
    this._finished(record, attempt, { outcome: 'parked', error });
    return 'parked';
  }

  /**
   * Parks a job that keeps isolation values in a process without `useIsolation`: run here, it
   * would read and write as no tenant.
   */
  private async _parkUnisolated(
    store: DelayedStore,
    record: DelayedJobRecord,
    owner: string,
    at: Date,
  ): Promise<DelayedJobOutcome> {
    const error = {
      name: 'DeveloperError',
      message: `The job ${record.id} keeps isolation values; delayedJobs.useIsolation(...) is not called in this process`,
    };
    log.error('a delayed job of a tenant was parked: no isolation is attached', {
      job: record.job,
      jobId: record.id,
      fix: 'Call delayedJobs.useIsolation(entityJobIsolation) of @leyyo/delayed-entity at startup, then delayedJobs.reschedule the parked job.',
    });
    await store.park(record.id, owner, at, { attempt: record.attempt, lastError: error });
    this._finished(record, record.attempt, { outcome: 'parked', error });
    return 'parked';
  }

  /** A kept record as it is given out: its data, and the isolation values it rides with. */
  private _unwrapped(record: DelayedJobRecord): DelayedJobRecord {
    const { data, isolation } = jobIsolation.unwrap(record.data);
    return { ...record, data, ...(isolation === undefined ? {} : { isolation }) };
  }

  /** The store's clock when it has one, else the process clock. */
  private async _now(store: DelayedStore): Promise<Date> {
    return store.now === undefined ? new Date() : store.now();
  }

  /**
   * The store `main` (a memory one when none is attached), opened once, its calls limited in time
   * (`storeLimit`). A memory `main` not checked
   * yet is checked first: a process that never starts the runner has no start to fail at, so its
   * first use of the store checks.
   */
  private async _open(isStart = false): Promise<DelayedStore> {
    const attached = this._stores.get(DELAYED_DEFAULT_NAME);
    if (!isStart && this._lateStart === undefined && attached !== undefined) {
      // Only after a late start that failed: a job kept now would wait for a runner for ever.
      this._startLate(attached);
    }
    if (!isStart && this._lateStart !== undefined) {
      // A `main` attached after the start is being started: its table is made first, so the use
      // waits. A failed start is logged there; the use then opens the store itself.
      await this._lateStart;
    }
    const store = this.getStore();
    if (!isStart && this._lateStart !== undefined) {
      // This use made the memory `main` after the start: its runner is starting and opens it.
      await this._lateStart;
    }
    const entry = this._stores.get(DELAYED_DEFAULT_NAME);
    if (entry?.isMemory === true && !entry.isChecked) {
      this._checkMemory(entry);
    }
    if (!this._isOpen) {
      await store.open();
      this._isOpen = true;
    }
    return storeLimit.of(store);
  }

  /** The kept form of an error. */
  private _errorOf(e: unknown): DelayedJobError {
    if (e instanceof BaseError || e instanceof Error) {
      return { name: e.name, message: e.message };
    }
    return { name: typeof e, message: String(e) };
  }

  /**
   * Starts the runner on a `main` that came after a `start` that found nothing to start (attached,
   * or the memory one a first use made), the way
   * that start would have: its schema where the config says so, its open, the timer. What fails is
   * logged as an error, never thrown into the caller of `attach()`; the next use of the store
   * starts it again. A store of another name holds no jobs
   * (no job class names a store; `schedule` and the runner read `main`), so nobody opens it,
   * before the start or after it: who takes it with `getStore(name)` opens it.
   */
  private _startLate(entry: DelayedEntry): void {
    const options = this._waiting;
    if (entry.name !== DELAYED_DEFAULT_NAME || options === undefined) {
      return;
    }
    const rounds = this._rounds;
    const starting: Promise<void> = this.start(options)
      .catch((e: unknown) => {
        if (this._rounds === rounds) {
          // Not stopped meanwhile: the next use tries again.
          this._waiting = options;
        }
        log.error('the delayed jobs of a store attached after the start could not start', e, {
          store: entry.store.name,
        });
      })
      .finally(() => {
        if (this._lateStart === starting) {
          this._lateStart = undefined;
        }
      });
    this._lateStart = starting;
    backgroundWork.defer(starting);
  }

  private _add(
    name: string,
    store: DelayedStore,
    options: DelayedAttachOptions,
    isMemory: boolean,
  ): DelayedEntry {
    if (!NAME.test(name)) {
      throw new DeveloperError(
        'leyyo.delayed.invalid-name',
        `The store name ${name} of delayed jobs is not kebab-case`,
        { name, fix: "Name it in lowercase kebab-case, e.g. 'main'." },
      );
    }
    if (this._stores.has(name)) {
      throw new DeveloperError(
        'leyyo.delayed.name-taken',
        `The store ${name} of delayed jobs is attached already`,
        {
          name,
          store: store.name,
          current: this._stores.get(name)?.store.name,
          fix: 'Attach each store once, with a name of its own, in the setup of the application.',
        },
      );
    }
    const entry: DelayedEntry = { name, store, options, isMemory, isChecked: false };
    if (this._isOpened && isMemory) {
      // Made after the start (a memory `main` made by its first use): checked here, so a refused
      // one fails the call that made it and never keeps a job.
      this._checkMemory(entry);
    }
    this._stores.set(name, entry);
    return entry;
  }

  /**
   * A warning in `development` and `test`, a reason everywhere else. Each store is checked, and
   * logged, once, whichever comes first: the start or its first use.
   */
  private _checkMemory(entry: DelayedEntry): void {
    if (entry.isChecked) {
      return;
    }
    const environment = deployment.environment;
    if (environment === 'development' || environment === 'test') {
      developerWarnings.warn(
        'leyyo.delayed.memory',
        `The store ${entry.name} of delayed jobs keeps its jobs in memory`,
        {
          store: entry.name,
          hint: 'A memory store runs the jobs of this pod only and loses them when it dies; outside development and test it needs a reason.',
          fix: `Attach a store: DelayedRecords.create('${entry.name}').configure({ store: 'main' }).attach() of @leyyo/delayed-records.`,
        },
      );
      entry.isChecked = true;
      return;
    }
    if (!config.isLoaded) {
      // A use before the config stage: the variable cannot be read yet, so the check waits for the
      // start or for the first use after it.
      return;
    }
    // The option first, the variable second; an empty text of one never hides the other.
    const reason = [entry.options.memory?.reason, config.get(DelayedMemoryConfig).reason].find(
      (i) => typeof i === 'string' && i.trim() !== '',
    );
    if (reason === undefined) {
      throw new DeveloperError(
        'leyyo.delayed.memory-refused',
        `The store ${entry.name} of delayed jobs would keep its jobs in memory in ${environment}`,
        {
          store: entry.name,
          environment,
          hint: 'A memory store loses its jobs when the pod dies and runs them in that pod only, so it runs outside development and test only with a stated reason.',
          fix: `For an application that runs one pod, state why memory is fine; one line is enough:\nDELAYED_MEMORY_REASON='one pod'\n(or delayedJobs.attachMemory('${entry.name}', { memory: { reason: 'one pod' } })). With several pods, attach a shared store: DelayedRecords.create('${entry.name}').configure({ store: 'main' }).attach() of @leyyo/delayed-records.`,
        },
      );
    }
    developerWarnings.warn(
      'leyyo.delayed.memory.exception',
      `The store ${entry.name} of delayed jobs keeps its jobs in memory in ${environment}`,
      {
        store: entry.name,
        environment,
        reason,
        hint: 'The reason is taken as given and cannot be checked. A memory store loses its jobs when the pod dies and runs them in that pod only.',
      },
    );
    entry.isChecked = true;
  }

  private _durableStores(): DelayedStore[] {
    return [...this._stores.values()].filter((i) => !i.isMemory).map((i) => i.store);
  }
}

/** The delayed jobs of the process: `delayedJobs.schedule(InvoiceReminderJob, { ... })`. */
export const delayedJobs: DelayedJobs = new DelayedJobsImpl();

// The step `delayed` of `leyyo run core.schema`, the one deploy step of every package's schema.
schemaSteps.add({
  name: 'delayed',
  plan: () => delayedJobs.planSchema(),
  apply: () => delayedJobs.applySchema(),
});

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.delayed.delayedJobs', () => {
  delayedJobs.$testReset();
});
