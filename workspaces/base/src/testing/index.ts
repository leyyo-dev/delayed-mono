// No Vitest here: the shared store suite is in `@leyyo/delayed/testing/suite`, so a script or an
// application's test kit can take the memory store without loading a second Vitest.
export { memoryDelayedStore } from './memory.ts';
