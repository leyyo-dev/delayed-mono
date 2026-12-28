import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';

/** The delayed job started (a pod holds its claim), so its time cannot change any more. */
@ErrorDef(FQN, { message: 'Delayed job {{id}} is running and cannot be changed' })
export class DelayedJobRunningError extends ConflictError {}
