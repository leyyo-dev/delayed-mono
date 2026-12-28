import {
  builtin,
  defineEndpoint,
  defineHost,
  DeveloperError,
  Input,
  RawOutput,
  stereotypes,
} from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';

/** Options of `@DelayedJob`: the job's declaration in code. */
export interface DelayedJobOptions {
  /**
   * The tries of a job before it is parked, at least 1; `DelayedSettings.maxAttempts` (10) when
   * missing.
   */
  readonly maxAttempts?: number;
  /** For people only (logs, reports); nothing depends on it. */
  readonly description?: string;
}

/** What a delayed job's `run` and `findSkipReason` get. */
export interface DelayedJobContext<D = unknown> {
  /** The job's identity: its class's FQN. */
  readonly job: string;
  /** The id of the delayed job; the idempotency key of its work, the same on every try. */
  readonly jobId: string;
  /** The key it was scheduled with, if any. */
  readonly key: string | undefined;
  /** The try, 1 for the first one. */
  readonly attempt: number;
  /** When it was due. */
  readonly runAt: Date;
  /** Its data, as JSON gives it back. */
  readonly data: D;
  /**
   * The isolation values (the tenant) of the call that scheduled it, which the job runs in
   * (`delayedJobs.useIsolation`); missing for none.
   */
  readonly isolation?: Readonly<Record<string, string>>;
  /**
   * Aborted when the try runs longer than it may (`DelayedSettings.jobTimeoutMs`), and when this
   * pod loses the job's claim or stops; long work checks it.
   */
  readonly signal: AbortSignal;
}

declare module '@leyyo/core' {
  interface StereotypeMap {
    /** A class of `@DelayedJob`: a job run once at a time, in an `event` context. */
    'delayed-job': true;
  }
}

// The registry is global: a module reloaded in a test finds the stereotype already there.
if (!stereotypes.has('delayed-job')) {
  stereotypes.define('delayed-job', {
    description: 'A job run once at a time',
    suffix: 'job',
    overrides: ['service', 'host'],
  });
}

/** The host decorator of delayed jobs. */
export const delayedJobDef = builtin(FQN.of('DelayedJob'), () =>
  defineHost<DelayedJobOptions | undefined>({
    fqn: FQN.of('DelayedJob'),
    context: 'delayed',
    stereotype: 'delayed-job',
    validate: (options) => {
      const maxAttempts = options?.maxAttempts;
      if (maxAttempts !== undefined && (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1)) {
        throw new DeveloperError('leyyo.delayed.invalid-job', 'maxAttempts is a positive integer', {
          option: 'maxAttempts',
          value: maxAttempts,
          hint: 'maxAttempts is how many tries a job gets before it is parked; at least 1.',
          fix: 'Give a positive integer: @DelayedJob({ maxAttempts: 5 }), or leave it out for the setting.',
        });
      }
    },
  }),
);

/** The endpoint of a job's work: `run` of `BaseDelayedJob`. */
const runDef = builtin(FQN.of('Run'), () =>
  defineEndpoint({ fqn: FQN.of('Run'), context: 'delayed' }),
);

/** The endpoint of a job's check before its work: `findSkipReason` of `BaseDelayedJob`. */
const checkDef = builtin(FQN.of('Check'), () =>
  defineEndpoint({ fqn: FQN.of('Check'), context: 'delayed' }),
);

/**
 * A delayed job: a class that extends `BaseDelayedJob` and runs once at the time it is scheduled
 * for, in an `event` context. Jobs are injectable.
 * ```ts
 * @DelayedJob({ maxAttempts: 5 })
 * export class InvoiceReminderJob extends BaseDelayedJob<{ invoiceId: string }> { ... }
 * ```
 */
export const DelayedJob = delayedJobDef.factory((options?: DelayedJobOptions) =>
  delayedJobDef.decorate(options),
);

/** Base of every delayed job; `D` is its data. A job is known by its class's FQN. */
export class BaseDelayedJob<D = unknown> {
  /**
   * The job's work; every job writes it. It may run more than once (a pod that died while it ran),
   * so it uses `ctx.jobId` as its idempotency key.
   * @throws {DeveloperError} `leyyo.delayed.run-not-written` when the job does not.
   */
  // The input is the job's `DelayedJobContext`, built by the engine from the stored job; the
  // result is not kept. Every job that overrides `run` takes both from here.
  @runDef.decorate()
  @Input('unknown')
  @RawOutput()
  run(ctx: DelayedJobContext<D>): Promise<void> {
    throw new DeveloperError(
      'leyyo.delayed.run-not-written',
      `${this.constructor.name} does not write run(ctx)`,
      {
        target: this.constructor.name,
        job: ctx.job,
        hint: "BaseDelayedJob.run is the job's work; the base has none, so every job overrides it.",
        fix: `class ${this.constructor.name} extends BaseDelayedJob {\n  override async run(ctx: DelayedJobContext) { ... }\n}`,
      },
    );
  }

  /**
   * The references of the records the job is tied to, kept with the job so the jobs of a removed
   * record can be cancelled at once (`delayedJobs.cancelByRef`); none by default. Called on the
   * prototype when the job is scheduled, so it reads only `data`.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the base ties to no record; it takes the data so that every override can
  refsOf(_data: D): readonly string[] {
    return [];
  }

  /**
   * Asked right before `run`, after the job was claimed: a reason skips the job for good (it is
   * removed and its hooks hear `skipped` with the reason); `undefined` runs it. A job whose record
   * is gone or moved on says so here. Runs nothing by default.
   */
  @checkDef.decorate()
  @Input('unknown')
  @RawOutput()
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the base skips nothing; it takes the context so that every override can
  findSkipReason(_ctx: DelayedJobContext<D>): Promise<string | undefined> {
    return Promise.resolve(undefined);
  }
}
