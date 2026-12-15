import type { DelayedIsolation } from '@leyyo/delayed';
import { entityContext } from '@leyyo/entity';

/**
 * The isolation of delayed jobs from `entityContext` of `@leyyo/entity`:
 * `delayedJobs.useIsolation(entityJobIsolation)`. A job keeps the isolation values of the call that
 * schedules it and runs in them (`entityContext.runIn`), so a job of a tenant never reads or
 * writes as no tenant or as another one.
 */
class EntityJobIsolation implements DelayedIsolation {
  /** The isolation values of the active call (`entityContext.isolationValues()`). */
  capture(): Readonly<Record<string, string>> | undefined {
    return entityContext.isolationValues();
  }

  runIn<T>(isolation: Readonly<Record<string, string>>, work: () => Promise<T>): Promise<T> {
    return entityContext.runIn(isolation, work);
  }
}

/** The isolation of delayed jobs, read from and given back to `entityContext`. */
export const entityJobIsolation: DelayedIsolation = new EntityJobIsolation();
