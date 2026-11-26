import { BaseDelayedJob, type DelayedJobContext } from '@leyyo/delayed';
import { recordTies, type TiedJobData } from './record-ties.ts';

/**
 * Base of a delayed job tied to records of `@leyyo/entity`: right before it runs, its records are
 * read from their store, and the job is skipped for good when they are gone, in the trash or moved
 * on (`TiedJobData.skipWhen`); the hooks of `@leyyo/delayed` hear `skipped` with the reason.
 * ```ts
 * @DelayedJob()
 * class InvoiceReminderJob extends EntityDelayedJob<{ invoiceId: string } & TiedJobData> {
 *   override async run(ctx: DelayedJobContext<{ invoiceId: string } & TiedJobData>) { ... }
 * }
 * ```
 * A job that has checks of its own overrides `findSkipReason` and calls `super.findSkipReason(ctx)`.
 */
export class EntityDelayedJob<D extends TiedJobData = TiedJobData> extends BaseDelayedJob<D> {
  /**
   * Reads the job's records from their store and gives the reason to skip it
   * (`RecordSkipReason`), or `undefined` when it runs (`recordTies.check`).
   */
  /** The references of its records, so `RecordRemovedCanceller` cancels it once one is removed. */
  override refsOf(data: D): readonly string[] {
    return data.records.map((i) => recordTies.refOf(i));
  }

  /**
   *
   */
  override findSkipReason(ctx: DelayedJobContext<D>): Promise<string | undefined> {
    return recordTies.check(ctx.data);
  }
}
