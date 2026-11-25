// leyyo-define:literal
const ITEMS = ['any', 'all'] as const;
/**
 * When a job tied to records is skipped: as soon as one of its records is not as it expects
 * (`any`), or only when none of them is (`all`).
 */
export type SkipWhen = (typeof ITEMS)[number];
/** Every value of `SkipWhen`. */
export const SkipWhenItems: readonly [SkipWhen, ...SkipWhen[]] = ITEMS;
