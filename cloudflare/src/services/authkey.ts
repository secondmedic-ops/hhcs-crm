// WhatsApp through AuthKey.io (console.authkey.io), used instead of MyOperator WABA when an AuthKey key is saved in
// Settings > Telephony. Sending: approved templates only, by AuthKey template ID (wid) with positional values
// ({"1": ..., "2": ...}); AuthKey has no free-text API. Receiving: AuthKey's "Whastapp Conversation" webhook posts each
// chat to /webhooks/authkey?key=<webhook key>; every message becomes the same message.* event the MyOperator webhook
// gives (patient match, case for a new enquiry with its 5-minute acknowledgement timer, timeline copy).
// AuthKey publishes no payload schema, so fields are read from the usual names and each raw post keeps its field names
// (never values) for checking in the webhook event log.
import { connect, normMobile } from '../db';
import type { Env } from '../env';
import { moEnv } from './myoperator-config';
import { processEvents } from './myoperator';
import { notifyLive } from './live';

type J = Record<string, any>;
const SEND_URL = 'https://console.authkey.io/restapi/requestjson.php';

export const authkeyReady = (env: Env) => !!env.AUTHKEY_API_KEY?.trim();

/** The values a CareDesk template filled in, in order: body "Dear {{patient_name}}, case {{case_no}}" and its rendered
 *  text give ["Meera", "HHC-1"]. Empty when the template has no placeholders or the text does not match it. */
export function templateValues(body: string | null | undefined, text: string): string[] {
  const parts = String(body || '').split(/\{\{\s*[\w.]+\s*\}\}/);
  if (parts.length < 2) return [];
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = text.trim().match(new RegExp('^' + parts.map((p) => esc(p).replace(/\s+/g, '\\s+')).join('([\\s\\S]*?)') + '$'));
  return m ? m.slice(1).map((v) => v.trim()) : [];
}

/** Send one approved template. The AuthKey log id comes back as id (it is what status webhooks refer to). */
export async function sendAuthKey(env: Env, a: { to: string; wid: string; values?: string[] }): Promise<J> {
  const digits = a.to.replace(/\D/g, '');
  const cc = digits.length > 10 ? digits.slice(0, digits.length - 10) : '91';
  const body: J = { country_code: cc, mobile: digits.slice(-10), wid: a.wid, type: 'text' };
  if (a.values?.length) body.bodyValues = Object.fromEntries(a.values.map((v, i) => [String(i + 1), v]));
  let res: Response;
  try {
    res = await fetch(SEND_URL, {
      method: 'POST', signal: AbortSignal.timeout(20_000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + env.AUTHKEY_API_KEY!.trim() },
      body: JSON.stringify(body),
    });
  } catch { throw new Error('AuthKey did not answer. Check the WhatsApp chat before sending again.'); }
  const text = await res.text();
  let j: J = {};
  try { j = JSON.parse(text); } catch { j = { message: text.slice(0, 200) }; }
  const said = String(j.Message ?? j.message ?? j.status ?? j.error ?? '');
  // provider text never holds a key; it may name the number, so only a short reason is passed on
  if (!res.ok || /fail|invalid|error|insufficient|not\s+(found|approved)/i.test(said) || j.status === false) {
    throw new Error('AuthKey refused the message' + (said ? ': ' + said.replace(/\d{6,}/g, '…').slice(0, 160) : ` (HTTP ${res.status})`));
  }
  return { id: j.LogID ?? j.logid ?? j.log_id ?? j.id ?? j.message_id ?? null, via: 'authkey', status: 'sent' };
}

const first = (o: J, keys: string[]) => {
  for (const k of keys) { const v = o?.[k]; if (v != null && v !== '' && typeof v !== 'object') return v; }
  return null;
};

