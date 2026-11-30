// Query budget: Hyperdrive's free plan allows 100,000 queries a day for the whole Cloudflare account (CLAUDE.md), and the
// minute cron runs 1,440 times a day before anyone signs in. Runs the real scheduled handler against a database built
// from the migrations and counts every query it sends (BEGIN / COMMIT included, as Hyperdrive counts them).
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import type { Env } from '../src/env';

let queries: string[] = [];
vi.mock('postgres', async (importOriginal) => {
  const real = ((await importOriginal()) as any).default;
  return { default: (url: string, opts: any) => real(url, { ...opts, debug: (_c: unknown, q: string) => { queries.push(q); } }) };
});
vi.mock('../src/services/live', () => ({ notifyLive: vi.fn() }));

const { runScheduled } = await import('../src/services/cron');
// @ts-expect-error plain JS helper
const { startLocalDb } = await import('./local-db.mjs');

let db: { url: string; stop: () => Promise<void> };
beforeAll(async () => { db = await startLocalDb({ root: new URL('../../', import.meta.url).pathname, port: 54332 }); }, 120000);
afterAll(async () => { await db?.stop(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const exec = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

test('an idle minute of the cron stays within its query budget, and still closes stale ringing calls', async () => {
  // MyOperator: an empty call log; nothing else may be fetched on an idle minute
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ status: 'success', code: 200, data: { total: 0, hits: [] } }))));
  const env = { DATABASE_URL: db.url, MYOPERATOR_API_TOKEN: 'tok', GEMINI_API_KEY: 'key' } as unknown as Env;
  // 02:00 IST (no quick call-log reads), and a minute between runs, as in production (settings caches last 30 s)
  vi.useFakeTimers({ toFake: ['Date'] });
  const t0 = new Date('2026-10-27T02:00:00+05:30').getTime();
  vi.setSystemTime(t0);
  await runScheduled('* * * * *', env, exec);

  // off-hours the minute job runs every 5th minute only: a run at :01 opens no connection at all
  vi.setSystemTime(t0 + 60_000);
  queries = [];
  await runScheduled('* * * * *', env, exec);
  expect(queries, 'off-hours minute :01 must send no queries').toEqual([]);

  vi.setSystemTime(t0 + 300_000);
  queries = [];
  await runScheduled('* * * * *', env, exec);
  // 10 (27 before 27 Oct 2026, about 39,000 a day; 12 before 31 Oct): MyOperator settings with the call-log sync state,
  // sync state save, cron_minute (5 with its transaction), AI settings with the pause, short / long call skip, next call to summarise
  expect(queries.length, queries.join('\n')).toBeLessThanOrEqual(15);

  // the 2-minute sweep of calls left ringing still runs inside the minute
  const postgres = ((await vi.importActual('postgres')) as any).default;
  const sql = postgres(db.url, { max: 1, onnotice: () => {} });
  try {
    const [ws] = await sql`select id from workspaces where code = 'HHC'`;
    const [stale] = await sql`insert into calls (workspace_id, direction, customer_number, status, started_at)
      values (${ws.id}, 'outbound', '+919800000001', 'ringing', now() - interval '3 minutes') returning id`;
    const [fresh] = await sql`insert into calls (workspace_id, direction, customer_number, status, started_at)
      values (${ws.id}, 'inbound', '+919800000002', 'ringing', now()) returning id`;
    vi.setSystemTime(t0 + 300_000);
    await runScheduled('* * * * *', env, exec);
    const rows = await sql`select id, status, raw->>'sweep' as sweep, ended_at is not null as ended from calls where id in (${stale.id}, ${fresh.id})`;
    expect(rows.find((r: any) => r.id === stale.id)).toMatchObject({ status: 'failed', sweep: 'stale_ringing_expired', ended: true });
    expect(rows.find((r: any) => r.id === fresh.id)).toMatchObject({ status: 'ringing', ended: false });
  } finally {
    await sql.end();
  }
}, 120000);
