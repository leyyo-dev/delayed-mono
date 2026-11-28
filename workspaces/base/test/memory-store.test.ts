import { memoryDelayedStore } from '@leyyo/delayed/testing';
import { delayedStoreSuite } from '@leyyo/delayed-testing';

delayedStoreSuite('memory', () => Promise.resolve(memoryDelayedStore()));
