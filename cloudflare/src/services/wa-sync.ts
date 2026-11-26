// WhatsApp inbox sync without webhooks: every minute (cron) CareDesk reads the WABA conversations MyOperator changed
// since the last run (GET /chat/conversations, then /chat/conversations/:id/messages for each one) and applies every new
// message exactly like the Webhooks v2 message.received / message.sent event: patient match, case opened for a new
// enquiry (5-minute acknowledgement timer), timeline copy. Webhooks can be added later; a message is still applied once
// (same message id). The first run only sets the starting point: older history is never imported.
// State (watermark, last run, response shape, last error) is kept in integration_settings under provider 'whatsapp_sync'.
// The shape holds field names and counts only, never the key, numbers or message text.
import type { Sql } from '../db';
import type { Env } from '../env';
import { moEnv, wabaCompanyId, wabaConfiguration, whatsappIntakePaused } from './myoperator-config';
import { processEvents } from './myoperator';
import { notifyLive } from './live';

type J = Record<string, any>;
const OVERLAP_MS = 5 * 60_000;   // re-read the last 5 minutes: a message can be listed a little after it was sent
const MAX_CONVERSATIONS = 5;      // message reads per run (Workers Free: 50 subrequests per cron run, shared)
const SAVE_EVERY_MS = 5 * 60_000; // an idle run saves the watermark at most every 5 minutes (query budget)
const REFUSED_RETRY_MS = 10 * 60_000; // a refused key is tried again every 10 minutes, not every minute

const first = (o: J, keys: string[]) => { for (const k of keys) { const v = o?.[k]; if (v != null && v !== '') return v; } return null; };

/** The list in a response, whatever the wrapping (data.results / results / data / items). */
export function listOf(j: J): J[] {
  const pools = [j?.data?.results, j?.data?.data, j?.data?.items, j?.data?.conversations, j?.data?.messages, j?.results, j?.items,
    j?.conversations, j?.messages, j?.data, Array.isArray(j) ? j : null];
  return ((pools.find((x) => Array.isArray(x)) || []) as J[]).filter((o) => o && typeof o === 'object');
}

/** Epoch ms from ISO text, epoch seconds or epoch ms. */
export function toMs(v: unknown): number | null {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (Number.isFinite(n)) return n > 1e12 ? n : n > 1e9 ? n * 1000 : null;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}

const convId = (c: J) => first(c, ['id', 'conversation_id', 'uuid', '_id']);
const convTime = (c: J) => toMs(first(c, ['last_message_at', 'last_activity_at', 'updated_at', 'modified_at', 'modified', 'updated', 'last_message_time']))
  ?? toMs(first(c?.last_message || {}, ['created_at', 'timestamp', 'created', 'sent_at']));
const msgTime = (m: J) => toMs(first(m, ['created_at', 'timestamp', 'created', 'sent_at', 'received_at', 'time', 'updated_at']));

/** The customer's number with its country code, from a conversation (or its contact / customer object). */
export function customerNumber(c: J): string | null {
  for (const o of [c, c?.customer, c?.contact, c?.profile]) {
    if (!o || typeof o !== 'object') continue;
    const n = first(o, ['customer_identifier', 'customer_number', 'customer_phone', 'phone_number', 'phone', 'mobile', 'wa_id', 'number']);
    if (n == null || typeof n === 'object') continue;
    const digits = String(n).replace(/\D/g, '');
    if (!digits) continue;
    const cc = String(first(o, ['customer_country_code', 'country_code']) ?? '').replace(/\D/g, '');
    return '+' + (cc && digits.length <= 10 ? cc + digits : digits);
  }
  return null;
}

/** incoming (patient wrote) or outgoing (sent from MyOperator or CareDesk). */
export function isIncoming(m: J): boolean {
  const d = String(first(m, ['action', 'direction', 'type_of_message', 'message_direction']) ?? '').toLowerCase();
  if (/^(incoming|inbound|received|in)$/.test(d)) return true;
  if (/^(outgoing|outbound|sent|out)$/.test(d)) return false;
  if (m.is_incoming != null) return !!m.is_incoming;
  return m.message_by == null && String(m.status || '').toLowerCase() === 'received';
}

