import { defineConfig } from 'vitest/config';

// Used by both `npm test` and `npx vitest run` (the GitHub pipeline), so they behave the same.
// globalSetup builds the migrated test database once per run; every database test loads that copy (pglite.mjs).
export default defineConfig({
  test: {
    globalSetup: ['./test/snapshot-setup.mjs'],
    testTimeout: 240000,
    hookTimeout: 240000,
    fileParallelism: false,
    maxWorkers: 1,
  },
});
