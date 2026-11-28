import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/delayed-testing', () => import('@leyyo/delayed-testing'));
