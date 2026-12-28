import { ErrorDef, InternalServerError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';

/**
 * The tries of a delayed job ended without a result: each was claimed, and none wrote how it ended,
 * since the process that ran it stopped (a crash, an out-of-memory kill). Kept as the error of a job
 * parked for it.
 */
@ErrorDef(FQN, {
  message: 'Delayed job {{id}} started {{attempt}} tries that ended without a result',
})
export class DelayedJobLostError extends InternalServerError {}
