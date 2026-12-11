import { DeveloperError } from '@leyyo/core';
import { delayedJobs, type DelayedStore } from '@leyyo/delayed';
import { recordsDelayedStore, type RecordsDelayedStoreOptions } from './records-delayed-store.ts';

/** Where the delayed jobs of a name wait on the system records of `@leyyo/record`. */
export interface DelayedRecordsOptions extends Omit<RecordsDelayedStoreOptions, 'store'> {
  /** The record store the records live in, by name (`recordStores.get(store)`). */
  readonly store: string;
}

/**
 * The setup of the store of delayed jobs on the system records of `@leyyo/record`:
 * `DelayedRecords.create().configure({ store: 'main' }).attach()`; then `delayedJobs.schedule(...)`
 * keeps its jobs in the collections `delayed.jobs` and `delayed.job_refs` of that record store.
 */
export class DelayedRecords {
  private _options: DelayedRecordsOptions | undefined;

  private constructor(private readonly _name: string) {}

  /** Starts the setup of the store of a name (`main` by default; the runner reads `main`). */
  static create(name = 'main'): DelayedRecords {
    return new DelayedRecords(name);
  }

  /**
   * Names the record store and the tuning of the collections.
   * @throws {DeveloperError} `leyyo.delayed.records.configured` when called twice.
   */
  configure(options: DelayedRecordsOptions): this {
    if (this._options !== undefined) {
      throw new DeveloperError(
        'leyyo.delayed.records.configured',
        `The store ${this._name} of delayed jobs is configured`,
        {
          store: this._name,
          fix: 'Call configure once per setup.',
        },
      );
    }
    this._options = options;
    return this;
  }

  /**
   * Adds the store to `delayedJobs`; it opens with the application (its record store is found
   * then, so `@leyyo/record` is asked for the store only at the first use).
   * @throws {DeveloperError} `leyyo.delayed.records.not-configured` without `configure`, and the
   * errors of `delayedJobs.attach`.
   */
  attach(): DelayedStore {
    const options = this._options;
    if (options === undefined) {
      throw new DeveloperError(
        'leyyo.delayed.records.not-configured',
        `The store ${this._name} of delayed jobs names no record store`,
        {
          store: this._name,
          fix: `DelayedRecords.create('${this._name}').configure({ store: 'main' }).attach()`,
        },
      );
    }
    const { store, clockRefreshMs, shouldCreateCollections } = options;
    return delayedJobs.attach(
      this._name,
      recordsDelayedStore({
        store,
        ...(clockRefreshMs === undefined ? {} : { clockRefreshMs }),
        ...(shouldCreateCollections === undefined ? {} : { shouldCreateCollections }),
      }),
    );
  }
}