/** One AuthKey post -> the message.* event onMessageEvent applies, or null when it holds neither a message nor a status. */
export function authkeyEvent(raw: J): J | null {
  const o: J = { ...(raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data) ? raw.data : {}), ...raw };
  const msg = o.message && typeof o.message === 'object' ? o.message : null;
  const src: J = msg ? { ...o, ...msg } : o;
  const textObj = src.text && typeof src.text === 'object' ? src.text : null;
  const text = String(first(src, ['message', 'Message', 'msg', 'body', 'text', 'content', 'message_text', 'caption', 'reply']) ?? textObj?.body ?? '').trim();
  const cc = String(first(src, ['country_code', 'CountryCode', 'countrycode']) ?? '').replace(/\D/g, '');
  const rawNum = String(first(src, ['mobile', 'Mobile', 'from', 'sender', 'wa_id', 'waId', 'customer_number', 'phone', 'phone_number', 'msisdn', 'contact', 'mobile_number', 'number']) ?? '').replace(/\D/g, '');
  const number = rawNum ? normMobile('+' + (cc && rawNum.length <= 10 ? cc + rawNum : rawNum.length === 10 ? '91' + rawNum : rawNum)) : null;
  const id = first(src, ['message_id', 'messageId', 'wamid', 'msg_id', 'LogID', 'log_id', 'logid', 'Log ID', 'id']);
  const status = String(first(src, ['Status', 'status', 'delivery_status']) ?? '').toLowerCase();
  const dir = String(first(src, ['direction', 'Direction', 'message_direction', 'flow', 'msg_type', 'event', 'type']) ?? '').toLowerCase();
  const outbound = /out|sent|agent|business/.test(dir) && !/in(bound|coming)/.test(dir);
  const mediaType = String(first(src, ['media_type', 'message_type', 'content_type']) ?? (text ? 'text' : '')).toLowerCase();
  const mediaUrl = first(src, ['media_url', 'url', 'link', 'file', 'media']);
  const name = first(src, ['name', 'profile_name', 'customer_name', 'contact_name', 'sender_name', 'Name']);
  if (!number && !id) return null;
  const event_type = text || mediaUrl ? (outbound ? 'message.sent' : 'message.received')
    : status ? 'message.status' : null;
  if (!event_type) return null;
  const key = id != null ? String(id) : `${number}:${first(src, ['time', 'Time', 'timestamp', 'created_at']) ?? ''}:${text.slice(0, 40)}`;
  return {
    event_id: `ak:${event_type === 'message.status' ? 'st:' + status + ':' : ''}${key}`, event_type, source: 'authkey', customer_identifier: number,
    payload: { id: id != null ? String(id) : null, status, type: mediaType || 'text', profile: { name }, data: { context: { body: text, link: mediaUrl } } },
    fields: Object.keys(raw).slice(0, 40), // field names only, for checking the format
  };
}

function parseBody(method: string, type: string, text: string, url: URL): J[] {
  const params = Object.fromEntries(url.searchParams.entries());
  delete params.key;
  if (method === 'GET') return [params];
  let body: unknown = {};
  if (/json/i.test(type) || /^\s*[[{]/.test(text)) { try { body = JSON.parse(text); } catch { body = {}; } }
  else body = Object.fromEntries(new URLSearchParams(text).entries());
  const list = (Array.isArray(body) ? body : [body]).filter((x) => x && typeof x === 'object') as J[];
  return list.map((b) => ({ ...params, ...b }));
}

/** AuthKey allows one webhook per channel: CareDesk takes it and passes each post on unchanged (method, body, content
 *  type, AuthKey's URL parameters; never CareDesk's key) to the address that had it before, e.g. a Google Apps Script. */
export async function forwardAuthKey(target: string, method: string, type: string, text: string, url: URL): Promise<number | null> {
  let to: URL;
  try { to = new URL(target); } catch { return null; }
  if (to.protocol !== 'https:') return null;
  url.searchParams.forEach((v, k) => { if (k !== 'key') to.searchParams.append(k, v); });
  try {
    const res = await fetch(to.toString(), {
      method, redirect: 'manual', signal: AbortSignal.timeout(15_000), // Apps Script answers 302 after running; no need to follow
      headers: type ? { 'Content-Type': type } : undefined, body: method === 'GET' ? undefined : text,
    });
    return res.status;
  } catch { return null; }
}

/** POST (or GET) /webhooks/authkey?key=... from AuthKey's WhatsApp Conversation webhook. */
export async function handleAuthKeyWebhook(req: Request, env0: Env, exec: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const sql = connect(env0);
  let changed: string[] = [];
  try {
    const env = await moEnv(env0, sql);
    const expected = env.MYOPERATOR_WEBHOOK_KEY;
    if (!expected) return new Response('webhook key not configured', { status: 503 });
    if (url.searchParams.get('key') !== expected) return new Response('unauthorized', { status: 401 });
    const type = req.headers.get('content-type') || '';
    const text = req.method === 'GET' ? '' : await req.text();
    const forwardTo = env.AUTHKEY_FORWARD_URL?.trim();
    if (forwardTo) exec.waitUntil(forwardAuthKey(forwardTo, req.method, type, text, new URL(url)).then((st) => {
      if (st == null || st >= 400) console.log('authkey forward failed', st);
    }));
    const posts = parseBody(req.method, type, text, url);
    const events = posts.map((p) => authkeyEvent(p) ?? { event_type: 'unknown', source: 'authkey', raw: { fields: Object.keys(p).slice(0, 40) } });
    if (events.length) changed = [...(await processEvents(sql, env, env0, exec, events)).changed];
  } finally {
    exec.waitUntil(sql.end({ timeout: 2 }).catch(() => {}));
  }
  if (changed.length) notifyLive(env0, exec, changed);
  return Response.json({ ok: true }); // always 2xx after storing, so AuthKey does not retry forever
}
