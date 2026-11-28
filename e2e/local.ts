// Helpers for browser tests against the local test (RUN-LOCAL-TEST setup, login off, in-memory TEST database).
import { expect, type APIRequestContext, type Page } from '@playwright/test';

export interface LocalUser { id: string; full_name: string; role: string }

/** Hosts of the live CareDesk system: any request to them fails the test (the local test must never reach live data). */
const LIVE_HOSTS = /hhcs-caredesk\.[a-z0-9-]+\.workers\.dev|supabase\.co/;
/** Error analytics (src/tracker.js): blocked quietly so test runs never show up there. */
const TRACKER = /system-tracker\.secondmedic\.workers\.dev/;

/** Refuses to run unless the API is the local Worker with login off (it only allows that on the local TEST database). */
export async function assertLocalTest(request: APIRequestContext) {
  const h = await (await request.get('/api/v1/health')).json();
  expect(h, 'expected the local test API (auth off, TEST database); refusing to run against anything else')
    .toMatchObject({ auth: 'off', database: 'UP' });
  await untilHealthyFast(request);
}

/** The app gives the local API 2.5 s to answer before it falls back to the in-browser demo (src/lib/db.js), and a busy
 *  Worker can be slower than that: wait until three health checks in a row answer within a second. */
async function untilHealthyFast(request: APIRequestContext) {
  let fast = 0;
  for (let i = 0; i < 60 && fast < 3; i++) {
    const t = Date.now();
    const ok = (await request.get('/api/v1/health', { timeout: 10_000 }).catch(() => null))?.ok();
    fast = ok && Date.now() - t < 1000 ? fast + 1 : 0;
  }
  expect(fast, 'local test API never answered health checks quickly').toBe(3);
}

export async function localUsers(request: APIRequestContext): Promise<LocalUser[]> {
  const r = await request.get('/api/v1/local/users');
  expect(r.ok(), 'GET /api/v1/local/users').toBeTruthy();
  return r.json();
}

/** First active login with this role (or this exact name). */
export function pick(users: LocalUser[], role: string, name?: string): LocalUser {
  const u = users.find((x) => x.role === role && (!name || x.full_name === name));
  if (!u) throw new Error(`No local test login with role ${role}${name ? ` named ${name}` : ''}`);
  return u;
}

/** Blocks every request to a live host; returns the list of blocked URLs, which a test should expect to stay empty. */
export async function blockLive(page: Page): Promise<string[]> {
  const hits: string[] = [];
  await page.route(TRACKER, (route) => route.abort('blockedbyclient'));
  await page.route(LIVE_HOSTS, (route) => { hits.push(route.request().url()); return route.abort('blockedbyclient'); });
  return hits;
}

/** Opens the app as this login, the way the start screen remembers the pick (sessionStorage), and checks LOCAL TEST.
 *  If the app missed the local API and started the in-browser demo instead, it waits for the API and loads again. */
export async function openAs(page: Page, user: LocalUser, path: string) {
  if (!page.url().startsWith('http')) await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.evaluate((id) => sessionStorage.setItem('caredesk-session-user', id), user.id);
  const local = page.getByText('LOCAL TEST', { exact: true });
  // start-up steps of the in-browser demo (src/lib/db.js, src/demo/boot.js), its banner, or its start-up error
  const demo = page.getByText(/Starting demo database|Creating schema|Loading a week of sample|^DEMO$|FS bundle/);
  for (let attempt = 1; ; attempt++) {
    await page.goto(path, { waitUntil: 'domcontentloaded' });
    // generous: on a cold dev server Vite compiles each screen on first load
    await expect(local.or(demo).first()).toBeVisible({ timeout: 60_000 });
    if (await local.isVisible()) return;
    expect(attempt, 'the app kept opening the in-browser demo instead of the LOCAL TEST').toBeLessThan(3);
    await untilHealthyFast(page.request);
  }
}

/** One business action as this login, through the same endpoint the screens use (POST /api/v1/rpc/{fn}). */
export async function rpc<T = unknown>(request: APIRequestContext, user: LocalUser, fn: string, args: Record<string, unknown>): Promise<T> {
  const r = await request.post(`/api/v1/rpc/${fn}`, { headers: { 'X-Local-User': user.id }, data: args });
  const body = await r.json().catch(() => ({}));
  if (!r.ok()) throw new Error(`${fn} as ${user.role}: HTTP ${r.status()} ${body.message || body.error || ''}`);
  return body.data as T;
}

/** One read as this login (POST /api/v1/data/{table}, the screens' query builder format). */
export async function select<T = Record<string, unknown>>(request: APIRequestContext, user: LocalUser, table: string,
  filters: Record<string, unknown>, cols = '*'): Promise<T[]> {
  const r = await request.post(`/api/v1/data/${table}`, {
    headers: { 'X-Local-User': user.id },
    data: { op: 'select', cols, filters: Object.entries(filters).map(([col, val]) => ({ col, op: 'eq', val })) },
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok()) throw new Error(`read ${table} as ${user.role}: HTTP ${r.status()} ${body.message || ''}`);
  return (body.data ?? body) as T[];
}
