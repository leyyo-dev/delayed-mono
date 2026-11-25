// leyyo-define:literal
const ITEMS = ['added', 'kept', 'replaced'] as const;
/** What `schedule` did: added a new job, kept the waiting one of its key, or replaced it. */
export type AddOutcome = (typeof ITEMS)[number];
/** Every value of `AddOutcome`. */
export const AddOutcomeItems: readonly [AddOutcome, ...AddOutcome[]] = ITEMS;
