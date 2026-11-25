// leyyo-define:literal
const ITEMS = [
  'record-removed',
  'record-trashed',
  'record-changed',
  'record-moved-on',
  'records-gone',
] as const;
/**
 * Why a job tied to records was skipped: a record was removed for good, is in the trash, was
 * written since (its revision is not the one expected) or its field left the expected values; or,
 * with `skipWhen: 'all'`, none of its records is as expected (`records-gone`).
 */
export type RecordSkipReason = (typeof ITEMS)[number];
/** Every value of `RecordSkipReason`. */
export const RecordSkipReasonItems: readonly [RecordSkipReason, ...RecordSkipReason[]] = ITEMS;
