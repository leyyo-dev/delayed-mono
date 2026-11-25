import { drainNeeds, Injectable, OnDrain, OnReady } from '@leyyo/core';
import { delayedJobs } from './delayed-jobs.ts';

/** How long the drain waits for the running jobs, at most. */
const DRAIN_MS = 60_000;

/**
 * Puts delayed jobs into the lifecycle: the runner starts when the application gets ready and
 * stops when it drains, after its running jobs end. Without a store and without a job class it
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
