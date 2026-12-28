import { BadRequestError, ErrorDef } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';

/**
 * A time given to `schedule` or `reschedule` is not an ISO 8601 time with a zone (`Z` or an
 * offset); a time without one would mean another moment on every pod.
 * @see ISO 8601
 */
@ErrorDef(FQN, { message: 'runAt is not an ISO 8601 time with a zone: {{value}}' })
export class InvalidRunAtError extends BadRequestError {}