/** A listed message -> the Webhooks v2 event processEvents applies. Same message id = same event, so it applies once. */
export function messageEvent(m: J, conv: J, number: string, phoneId: string | undefined): J | null {
  const id = first(m, ['id', 'message_id', 'waba_message_id', 'wamid']);
  if (id == null) return null;
  const payload = { ...m, conversation: { customer_name: first(conv, ['customer_name', 'name', 'display_name']) ?? first(conv?.contact || conv?.customer || {}, ['name', 'full_name']), ...(m.conversation || {}) } };
  return { event_id: 'wa:' + String(id), event_type: isIncoming(m) ? 'message.received' : 'message.sent', source: 'whatsapp_sync',
    customer_identifier: number, system_identifier: phoneId ?? null, payload };
}

function shapeOf(j: J, status: number): string {
  const keys = (o: unknown) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o as J).slice(0, 15).join(',') : Array.isArray(o) ? `list(${(o as unknown[]).length})` : typeof o);
  const items = listOf(j);
  const parts = [`HTTP ${status}`, `status=${String(j?.status ?? '-').slice(0, 20)}`, `top={${keys(j)}}`, `data={${keys(j?.data)}}`, `items=${items.length}`];
  const f = items[0];
  if (f) {
    const show = /status|type|direction|action|source|state/i;
    parts.push('first={' + Object.keys(f).slice(0, 40).map((k) => {
      const v = f[k];
      const t = v == null ? 'null' : Array.isArray(v) ? `list${v.length}` : typeof v === 'object' ? `{${Object.keys(v).slice(0, 10).join('/')}}` : typeof v;
      return show.test(k) && v != null && typeof v !== 'object' ? `${k}:${t}=${String(v).slice(0, 16)}` : `${k}:${t}`;
    }).join(',') + '}');
  }
  return parts.join(' ');
}

async function get(env: Env, path: string, params: Record<string, string>): Promise<{ j: J; status: number }> {
  const url = new URL(path, env.MYOPERATOR_WABA_URL || 'https://publicapi.myoperator.co/chat/messages');
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url.toString(), {
    // the phone-number header scopes chat reads to this WhatsApp number, as MyOperator's campaign reads do
    headers: { Accept: 'application/json', Authorization: 'Bearer ' + env.MYOPERATOR_WABA_API_KEY, 'X-MYOP-COMPANY-ID': wabaCompanyId(env),
      'X-WABA-PHONENUMBER-ID': env.MYOPERATOR_WABA_PHONE_ID! },
    signal: AbortSignal.timeout(15_000),
  });
  let j: J = {};
  try { j = await res.json() as J; } catch { j = {}; }
  // provider bodies can hold customer data: only the status and field names leave this function
  if (res.status === 401 || res.status === 403) throw new Refused(res.status, providerNote(j));
  if (!res.ok) throw new Error(`MyOperator WhatsApp ${path.split('/')[0]} failed (HTTP ${res.status}) ${shapeOf(j, res.status)}`);
  return { j, status: res.status };
}

