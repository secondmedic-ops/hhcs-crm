import { defineConfig, devices } from '@playwright/test';

// Browser tests for the React app, always against the local test: the Worker on :8787 with an in-memory TEST database
// and demo data (cloudflare/test/local.mjs, login off) and a dev server on :3100 whose environment blanks the Supabase
// login (it wins over a .env pointing at the live site, so the app starts in local-test mode). Live data is never touched.
export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  retries: process.env.CI ? 2 : 0,
  // the dev server compiles each screen on its first visit, so the first look at a screen can take several seconds
  expect: { timeout: 20_000 },
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://localhost:3100',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'node test/local.mjs',
      cwd: './cloudflare',
      url: 'http://127.0.0.1:8787/api/v1/health',
      reuseExistingServer: true,
      timeout: 180_000,
    },
    {
      command: 'npx vite --port 3100 --strictPort',
      url: 'http://localhost:3100',
      env: { VITE_SUPABASE_URL: '', VITE_SUPABASE_ANON_KEY: '', VITE_API_URL: 'http://localhost:3100' },
      reuseExistingServer: true,
      timeout: 120_000,
    },
  ],
});
