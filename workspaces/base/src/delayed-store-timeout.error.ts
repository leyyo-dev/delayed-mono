import { ErrorDef, ServiceUnavailableError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';

/**
 * The store of the delayed jobs did not answer a call within `DelayedSettings.storeTimeoutMs`, e.g.
 * on a connection that broke without a word. Whether the store did the work is not known.
 */
@ErrorDef(FQN, {
  message: 'The store {{store}} of the delayed jobs did not answer {{op}} in {{timeoutMs}} ms',
})
export class DelayedStoreTimeoutError extends ServiceUnavailableError {}
