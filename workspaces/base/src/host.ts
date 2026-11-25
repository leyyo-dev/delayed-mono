import { drainNeeds, Injectable, OnDrain, OnReady } from '@leyyo/core';
import { delayedJobs } from './delayed-jobs.ts';

/**
 * How long the drain waits for the running jobs, at most: within the default force exit of the
 * shutdown (`INFRA_FORCE_EXIT_AFTER_MS`, 10 s). It need not cover a whole claim (`leaseMs`): the
 * stop aborts `ctx.signal`, and a job that did not end in time is claimed again by another pod
 * once its claim ends (delivery is at least once).
 */
const DRAIN_MS = 5_000;

/**
 * Puts delayed jobs into the lifecycle: the runner starts when the application gets ready and
 * stops when it drains: it aborts the running jobs' signals and waits for them at most 5 s. Without a store and without a job class it
 * starts nothing.
 */
@Injectable()
export class DelayedHost {
  /** Opens the store and starts the runner. */
  @OnReady()
  async start(): Promise<void> {
    if (delayedJobs.isConfigured) {
      // The force exit of the shutdown must cover the drain; the shutdown package warns when not.
      drainNeeds.need('delayed', DRAIN_MS);
    }
    await delayedJobs.start();
  }

  /** Stops the runner and waits for the running jobs. */
  @OnDrain({ timeoutMs: DRAIN_MS })
  async stop(): Promise<void> {
    await delayedJobs.stop();
  }
}
