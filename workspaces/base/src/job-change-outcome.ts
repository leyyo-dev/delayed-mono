// leyyo-define:literal
const ITEMS = ['done', 'running', 'missing'] as const;
/**
 * What a store did with a cancel or a new time: done, refused because the job started (its claim
 * holds), or nothing because there is no such job.
 */
export type JobChangeOutcome = (typeof ITEMS)[number];
/** Every value of `JobChangeOutcome`. */
export const JobChangeOutcomeItems: readonly [JobChangeOutcome, ...JobChangeOutcome[]] = ITEMS;
