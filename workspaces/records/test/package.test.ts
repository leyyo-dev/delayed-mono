import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { packageGuard, type DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import '@leyyo/delayed-records';

describe('one copy per process', () => {
  test('[delayed-t90] the package is registered once', () => {
    assert.equal(packageGuard.has('@leyyo/delayed-records'), true);
  });

  test('[delayed-t91] importing the package again throws a duplicate-package error with its name', async () => {
    vi.resetModules();
    packageGuard.$testReset('@leyyo/core');
    const error = await testTool.rejectionOf(import('@leyyo/delayed-records'));
    assert.equal((error as DeveloperError).code, 'leyyo.core.package.duplicate');
    assert.equal((error as DeveloperError).params['packageName'], '@leyyo/delayed-records');
  });
});
