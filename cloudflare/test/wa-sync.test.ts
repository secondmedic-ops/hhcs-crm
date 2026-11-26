// WhatsApp inbox sync without webhooks (services/wa-sync.ts): the first run only sets the starting point, later runs turn
// new conversation messages into Webhooks v2 message events (one per message id), and a quiet minute costs no query.
import { afterEach, expect, test, vi } from 'vitest';
import { clearWaSyncCache, customerNumber, isIncoming, messageEvent, syncWhatsApp, toMs } from '../src/services/wa-sync';
import { processEvents } from '../src/services/myoperator';
import type { Env } from '../src/env';
vi.mock('../src/services/myoperator', () => ({
  processEvents: vi.fn(async (_s: unknown, _e: unknown, _e0: unknown, _x: unknown, evs: unknown[]) => ({ stored: evs.length, applied: evs.length, failed: 0, changed: new Set(['interactions']) })),
}));
vi.mock('../src/services/live', () => ({ notifyLive: vi.fn() }));

const mo = { MYOPERATOR_COMPANY_ID: 'co', MYOPERATOR_WABA_API_KEY: 'secret-waba-key', MYOPERATOR_WABA_PHONE_ID: '123' } as Env;
const exec = { waitUntil: () => {} } as unknown as ExecutionContext;
const on = { WHATSAPP_INTAKE: 'on' } as Env; // intake is paused unless this Worker variable is on
afterEach(() => { clearWaSyncCache(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.mocked(processEvents).mockClear(); });

/** A tagged-template stand-in for postgres.js that keeps the saved state and counts queries. */
function fakeSql(initial: Record<string, unknown> | null) {
  let state = initial;
  const fn: any = vi.fn(async (strings: TemplateStringsArray, ...vals: any[]) => {
    const q = strings.join('?');
    if (/^select settings/.test(q.trim())) return state ? [{ settings: state }] : [];
    if (/insert into integration_settings/.test(q)) state = vals[0]?.v ?? vals[0];
    return [];
  });
  fn.json = (v: unknown) => ({ v });
  return { sql: fn, state: () => state };
}

test('message fields: number with country code, direction, timestamps', () => {
  expect(customerNumber({ customer_number: '9811122233', country_code: '91' })).toBe('+919811122233');
  expect(customerNumber({ contact: { phone_number: '+91 98111 22233' } })).toBe('+919811122233');
  expect(isIncoming({ action: 'incoming' })).toBe(true);
  expect(isIncoming({ action: 'outgoing', message_by: 'agent' })).toBe(false);
  expect(isIncoming({ message_by: null, status: 'received' })).toBe(true);
  expect(toMs(1793343652)).toBe(1793343652000);
  expect(toMs('2026-10-30T07:00:00Z')).toBe(Date.parse('2026-10-30T07:00:00Z'));
  const ev = messageEvent({ id: 'wamid.1', action: 'incoming', data: { context: { body: 'Need a nurse' } } }, { customer_name: 'Meera' }, '+919811122233', '123');
  expect(ev).toMatchObject({ event_id: 'wa:wamid.1', event_type: 'message.received', customer_identifier: '+919811122233', source: 'whatsapp_sync' });
  expect(ev!.payload.conversation.customer_name).toBe('Meera');
});

test('paused intake (WHATSAPP_INTAKE not on): no fetch, no query', async () => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
  const db = fakeSql(null);
  expect(await syncWhatsApp({} as Env, db.sql, exec, { mo })).toEqual({ skipped: 'WhatsApp intake paused' });
  expect(fetch).not.toHaveBeenCalled();
  expect(db.sql).not.toHaveBeenCalled();
});

test('first run sets the starting point and imports no history', async () => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
  const db = fakeSql(null);
  const r = await syncWhatsApp(on, db.sql, exec, { mo });
  expect(r).toMatchObject({ ok: true, started: true });
  expect(fetch).not.toHaveBeenCalled();
  expect(db.state()?.last_at).toBeTypeOf('number');
});

