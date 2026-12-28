import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The exception that lets a memory store of delayed jobs run outside `development` and `test`
 * (`DELAYED_MEMORY_*`).
 */
@Config(FQN, { prefix: 'DELAYED_MEMORY', onDemand: true })
export class DelayedMemoryConfig {
  /**
   * `DELAYED_MEMORY_REASON`: why a memory store of delayed jobs is fine in this environment (a
   * demo, a preview deploy). A memory store loses its jobs when the pod dies and runs them only in
   * that pod; without a reason it refuses to start outside `development` and `test`.
   */
  @Field('string | undefined')
  reason?: string;
}
