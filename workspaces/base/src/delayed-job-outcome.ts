// leyyo-define:literal
const ITEMS = ['ran', 'skipped', 'failed', 'parked', 'cancelled'] as const;
/**
 * How a try of a delayed job ended: it ran, its checks skipped it, it failed and will be tried
 * again, it failed its last try and was parked, or it was cancelled before it started.
 */
export type DelayedJobOutcome = (typeof ITEMS)[number];
/** Every value of `DelayedJobOutcome`. */
export const DelayedJobOutcomeItems: readonly [DelayedJobOutcome, ...DelayedJobOutcome[]] = ITEMS;
