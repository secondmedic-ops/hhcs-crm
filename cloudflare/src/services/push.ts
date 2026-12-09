// Mobile push (Android app, Firebase Cloud Messaging HTTP v1, free): every notification row written in the last 15
// minutes and not yet pushed goes to the phones (push_devices) of its user, or of every active user of its role.
// Runs after any request that wrote a notification (index.ts) and in the minute cron (system work, asSystem), so a notice
// written by the database itself (SLA scan, hand-off trigger) is pushed too. Nothing runs without FCM_SERVICE_ACCOUNT.
// A push can show on a locked or shared screen: it carries the title with any phone number hidden and a fixed body;
// the details stay inside the CRM (the notification's link opens the case after sign-in).
import { asSystem, connect, type Sql } from '../db';
import type { Env } from '../env';

type ServiceAccount = { project_id: string; client_email: string; private_key: string };
type Pending = { id: string; title: string; link: string | null; token: string };

const MAX_AGE_MIN = 15;
const BATCH = 100;

export function pushConfig(env: Env): ServiceAccount | null {
  const raw = env.FCM_SERVICE_ACCOUNT?.trim();
  if (!raw) return null;
  try {
    const sa = JSON.parse(raw) as ServiceAccount;
    return sa.project_id && sa.client_email && sa.private_key ? sa : null;
  } catch { return null; }
}

/** Lock-screen safe title: a phone number (7+ digits, spaces / dashes allowed) becomes "…"; a case number
 *  (HHC-261209-00001: digits joined to letters or dashes) stays. */
export function pushTitle(title: string): string {
  return String(title || 'CareDesk').replace(/(?<![\w-])\+?\d(?:[\s-]?\d){6,}(?![\w-])/g, '…').slice(0, 120);
}

const b64url = (data: ArrayBuffer | Uint8Array | string) => {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

let cachedToken: { key: string; token: string; until: number } | null = null;

/** Google OAuth access token for the service account (signed JWT, RS256), cached for 50 minutes. */
async function accessToken(env: Env, sa: ServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.key === sa.client_email && cachedToken.until > now) return cachedToken.token;
  const pem = sa.private_key.replace(/\\n/g, '\n').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (ch) => ch.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const tokenUrl = env.FCM_TOKEN_URL || 'https://oauth2.googleapis.com/token';
  const unsigned = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' + b64url(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + b64url(sig) }),
  });
  const out = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (!res.ok || !out.access_token) throw new Error('Firebase sign-in failed: ' + (out.error || res.status));
  cachedToken = { key: sa.client_email, token: out.access_token, until: now + Math.min(out.expires_in ?? 3600, 3600) - 600 };
  return out.access_token;
}

/** One push. 'gone' = Firebase no longer knows the phone (app removed, token replaced): the token is deleted. */
async function sendOne(env: Env, sa: ServiceAccount, bearer: string, p: Pending): Promise<'ok' | 'gone' | 'failed'> {
  const url = env.FCM_SEND_URL || `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: {
        token: p.token,
        notification: { title: pushTitle(p.title), body: 'Open CareDesk to view.' },
        data: { id: p.id, link: p.link || '/' },
        android: { priority: 'high', notification: { channel_id: 'caredesk', tag: p.id, sound: 'default' } },
      },
    }),
  });
  if (res.ok) return 'ok';
  const text = await res.text().catch(() => '');
  if (res.status === 404 || /UNREGISTERED|registration-token-not-registered/i.test(text)) return 'gone';
  if (res.status === 400 && /INVALID_ARGUMENT/.test(text) && /token/i.test(text)) return 'gone';
  console.log('push failed', res.status, text.slice(0, 200));
  return 'failed';
}

/** Claims the unpushed notifications (marks them pushed, so two runs never send twice) and sends them. */
export async function deliverPushes(env: Env, sql: Sql): Promise<{ sent: number; gone: number; failed: number }> {
  const sa = pushConfig(env);
  if (!sa) return { sent: 0, gone: 0, failed: 0 };
  // one statement: claim, then the phones of each recipient (a user, or every active user of a role in that workspace)
  const { result: rows } = await asSystem(sql, (tx) => tx<Pending[]>`
    with claimed as (
      update notifications n set pushed_at = now()
       where n.id in (select id from notifications
                       where pushed_at is null and created_at > now() - make_interval(mins => ${MAX_AGE_MIN})
                       order by created_at limit ${BATCH} for update skip locked)
      returning n.id, n.workspace_id, n.user_id, n.role, n.title, n.link
    )
    select c.id::text as id, c.title, c.link, d.token
      from claimed c
      join profiles p on p.workspace_id = c.workspace_id and p.active
           and (p.id = c.user_id or (c.user_id is null and c.role is not null and p.role = c.role))
      join push_devices d on d.user_id = p.id`);
  let sent = 0, gone = 0, failed = 0;
  if (!rows.length) return { sent, gone, failed };
  const bearer = await accessToken(env, sa);
  const dead: string[] = [];
  for (const p of rows) {
    const r = await sendOne(env, sa, bearer, p).catch(() => 'failed' as const);
    if (r === 'ok') sent++; else if (r === 'gone') { gone++; dead.push(p.token); } else failed++;
  }
  if (dead.length) await asSystem(sql, (tx) => tx`delete from push_devices where token = any(${dead})`);
  return { sent, gone, failed };
}

/** After a request that wrote a notification: push it now, on a connection of its own (the request's is closing). */
export function pushSoon(env: Env, exec: ExecutionContext, changed: string[]) {
  if (!changed.includes('notifications') || !pushConfig(env)) return;
  exec.waitUntil((async () => {
    const sql = connect(env);
    try { await deliverPushes(env, sql); }
    catch (e) { console.log('push', (e as Error).message); }
    finally { await sql.end({ timeout: 2 }).catch(() => {}); }
  })());
}
