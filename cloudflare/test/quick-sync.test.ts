// Quick call-log reads inside the minute cron (services/mo-sync.ts quickCallLogChecks): only 08:00-20:00 IST, and the
// database is touched only for a call the run has not seen yet, so an empty read costs no query.
import { afterEach, expect, test, vi } from 'vitest';
import { inQuickHours, quickCallLogChecks } from '../src/services/mo-sync';
import { processEvents } from '../src/services/myoperator';
import type { Env } from '../src/env';
vi.mock('../src/services/myoperator', () => ({
  afterCallEvent: (o: any, source: string) => ({ event_id: `v1:${o._ai}`, event_type: 'aftercall', v1: o, source }),
  processEvents: vi.fn(async (_s: unknown, _e: unknown, _e0: unknown, _x: unknown, evs: unknown[]) => ({ stored: evs.length, applied: evs.length, failed: 0, changed: new Set(['calls']) })),
}));
vi.mock('../src/services/myoperator-config', () => ({ moEnv: async (env: Env) => env }));
vi.mock('../src/services/live', () => ({ notifyLive: vi.fn() }));

const ist = (hhmm: string) => new Date(`2026-10-26T${hhmm}:00+05:30`).getTime();
const log = (id: string) => ({ _ai: id, _cl: '+919800000001', _st: 1793000000, _et: 1793000030, _ev: 1, _su: 1, _ty: 1 });
const mo = { MYOPERATOR_API_TOKEN: 't' } as Env;
const exec = { waitUntil: () => {} } as unknown as ExecutionContext;
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.mocked(processEvents).mockClear(); });

test('quick reads run 08:00 to 20:00 IST only', () => {
  expect(inQuickHours(ist('07:59'))).toBe(false);
  expect(inQuickHours(ist('08:00'))).toBe(true);
  expect(inQuickHours(ist('19:59'))).toBe(true);
  expect(inQuickHours(ist('20:00'))).toBe(false);
  expect(inQuickHours(ist('02:00'))).toBe(false);
});

test('only calls the minute sync has not seen reach the database, each once', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(ist('15:33'));
  const fetch = vi.fn(async () => new Response(JSON.stringify({ status: 'success', data: [log('a1'), log('a2')] })));
  vi.stubGlobal('fetch', fetch);
  const seen = new Set(['v1:a1']);
  const n = await quickCallLogChecks({} as Env, {} as any, exec, { mo, seen, startedAt: Date.now() }, [0, 0]);
  expect(n).toBe(1);
  expect(fetch).toHaveBeenCalledTimes(2);                // MyOperator asked on both reads
  expect(processEvents).toHaveBeenCalledTimes(1);        // the database only for the new call, on the first read
  expect(vi.mocked(processEvents).mock.calls[0][4].map((e: any) => e.event_id)).toEqual(['v1:a2']);
  expect(seen.has('v1:a2')).toBe(true);
});

test('an empty read makes no database call, and nothing runs after 20:00 IST', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(ist('12:00'));
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ status: 'success', data: [log('a1')] }))));
  expect(await quickCallLogChecks({} as Env, {} as any, exec, { mo, seen: new Set(['v1:a1']), startedAt: Date.now() }, [0])).toBe(0);
  expect(processEvents).not.toHaveBeenCalled();
  vi.setSystemTime(ist('20:05'));
  const late = vi.fn();
  vi.stubGlobal('fetch', late);
  expect(await quickCallLogChecks({} as Env, {} as any, exec, { mo, seen: new Set(), startedAt: Date.now() }, [0])).toBe(0);
  expect(late).not.toHaveBeenCalled();
});
