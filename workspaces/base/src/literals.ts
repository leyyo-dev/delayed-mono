import { defineLiteral } from '@leyyo/core';
import { AddOutcomeItems } from './add-outcome.ts';
import { JobChangeOutcomeItems } from './job-change-outcome.ts';
import { DelayedJobOutcomeItems } from './delayed-job-outcome.ts';
import { ExistsPolicyItems } from './exists-policy.ts';
import { FQN } from './leyyo/namespace.ts';

// The FQNs of the literal lists: their texts are under them (`assets/i18n`).
defineLiteral(DelayedJobOutcomeItems, FQN.of('DelayedJobOutcome'));
defineLiteral(ExistsPolicyItems, FQN.of('ExistsPolicy'));
defineLiteral(JobChangeOutcomeItems, FQN.of('JobChangeOutcome'));
defineLiteral(AddOutcomeItems, FQN.of('AddOutcome'));
