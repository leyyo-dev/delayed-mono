/**
 * How the isolation (the tenant) of the call that schedules a job is read and given back to the
 * job: a job runs in a round of the runner, where no call carries the tenant.
 * `delayedJobs.useIsolation(entityJobIsolation)` of `@leyyo/delayed-entity` answers it from
 * `entityContext`.
 */
export interface DelayedIsolation {
  /**
   * The isolation values of the active call (`{ tenant: 'acme' }`), kept with a job when it is
   * scheduled; `undefined` or `{}` for none.
   */
  capture(): Readonly<Record<string, string>> | undefined;
  /** Runs `work` in isolation values: the values a job reads and writes in. */
  runIn<T>(isolation: Readonly<Record<string, string>>, work: () => Promise<T>): Promise<T>;
}

/** The key of the data a store keeps for a job with isolation values (`JobIsolation.wrap`). */
const WRAPPER = 'leyyoIsolated';

/** A job's data as `delayedJobs` gives it out: the data, and the isolation kept with it. */
interface UnwrappedData {
  readonly data: unknown;
  readonly isolation: Readonly<Record<string, string>> | undefined;
}

/**
 * The isolation of the delayed jobs. The values ride in the data a store keeps
 * (`{ leyyoIsolated: { isolation, data } }`), so every store keeps them without a column of its
 * own and a job scheduled before keeps its plain data.
 * @internal
 */
export interface JobIsolation {
  /** Attaches how the isolation is read and given back. */
  use(isolation: DelayedIsolation): void;
  /** Whether one was attached. */
  readonly isAttached: boolean;
  /** The isolation values of the active call; `undefined` without any or without one attached. */
  capture(): Readonly<Record<string, string>> | undefined;
  /**
   * The data a store keeps: wrapped with the isolation values, else as it is. Data that itself
   * looks wrapped is wrapped without values, so it is never taken for a tenant's.
   */
  wrap(data: unknown, isolation: Readonly<Record<string, string>> | undefined): unknown;
  /** The data and the isolation values of the data a store kept. */
  unwrap(kept: unknown): UnwrappedData;
  /** The isolation values as one text, the names sorted; `''` for none. */
  keyOf(isolation: Readonly<Record<string, string>> | undefined): string;
  /** Runs `work` in the isolation values; as it is without any. */
  run<T>(
    isolation: Readonly<Record<string, string>> | undefined,
    work: () => Promise<T>,
  ): Promise<T>;
  /** Forgets the attached isolation. Only for tests. */
  $testReset(): void;
}

class JobIsolationImpl implements JobIsolation {
  private _isolation: DelayedIsolation | undefined;

  get isAttached(): boolean {
    return this._isolation !== undefined;
  }

  use(isolation: DelayedIsolation): void {
    this._isolation = isolation;
  }

  capture(): Readonly<Record<string, string>> | undefined {
    const values = this._isolation?.capture();
    return values === undefined || Object.keys(values).length === 0 ? undefined : { ...values };
  }

  wrap(data: unknown, isolation: Readonly<Record<string, string>> | undefined): unknown {
    return isolation === undefined && this._innerOf(data) === undefined
      ? data
      : { [WRAPPER]: { isolation: isolation ?? {}, data } };
  }

  unwrap(kept: unknown): UnwrappedData {
    const inner = this._innerOf(kept);
    if (inner === undefined) {
      return { data: kept, isolation: undefined };
    }
    const { data, isolation } = inner;
    return { data, isolation: Object.keys(isolation).length === 0 ? undefined : isolation };
  }

  keyOf(isolation: Readonly<Record<string, string>> | undefined): string {
    return Object.entries(isolation ?? {})
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join(';');
  }

  run<T>(
    isolation: Readonly<Record<string, string>> | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    return isolation === undefined || this._isolation === undefined
      ? work()
      : this._isolation.runIn(isolation, work);
  }

  $testReset(): void {
    this._isolation = undefined;
  }

  /** What a wrapper holds; `undefined` for data that is none. */
  private _innerOf(
    kept: unknown,
  ): { data: unknown; isolation: Readonly<Record<string, string>> } | undefined {
    const inner =
      this._isRecord(kept) && Object.keys(kept).length === 1 ? kept[WRAPPER] : undefined;
    return this._isRecord(inner) && this._isRecord(inner['isolation']) && 'data' in inner
      ? {
          data: inner['data'],
          isolation: inner['isolation'] as Readonly<Record<string, string>>,
        }
      : undefined;
  }

  private _isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
}

/** The isolation of the delayed jobs; not exported from the package. */
export const jobIsolation: JobIsolation = new JobIsolationImpl();
