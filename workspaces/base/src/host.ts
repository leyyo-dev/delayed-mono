import {
  drainNeeds,
  Injectable,
  OnBootstrap,
  OnDrain,
  OnReady,
  OnShutdown,
  scheduledRounds,
  settings,
} from '@leyyo/core';
import { delayedJobs } from './delayed-jobs.ts';
import { DelayedSettings } from './delayed.settings.ts';

/**
 * How long the drain waits for the running jobs, at most: within the default force exit of the
 * shutdown (`INFRA_FORCE_EXIT_AFTER_MS`, 10 s). It need not cover a whole claim (`leaseMs`): the
 * stop aborts `ctx.signal`, and a job that did not end in time is claimed again by another pod
 * once its claim ends (delivery is at least once).
 */
const DRAIN_MS = 5_000;

/** The name of the round of delayed jobs in `scheduledRounds` of `@leyyo/core`. */
const ROUND = 'leyyo.delayed';

/**
 * Puts delayed jobs into the lifecycle: the runner starts when the application gets ready and
 * stops when it drains: it aborts the running jobs' signals and waits for them at most 5 s. Without
 * a store and without a job class it starts nothing. It also puts the runner into the "scheduled"
 * entry point of `@leyyo/core`: the round `leyyo.delayed` of `scheduledRounds`, added at bootstrap
 * and removed at shutdown, runs `delayedJobs.tick({ deadline })` at every tick of a platform cron
 * when the runner keeps no timer of its own (`DelayedSettings.isTimed: false`), from the start
 * until the drain.
 */
@Injectable()
export class DelayedHost {
  /** Removes the round added at bootstrap; a no-op once the rounds of core were reset. */
  private static _removeRound: (() => void) | undefined;
  /** Whether the runner started and has not begun to drain: a tick runs jobs only then. */
  private static _isRunning = false;

  /** Adds the round of delayed jobs to `scheduledRounds`, once. */
  @OnBootstrap()
  schedule(): void {
    // Asked of the rounds, not kept here: a test may reset the rounds of core in between.
    if (!scheduledRounds.names.includes(ROUND)) {
      DelayedHost._removeRound = scheduledRounds.add(ROUND, async (t) => {
        if (!DelayedHost._isRunning || settings.get(DelayedSettings).isTimed) {
          // Before the start, during the drain, or when the runner's own timer runs the rounds.
          return;
        }
        // The claims use the time the round runs, not the planned time of the tick: a job due
        // between the two is run now instead of at the next tick.
        await delayedJobs.tick(t.deadline === undefined ? {} : { deadline: t.deadline });
      });
    }
  }

  /** Opens the store and starts the runner. */
  @OnReady()
  async start(): Promise<void> {
    if (delayedJobs.isConfigured) {
      // The force exit of the shutdown must cover the drain; the shutdown package warns when not.
      drainNeeds.need('delayed', DRAIN_MS);
    }
    await delayedJobs.start();
    DelayedHost._isRunning = delayedJobs.isConfigured;
  }

  /** Stops the runner and waits for the running jobs. */
  @OnDrain({ timeoutMs: DRAIN_MS })
  async stop(): Promise<void> {
    DelayedHost._isRunning = false;
    await delayedJobs.stop();
  }

  /** Removes the round of delayed jobs from `scheduledRounds`. */
  @OnShutdown()
  unschedule(): void {
    DelayedHost._removeRound?.();
    DelayedHost._removeRound = undefined;
  }
}
