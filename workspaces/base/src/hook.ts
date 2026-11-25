import type { DelayedJobOutcome } from './delayed-job-outcome.ts';
import type { DelayedJobError } from './store.ts';

/** A try of a delayed job ended. */
export interface DelayedJobFinished {
  /** The job's identity: its class's FQN. */
  readonly job: string;
  readonly jobId: string;
  readonly key?: string;
  readonly outcome: DelayedJobOutcome;
  /** Why it was skipped (`skipped`). */
  readonly reason?: string;
  /** The try, 1 for the first one. */
  readonly attempt: number;
  /** When it was due, ISO 8601 in UTC. */
  readonly runAt: string;
  /** When the try ended, ISO 8601 in UTC. */
  readonly at: string;
  /** The error of a `failed` or `parked` try. */
  readonly error?: DelayedJobError;
}

/**
 * The hook of delayed jobs, attached with `delayedJobs.hook(...)`: told when a try of a job ends,
 * also when it was skipped, with the reason.
 */
export interface DelayedJobHook {
  finished?(event: DelayedJobFinished): void | Promise<void>;
}
