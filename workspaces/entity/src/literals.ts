import { defineLiteral } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { RecordSkipReasonItems } from './record-skip-reason.ts';
import { SkipWhenItems } from './skip-when.ts';

// The FQNs of the literal lists: their texts are under them (`assets/i18n`).
defineLiteral(SkipWhenItems, FQN.of('SkipWhen'));
defineLiteral(RecordSkipReasonItems, FQN.of('RecordSkipReason'));
