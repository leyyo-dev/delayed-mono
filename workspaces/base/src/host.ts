import {
  containerOf,
  drainNeeds,
  type HookCall,
  Injectable,
  OnBootstrap,
  OnDrain,
  OnServe,
  OnShutdown,
  scheduledRounds,
  settings,
} from '@leyyo/core';
import { delayedJobs } from './delayed-jobs.ts';
import { DelayedSettings } from './delayed.settings.ts';

/**
 * The budget of the drain hook: within the default force exit of the shutdown
 * (`INFRA_FORCE_EXIT_AFTER_MS`, 10 s). It need not cover a whole claim (`leaseMs`): the stop aborts
 * `ctx.signal`, and a job that did not end in time is claimed again by another pod once its claim
 * ends (delivery is at least once).
 */
const DRAIN_MS = 5_000;
/** The most the stop keeps back of the hook's budget, so the hook ends before its budget does. */
const STOP_MARGIN_MS = 1_000;

// Older Core versions still omit the startup completion predicate.
type DelayedHookCall = HookCall & { readonly isStartupComplete?: () => boolean };

/** The name of the round of delayed jobs in `scheduledRounds` of `@leyyo/core`. */
const ROUND = 'leyyo.delayed';

/**
 * Puts delayed jobs into the lifecycle: the runner prepares during startup, begins claiming after
 * startup succeeds and stops when the application drains: it aborts the running jobs' signals and
 * waits for them within the hook's budget (less a tenth, at most 1 s), with no limit on a direct
 * `stop()`. Without
 * a store and without a job class it starts nothing; a `main` that comes after that (attached while
 * the application runs, or the memory one a first use makes) is opened and its runner started then,
 * with the same drain budget, and stopped at the drain. It also puts the runner into the "scheduled"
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
  private static _canTick: (() => boolean) | undefined;
  private _needsStop = false;
  /** Whether `start` ran and the drain has not: a `main` attached meanwhile has a runner to stop. */
  private _isServed = false;

  /** Adds the round of delayed jobs to `scheduledRounds`, once. */
  @OnBootstrap()
  schedule(): void {
    // Asked of the rounds, not kept here: a test may reset the rounds of core in between.
    if (!scheduledRounds.names.includes(ROUND)) {
      DelayedHost._removeRound = scheduledRounds.add(ROUND, async (t) => {
        if (!DelayedHost._canTick?.() || settings.get(DelayedSettings).isTimed) {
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
  @OnServe()
  async start(call?: DelayedHookCall): Promise<void> {
    const isStartupComplete = call?.isStartupComplete;
    await delayedJobs.start({
      isStartupComplete,
      signal: call?.signal,
      container: containerOf(this),
      // The force exit of the shutdown must cover the drain; the shutdown package warns when not.
      // Stated when a runner starts, now or for a `main` that comes later, never without one: an
      // application that keeps no delayed job asks for no drain time.
      onStarted: () => {
        drainNeeds.need('delayed', DRAIN_MS);
      },
    });
    // Read after the start: it attaches a memory `main` when job classes have no store.
    this._needsStop = delayedJobs.isConfigured;
    call?.signal.throwIfAborted();
    const isEarly = this._needsStop;
    // A `main` attached after this hook starts the runner then (record-39): the tick asks it.
    DelayedHost._canTick = () =>
      (isEarly || delayedJobs.isStarted) && (isStartupComplete?.() ?? true);
    this._isServed = true;
  }

  /** Stops the runner and waits for the running jobs. */
  @OnDrain({ timeoutMs: DRAIN_MS })
  async stop(call?: HookCall): Promise<void> {
    // The runner of a `main` that came after the start is stopped too, and a start that found
    // nothing is forgotten: a `main` that comes after the drain starts no runner nobody would
    // stop. Before `start` ran there is nothing to stop.
    if (!this._needsStop && !this._isServed) {
      DelayedHost._canTick = undefined;
      return;
    }
    this._isServed = false;
    this._needsStop = false;
    DelayedHost._canTick = undefined;
    await delayedJobs.stop(this._waitOf(call));
  }

  /**
   * How long the stop waits for the running jobs: the hook's budget less a margin (a tenth of it,
   * at most 1 s) so the hook ends in time; without a budget (a direct call, or `0`) no limit.
   */
  private _waitOf(call: HookCall | undefined): number | undefined {
    if (call === undefined || !(call.timeoutMs > 0)) {
      return undefined;
    }
    return Math.max(1, call.timeoutMs - Math.min(STOP_MARGIN_MS, Math.ceil(call.timeoutMs / 10)));
  }

  /** Stops the prepared runner when startup fails and the drain stage is skipped. */
  @OnShutdown({ timeoutMs: DRAIN_MS })
  async rollback(call?: HookCall): Promise<void> {
    await this.stop(call);
  }

  /** Removes the round of delayed jobs from `scheduledRounds`. */
  @OnShutdown()
  unschedule(): void {
    DelayedHost._removeRound?.();
    DelayedHost._removeRound = undefined;
  }
}
