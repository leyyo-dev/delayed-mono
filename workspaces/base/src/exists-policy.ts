// leyyo-define:literal
const ITEMS = ['keep', 'replace'] as const;
/**
 * What `schedule` does when a job with the same key waits: keeps it as it is, or replaces its
 * time and data. A job that started is always kept.
 */
export type ExistsPolicy = (typeof ITEMS)[number];
/** Every value of `ExistsPolicy`. */
export const ExistsPolicyItems: readonly [ExistsPolicy, ...ExistsPolicy[]] = ITEMS;