test('new messages after the watermark become one event each; older ones are skipped', async () => {
  const now = Date.parse('2026-10-30T07:10:00Z');
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now);
  const iso = (minAgo: number) => new Date(now - minAgo * 60_000).toISOString();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (/conversations\/c1\/messages/.test(url)) return Response.json({ status: 'success', data: { results: [
      { id: 'm-old', action: 'incoming', created_at: iso(60), data: { context: { body: 'old' } } },
      { id: 'm-new', action: 'incoming', created_at: iso(1), data: { context: { body: 'Need ICU nurse' } } },
      { id: 'm-out', action: 'outgoing', message_by: 'agent', created_at: iso(0.5), data: { type: 'text' } },
    ] } });
    return Response.json({ status: 'success', data: { results: [
      { id: 'c1', customer_number: '9811122233', country_code: '91', updated_at: iso(0.5) },
      { id: 'c2', customer_number: '9811100000', country_code: '91', updated_at: iso(120) },
    ] } });
  }));
  const db = fakeSql({ last_at: now - 2 * 60_000, saved_at: now - 60_000 });
  const r = await syncWhatsApp(on, db.sql, exec, { mo });
  expect(r).toMatchObject({ ok: true, new: 2 });
  const evs = vi.mocked(processEvents).mock.calls[0][4] as any[];
  expect(evs.map((e) => [e.event_id, e.event_type])).toEqual([['wa:m-new', 'message.received'], ['wa:m-out', 'message.sent']]);
  expect(vi.mocked(fetch).mock.calls.some(([u]) => /c2\/messages/.test(String(u)))).toBe(false); // untouched conversation not read
  expect(db.state()?.conversation_shape).toMatch(/HTTP 200/);
  expect(JSON.stringify(db.state())).not.toMatch(/9811122233|ICU nurse|secret-waba/);
});

test('a refused read tells a key without read access apart from a wrong key, and waits 10 minutes', async () => {
  // conversations refused, phone-number lookup accepted: the key works but cannot read chats
  const fetch = vi.fn(async (url: string) => /phonenumbers/.test(url)
    ? Response.json({ status: 'success', data: { results: [] } })
    : new Response('{"detail":"Invalid token for +919811122233"}', { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  const db = fakeSql({ last_at: Date.now() - 60_000 });
  expect((await syncWhatsApp(on, db.sql, exec, { mo })).ok).toBe(false);
  expect(String(db.state()?.last_error)).toMatch(/does not let it read conversations/);
  expect(String(db.state()?.last_error)).not.toMatch(/9811122233/);
  expect(fetch.mock.calls[0][1]).toMatchObject({ headers: { 'X-WABA-PHONENUMBER-ID': '123' } });
  // the next minute asks nobody
  fetch.mockClear(); db.sql.mockClear();
  expect(await syncWhatsApp(on, db.sql, exec, { mo })).toMatchObject({ skipped: expect.any(String) });
  expect(fetch).not.toHaveBeenCalled();
  expect(db.sql).not.toHaveBeenCalled();
  // a new key is tried at once; both calls refused = wrong key or Company ID
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{"message":"Forbidden"}', { status: 403 })));
  expect((await syncWhatsApp(on, db.sql, exec, { mo: { ...mo, MYOPERATOR_WABA_API_KEY: 'other' } })).ok).toBe(false);
  expect(String(db.state()?.last_error)).toMatch(/refused the WhatsApp API key \(HTTP 403, Forbidden\)/);
});

test('without WhatsApp credentials nothing is fetched or queried', async () => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
  const db = fakeSql(null);
  expect(await syncWhatsApp(on, db.sql, exec, { mo: {} as Env })).toMatchObject({ skipped: expect.any(String) });
  expect(fetch).not.toHaveBeenCalled();
  expect(db.sql).not.toHaveBeenCalled();
});
