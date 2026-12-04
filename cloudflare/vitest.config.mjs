import { defineConfig } from 'vitest/config';

// Used by both `npm test` and `npx vitest run` (the GitHub pipeline), so they behave the same.
// globalSetup builds the migrated test database once per run; every database test loads that copy (pglite.mjs).
export default defineConfig({
  test: {
    globalSetup: ['./test/snapshot-setup.mjs'],
    testTimeout: 120000,
    hookTimeout: 120000,
    fileParallelism: true,
    maxWorkers: 4,
  },
});
