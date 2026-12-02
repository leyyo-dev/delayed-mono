import { DeveloperError } from '@leyyo/core';
import type { DelayedIsolation } from '@leyyo/delayed';
import { entityContext, repositories } from '@leyyo/entity';

/**
 * The isolation of delayed jobs from `entityContext` of `@leyyo/entity`:
 * `delayedJobs.useIsolation(entityJobIsolation)`. A job keeps the isolation values of the call that
 * schedules it and runs in them (`entityContext.runIn`), so a job of a tenant never reads or
 * writes as no tenant or as another one.
 */
class EntityJobIsolation implements DelayedIsolation {
  /**
   * The isolation values of the active call: one per isolation name of the repositories of the
   * process (`definition.isolation`), as `entityContext.isolation` answers it; a name nothing
   * reads, or that has no value in the call, is left out. `undefined` without any.
   */
  capture(): Readonly<Record<string, string>> | undefined {
    const names = new Set(repositories.list().flatMap((r) => r.definition.isolation));
    const values: Record<string, string> = {};
    for (const name of names) {
      const value = this._valueOf(name);
      if (value !== undefined && value !== '') {
        values[name] = value;
      }
    }
    return Object.keys(values).length === 0 ? undefined : values;
  }

  runIn<T>(isolation: Readonly<Record<string, string>>, work: () => Promise<T>): Promise<T> {
    return entityContext.runIn(isolation, work);
  }

  /** The value of one isolation in the call; `undefined` when nothing reads it. */
  private _valueOf(name: string): string | undefined {
    try {
      return entityContext.isolation(name);
    } catch (e) {
      if (e instanceof DeveloperError && e.code === 'leyyo.entity.no-isolation-reader') {
        return undefined;
      }
      throw e;
    }
  }
}

/** The isolation of delayed jobs, read from and given back to `entityContext`. */
export const entityJobIsolation: DelayedIsolation = new EntityJobIsolation();
