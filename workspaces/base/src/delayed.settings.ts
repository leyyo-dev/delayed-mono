import { Field, Settings } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';

/**
 * How the runner of delayed jobs works; changeable while it runs:
 * `{ "leyyo.delayed.DelayedSettings": { "batchSize": 50 } }`.
 */
@Settings(FQN)
export class DelayedSettings {
  /**
   * Whether the runner keeps a timer of its own in the process (`true`, the default). `false` on a
   * platform without a long-running process (a function, an edge isolate): its scheduled trigger
   * calls `delayedJobs.tick(...)` instead.
   */
  @Field('boolean')
  isTimed = true;
  /** The wait between two rounds that found less than a batch, in milliseconds. */
  @Field('leyyo.core.Integer')
  intervalMs = 1000;
  /** The jobs one round claims, at least 1. */
  @Field('leyyo.core.Integer')
  batchSize = 100;
  /** The jobs one pod runs at the same time, at least 1. */
  @Field('leyyo.core.Integer')
  concurrency = 10;
  /**
   * How long a claim holds, in milliseconds; it is held again every third of it while the job
   * runs. A pod that died holds its jobs until their claims end; then another pod runs them again.
   */
  @Field('leyyo.core.Integer')
  leaseMs = 60_000;
  /**
   * The longest a try of a job may run, its check included, in milliseconds; `0` for no limit. A
   * try past it fails with `HandlerTimeoutError`: its `ctx.signal` and its outgoing calls are
   * aborted, and it is tried again. A longer `@Timeout` of the job wins.
   */
  @Field('leyyo.core.Integer')
  jobTimeoutMs = 900_000;
  /** The tries of a job before it is parked, at least 1; a job's own `maxAttempts` wins. */
  @Field('leyyo.core.Integer')
  maxAttempts = 10;
  /**
   * The wait before a failed job is tried again, in milliseconds; it doubles with every failure,
   * up to 5 minutes.
   */
  @Field('leyyo.core.Integer')
  retryMs = 1000;
  /**
   * The longest a call of the store may take, in milliseconds; `0` for no limit. A call past it
   * fails with `DelayedStoreTimeoutError` and the runner goes on with its next round. Keep it well
   * under `leaseMs`, so a claim whose renewal hangs is still renewed in time.
   */
  @Field('leyyo.core.Integer')
  storeTimeoutMs = 15_000;
}
