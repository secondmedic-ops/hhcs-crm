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
import { sameSecret } from '../security';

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

/** Free text as the one value of the approved reply template (Settings: AuthKey reply template WID). Meta refuses
 *  newlines, tabs and runs of spaces inside a value, and values over 1,024 characters. */
export function replyValue(text: string): string {
  return text.replace(/\s*\n+\s*/g, ' | ').replace(/[\t ]{2,}/g, ' ').trim().slice(0, 1024);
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

/** Every value of a post by its dotted path: {eventContent: {message: {text: {body}}}} -> "eventContent.message.text.body". */
export function flatten(o: unknown, prefix = '', out: Record<string, unknown> = {}, depth = 0): Record<string, unknown> {
  if (o == null || typeof o !== 'object' || depth > 6) { if (prefix) out[prefix] = o; return out; }
  const entries = Array.isArray(o) ? o.slice(0, 5).map((v, i) => [String(i), v] as const) : Object.entries(o as J);
  for (const [k, v] of entries) flatten(v, prefix ? prefix + '.' + k : k, out, depth + 1);
  return out;
}

/** The first non-empty value whose path is one of the names or ends with ".name", in the order of the names. */
function pick(f: Record<string, unknown>, names: string[]): string | null {
  const paths = Object.keys(f);
  for (const n of names) {
    const lower = n.toLowerCase();
    for (const p of paths) {
      const v = f[p];
      if (v == null || v === '' || typeof v === 'object') continue;
      const pl = p.toLowerCase();
      if (pl === lower || pl.endsWith('.' + lower)) return String(v);
    }
  }
  return null;
}

/** One AuthKey post -> the message.* event onMessageEvent applies, or null when it holds neither a message nor a status.
 *  AuthKey's WhatsApp Conversation post is nested (channel, appDetails, recipient, events, eventContent, aCode, media_url:
 *  the sender in eventContent.message.from, the text in eventContent.message.text.body, the id in events.mid); flat
 *  posts (mobile, message, ...) are read the same way. The recipient (our own number) is never taken as the sender. */
export function authkeyEvent(raw: J): J | null {
  const f = flatten(raw);
  for (const p of Object.keys(f)) if (/^recipient\b|(^|\.)to$/i.test(p)) delete f[p];
  const text = (pick(f, ['text.body', 'message.body', 'caption', 'body', 'message_text', 'msg', 'message', 'text', 'content', 'reply', 'title']) ?? '').trim();
  const cc = (pick(f, ['country_code', 'countrycode']) ?? '').replace(/\D/g, '');
  const rawNum = (pick(f, ['message.from', 'from', 'mobile', 'wa_id', 'waid', 'sender', 'customer_number', 'mobile_number', 'msisdn', 'phone', 'phone_number', 'contact', 'number']) ?? '').replace(/\D/g, '');
  const number = rawNum ? normMobile('+' + (cc && rawNum.length <= 10 ? cc + rawNum : rawNum.length === 10 ? '91' + rawNum : rawNum)) : null;
  const id = pick(f, ['events.mid', 'mid', 'message_id', 'messageid', 'wamid', 'msg_id', 'message.id', 'logid', 'log_id', 'log id', 'id']);
  const status = (pick(f, ['notificationattributes.status', 'delivery_status', 'status']) ?? '').toLowerCase();
  const kind = (pick(f, ['events.eventtype', 'eventtype', 'direction', 'message_direction', 'flow', 'msg_type', 'event']) ?? '').toLowerCase();
  const outbound = /out(bound|going)?\b|sent|agent|business|mt\b/.test(kind) && !/user|in(bound|coming)|received|\bmo\b/.test(kind);
  const statusOnly = /deliver|status|read|fail|notification/.test(kind) && !/user/.test(kind);
  const mediaType = (pick(f, ['contenttype', 'content_type', 'media_type', 'message_type', 'type']) ?? (text ? 'text' : '')).toLowerCase();
  const mediaUrl = pick(f, ['media_url', 'attachment.url', 'url', 'link', 'file']);
  const name = pick(f, ['sendername', 'profile.name', 'profile_name', 'customer_name', 'contact_name', 'sender_name', 'name']);
  if (!number && !id) return null;
  const event_type = !statusOnly && (text || mediaUrl) ? (outbound ? 'message.sent' : 'message.received')
    : status ? 'message.status' : null;
  if (!event_type) return null;
  const key = id != null ? id : `${number}:${pick(f, ['timestamp', 'time', 'date', 'created_at']) ?? ''}:${text.slice(0, 40)}`;
  return {
    event_id: `ak:${event_type === 'message.status' ? 'st:' + status + ':' : ''}${key}`, event_type, source: 'authkey', customer_identifier: number,
    payload: { id, status, type: mediaType || 'text', profile: { name }, data: { context: { body: text, link: mediaUrl } } },
    fields: fieldPaths(raw), // field names only, for checking the format
  };
}

/** The dotted field paths of a post (no values), for the webhook event log. */
export const fieldPaths = (raw: J) => Object.keys(flatten(raw)).slice(0, 60);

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
    if (!sameSecret(url.searchParams.get('key'), expected)) return new Response('unauthorized', { status: 401 });
    const type = req.headers.get('content-type') || '';
    const text = req.method === 'GET' ? '' : await req.text();
    const forwardTo = env.AUTHKEY_FORWARD_URL?.trim();
    if (forwardTo) exec.waitUntil(forwardAuthKey(forwardTo, req.method, type, text, new URL(url)).then((st) => {
      if (st == null || st >= 400) console.log('authkey forward failed', st);
    }));
    const posts = parseBody(req.method, type, text, url);
    const events = posts.map((p) => authkeyEvent(p) ?? { event_type: 'unknown', source: 'authkey', raw: { fields: fieldPaths(p) } });
    if (events.length) changed = [...(await processEvents(sql, env, env0, exec, events)).changed];
  } finally {
    exec.waitUntil(sql.end({ timeout: 2 }).catch(() => {}));
  }
  if (changed.length) notifyLive(env0, exec, changed);
  return Response.json({ ok: true }); // always 2xx after storing, so AuthKey does not retry forever
}
