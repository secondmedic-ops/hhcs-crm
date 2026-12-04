import { defineConfig } from 'vitest/config';

// The same settings as `npm test`, so `npx vitest run` (the GitHub pipeline) behaves the same:
// every file builds a database from all migrations, which takes longer than vitest's 5 s default.
export default defineConfig({
  test: {
    testTimeout: 120000,
    hookTimeout: 120000,
    fileParallelism: false,
  },
});