/** MyOperator said no (401 / 403). `note` is the provider's reason only when it holds no digits (never a number). */
class Refused extends Error {
  constructor(public status: number, public note: string) { super(`MyOperator refused the WhatsApp request (HTTP ${status})${note ? ': ' + note : ''}`); }
}
function providerNote(j: J): string {
  const t = String(first(j, ['message', 'detail', 'error', 'errors']) ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return /\d{4,}/.test(t) ? '' : t;
}

/** Refused conversations: does the same key pass MyOperator's documented phone-number lookup? Tells "read access not
 *  enabled for this key" apart from "wrong key or Company ID". */
async function refusedReason(env: Env, e: Refused): Promise<string> {
  let keyWorks = false;
  try { await get(env, 'phonenumbers', { limit: '1', offset: '0' }); keyWorks = true; } catch { keyWorks = false; }
  return keyWorks
    ? `The WhatsApp API key works, but MyOperator does not let it read conversations (HTTP ${e.status}${e.note ? ', ' + e.note : ''}). Ask MyOperator support to enable conversation and message read access (GET /chat/conversations) for this API key.`
    : `MyOperator refused the WhatsApp API key (HTTP ${e.status}${e.note ? ', ' + e.note : ''}). The key, phone number ID and Company ID must come from the same MyOperator account: if WhatsApp is on another account than calling, enter that account's Company ID as WhatsApp Company ID in Settings > Telephony.`;
}

let cache: J | null = null; // state kept between minute runs while the Worker stays warm (one query fewer per run)
export function clearWaSyncCache() { cache = null; }

export async function waSyncState(sql: Sql): Promise<J> {
  try {
    const [r] = await sql`select settings from integration_settings where provider = 'whatsapp_sync'`;
    return (r?.settings as J) || {};
  } catch { return {}; }
}

async function saveState(sql: Sql, s: J) {
  cache = s;
  await sql`insert into integration_settings (provider, settings, updated_at) values ('whatsapp_sync', ${sql.json(s)}, now())
    on conflict (provider) do update set settings = excluded.settings, updated_at = now()`;
}

/** One sync run. Never throws: errors are kept in the state for Settings and the WhatsApp chats screen. */
export async function syncWhatsApp(env0: Env, sql: Sql, exec: ExecutionContext, opts: { mo?: Env } = {}): Promise<J> {
  if (whatsappIntakePaused(env0)) return { skipped: 'WhatsApp intake paused' };
  const env = opts.mo ?? await moEnv(env0, sql);
  const config = wabaConfiguration(env);
  if (config.provider !== 'myoperator' || config.missing.length) return { skipped: 'MyOperator WhatsApp API not configured' };
  const prev = cache ?? await waSyncState(sql);
  const now = Date.now();
  // a refused key keeps the screen's error and is asked again after 10 minutes (no fetch, no query in between),
  // unless the saved key changed since
  const keyTag = String(env.MYOPERATOR_WABA_API_KEY).slice(-4) + ':' + wabaCompanyId(env) + ':' + env.MYOPERATOR_WABA_PHONE_ID;
  if (prev.refused_at && prev.key_tag === keyTag && now - prev.refused_at < REFUSED_RETRY_MS) return { skipped: 'Refused, retrying later' };
  const state: J = { ...prev, last_run_at: new Date(now).toISOString(), key_tag: keyTag, refused_at: null };
  // first run: start from now, so the WhatsApp number's older history never opens cases
  if (!prev.last_at) { Object.assign(state, { last_at: now, last_ok_at: state.last_run_at, last_error: null, saved_at: now }); await saveState(sql, state); return { ok: true, started: true }; }
  const since = prev.last_at - OVERLAP_MS;
  try {
    const conv = await get(env, 'conversations', { limit: '20', offset: '0' });
    const convShape = shapeOf(conv.j, conv.status);
    const changed = listOf(conv.j).filter((c) => convId(c) != null && (convTime(c) ?? now) >= since)
      .sort((a, b) => (convTime(b) ?? now) - (convTime(a) ?? now)).slice(0, MAX_CONVERSATIONS);
    const events: J[] = [];
    let msgShape = prev.message_shape || null;
    for (const c of changed) {
      const number = customerNumber(c);
      const r = await get(env, `conversations/${encodeURIComponent(String(convId(c)))}/messages`, { limit: '20', offset: '0' });
      msgShape = shapeOf(r.j, r.status);
      if (!number) continue;
      for (const m of listOf(r.j)) {
        const t = msgTime(m);
        if (t != null && t < since) continue;
        const ev = messageEvent(m, c, number, env.MYOPERATOR_WABA_PHONE_ID);
        if (ev) events.push(ev);
      }
    }
    // oldest first, so a new enquiry opens its case before the replies land on it
    events.sort((a, b) => (msgTime(a.payload) ?? 0) - (msgTime(b.payload) ?? 0));
    const r = events.length ? await processEvents(sql, env, env0, exec, events) : { stored: 0, applied: 0, failed: 0, changed: new Set<string>() };
    if (r.changed.size) notifyLive(env0, exec, [...r.changed]);
    Object.assign(state, { last_at: now, last_ok_at: state.last_run_at, last_error: null, conversation_shape: convShape, message_shape: msgShape,
      last_new: r.stored, total_new: (prev.total_new || 0) + r.stored, last_failed: r.failed });
    // an idle run with nothing new keeps the saved watermark for up to 5 minutes (the overlap re-reads that span)
    const quiet = !events.length && !prev.last_error && prev.conversation_shape === convShape && now - (prev.saved_at || 0) < SAVE_EVERY_MS;
    if (quiet) { cache = { ...prev, last_run_at: state.last_run_at }; return { ok: true, new: 0 }; }
    state.saved_at = now;
    await saveState(sql, state);
    return { ok: true, new: r.stored, applied: r.applied, failed: r.failed };
  } catch (e) {
    if (e instanceof Refused) { state.last_error = (await refusedReason(env, e)).slice(0, 400); state.refused_at = now; }
    else state.last_error = String((e as Error).message || e).slice(0, 400);
    state.saved_at = now;
    await saveState(sql, state).catch(() => {});
    return { ok: false, error: state.last_error };
  }
}
