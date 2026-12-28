// The shared tests of the delayed packages. They need Vitest, so they live in this test-only
// package (a dev dependency); the fakes that need no Vitest stay in `@leyyo/delayed/testing`.
import './leyyo/guard.ts';

export { delayedStoreSuite } from './suite.ts';
