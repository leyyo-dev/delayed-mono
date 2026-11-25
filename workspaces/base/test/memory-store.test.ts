import { memoryDelayedStore, delayedStoreSuite } from '@leyyo/delayed/testing';

delayedStoreSuite('memory', () => Promise.resolve(memoryDelayedStore()));
