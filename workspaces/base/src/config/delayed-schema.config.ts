import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** Whether the schema of delayed jobs is made when the application starts (`DELAYED_SCHEMA_*`). */
@Config(FQN, { prefix: 'DELAYED_SCHEMA', onDemand: true })
export class DelayedSchemaConfig {
  /**
   * `DELAYED_SCHEMA_ON_START`: makes the table or collection of the store at the start, for delayed
   * jobs alone; without it `SCHEMA_ON_START` of `@leyyo/core` decides for every package
   * (`schemaSteps.isOnStart`): on by default in `development` and `test`, off in `staging` and
   * `production`, where the deploy step `leyyo run core.schema` makes it (its step `delayed`).
   */
  @Field('boolean | undefined')
  onStart?: boolean;
}
