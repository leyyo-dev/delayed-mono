import { memoryDelayedStore } from '@leyyo/delayed/testing';
import { delayedStoreSuite } from '@leyyo/delayed/testing/suite';

delayedStoreSuite('memory', () => Promise.resolve(memoryDelayedStore()));
