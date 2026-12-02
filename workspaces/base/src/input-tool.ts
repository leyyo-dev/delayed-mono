import { DeveloperError } from '@leyyo/core';
import { InvalidRunAtError } from './invalid-run-at.error.ts';

/** An ISO 8601 time with a zone designator at its end. */
const ZONED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** When a job is due: at a time, or after a wait from now. */
export type DelayedTime =
  | {
      /**
       * ISO 8601 with a zone (`Z` or an offset); kept in UTC.
       * @see ISO 8601
       */
      readonly runAt: string;
      readonly delayMs?: never;
    }
  | {
      /** Whole milliseconds from now, 0 or more. */
      readonly delayMs: number;
      readonly runAt?: never;
    };

/** Reads what `schedule` and `reschedule` are given. */
export interface InputTool {
  /**
   * The time of `runAt`, or of `delayMs` after `now` (the process clock when left out).
   * @throws {InvalidRunAtError} for a time that is not ISO 8601 with a zone.
   * @throws {DeveloperError} `leyyo.delayed.invalid-time`.
   */
  timeOf(when: DelayedTime, now?: Date): Date;
  /** The data as JSON gives it back, so a store and `run` see the same. */
  jsonOf(data: unknown): unknown;
}

class InputToolImpl implements InputTool {
  timeOf(when: DelayedTime, now: Date = new Date()): Date {
    // Read loosely: a caller without types may give both or none.
    const { runAt, delayMs } = when as { readonly runAt?: string; readonly delayMs?: number };
    if ((runAt === undefined) === (delayMs === undefined)) {
      throw new DeveloperError('leyyo.delayed.invalid-time', 'Give one of runAt and delayMs', {
        hint: 'A delayed job is due at a time (runAt, ISO 8601 with a zone) or after a wait from now (delayMs); never both, never none.',
        fix: "delayedJobs.schedule(Job, { runAt: '2026-11-26T09:00:00Z', data }) or { delayMs: 3 * 60 * 60 * 1000, data }",
      });
    }
    if (delayMs !== undefined) {
      if (!Number.isSafeInteger(delayMs) || delayMs < 0) {
        throw new DeveloperError(
          'leyyo.delayed.invalid-time',
          'delayMs is a whole number of 0 or more',
          {
            delayMs,
            hint: 'delayMs is the wait from now in whole milliseconds; 0 runs the job at the next round.',
            fix: 'Give a whole number of milliseconds, e.g. 3 * 60 * 60 * 1000 for 3 hours.',
          },
        );
      }
      return new Date(now.getTime() + delayMs);
    }
    const value = String(runAt);
    const time = Date.parse(value);
    if (!ZONED_TIME.test(value) || Number.isNaN(time)) {
      throw new InvalidRunAtError({ value });
    }
    return new Date(time);
  }

  jsonOf(data: unknown): unknown {
    // `undefined` (or a function) gives no text at all, whatever the types say.
    const text = JSON.stringify(data) as string | undefined;
    return text === undefined ? null : (JSON.parse(text) as unknown);
  }
}

/** Reads what `schedule` and `reschedule` are given; not exported from the package. */
export const inputTool: InputTool = new InputToolImpl();
