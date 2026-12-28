import { ErrorDef, NotFoundError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';

/** No delayed job waits under the id: it ran, was cancelled, or never was. */
@ErrorDef(FQN, { message: 'Delayed job {{id}} was not found' })
export class DelayedJobNotFoundError extends NotFoundError {}
