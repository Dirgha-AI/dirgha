import { defineConfig, mergeConfig } from 'vitest/config';
import offline from './vitest.offline.config.ts';

export default mergeConfig(offline, defineConfig({
  test: {
    pool: 'threads',
    isolate: false,
    fileParallelism: false,
    maxWorkers: 1,
    minWorkers: 1,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
}));
