// Push to phones while CareDesk is closed (free, no paid service): every notification row written in the last 15
// minutes and not yet pushed goes to the devices (push_devices) of its user, or of every active user of its role.
//   - Android app (platform 'android'): Firebase Cloud Messaging HTTP v1, secret FCM_SERVICE_ACCOUNT. Two forms:
//     a service-account key file, or (SecondMedic's Google organisation blocks key files) keyless Workload Identity
//     Federation: the Worker signs its own short-lived token, Google's STS swaps it, and the send-only service account
//     caredesk-push is impersonated for one hour (scripts/push-setup.mjs firebase-keyless, docs/MOBILE-APP.md).
//   - iPhone / browser (platform 'web'): standard Web Push (RFC 8030 / 8291 / 8292) to the home-screen web app's
//     service worker (public/sw.js), secret WEB_PUSH_VAPID. iPhones need iOS 16.4+ and CareDesk added to the Home Screen.
// Runs after any request that wrote a notification (index.ts) and in the minute cron (system work, asSystem), so a notice
// written by the database itself (SLA scan, hand-off trigger) is pushed too. Nothing runs when neither secret is set.
// A push can show on a locked or shared screen: it carries the title with any phone number hidden and a fixed body;
// the details stay inside the CRM (the notification's link opens the case after sign-in).
import { asSystem, connect, type Sql } from '../db';
import type { Env } from '../env';

/** Key-file form: Firebase > Service accounts > Generate new private key. */
type KeyFile = { kind: 'key'; project_id: string; client_email: string; private_key: string };
/** Keyless form (Workload Identity Federation): our own RSA key; Google only holds its public half. */
type Keyless = {
  kind: 'keyless'; project_id: string; service_account_email: string;
  audience: string; jwt_audience: string; issuer: string; subject: string; kid: string; private_key: string;
};
type ServiceAccount = KeyFile | Keyless;
type Vapid = { publicKey: string; privateKey: string; subject: string };
type Pending = { id: string; title: string; link: string | null; token: string; platform: string };
type Result = 'ok' | 'gone' | 'failed';

const MAX_AGE_MIN = 15;
const BATCH = 100;
const BODY = 'Open CareDesk to view.';

export function pushConfig(env: Env): ServiceAccount | null {
  const raw = env.FCM_SERVICE_ACCOUNT?.trim();
  if (!raw) return null;
  try {
    const sa = JSON.parse(raw) as Record<string, string>;
    if (!sa.project_id || !sa.private_key) return null;
    if (sa.type === 'workload_identity') {
      const k = sa as unknown as Keyless;
      return k.service_account_email && k.audience && k.jwt_audience && k.issuer && k.subject && k.kid
        ? { ...k, kind: 'keyless' } : null;
    }
    return sa.client_email ? { kind: 'key', project_id: sa.project_id, client_email: sa.client_email, private_key: sa.private_key } : null;
  } catch { return null; }
}

/** WEB_PUSH_VAPID = {"publicKey": <65-byte P-256 point, base64url>, "privateKey": <32-byte d, base64url>, "subject": "mailto:..."}
 *  (written by scripts/push-setup.mjs). */
export function webPushConfig(env: Env): Vapid | null {
  const raw = env.WEB_PUSH_VAPID?.trim();
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<Vapid>;
    if (!v.publicKey || !v.privateKey || fromB64url(v.publicKey).length !== 65 || fromB64url(v.privateKey).length !== 32) return null;
    return { publicKey: v.publicKey, privateKey: v.privateKey, subject: v.subject || 'mailto:support@secondmedic.com' };
  } catch { return null; }
}

/** What the signed-in app needs to switch push on (GET /api/v1/push/config): the public VAPID key is public by design. */
export function pushClientConfig(env: Env) {
  return { android: !!pushConfig(env), webPushKey: webPushConfig(env)?.publicKey ?? null };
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
function fromB64url(s: string): Uint8Array {
  const t = String(s).replace(/-/g, '+').replace(/_/g, '/');
  try { return Uint8Array.from(atob(t + '='.repeat((4 - (t.length % 4)) % 4)), (ch) => ch.charCodeAt(0)); }
  catch { return new Uint8Array(0); }
}
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

// ---------------------------------------------------------------- Firebase (Android app)

let cachedToken: { key: string; token: string; until: number } | null = null;

async function signRs256(pemKey: string, header: object, claims: object): Promise<string> {
  const pem = pemKey.replace(/\\n/g, '\n').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (ch) => ch.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const unsigned = b64url(JSON.stringify(header)) + '.' + b64url(JSON.stringify(claims));
  return unsigned + '.' + b64url(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned)));
}

/** Google access token for Firebase messaging, cached for 50 minutes. */
async function accessToken(env: Env, sa: ServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const who = sa.kind === 'key' ? sa.client_email : sa.service_account_email;
  if (cachedToken && cachedToken.key === who && cachedToken.until > now) return cachedToken.token;
  const token = sa.kind === 'key' ? await keyFileToken(env, sa, now) : await keylessToken(env, sa, now);
  cachedToken = { key: who, token: token.token, until: token.until - 600 };
  return token.token;
}

/** Keyless: own JWT -> Google STS (federated token) -> generateAccessToken of the send-only service account. */
async function keylessToken(env: Env, sa: Keyless, now: number): Promise<{ token: string; until: number }> {
  const subjectToken = await signRs256(sa.private_key, { alg: 'RS256', typ: 'JWT', kid: sa.kid },
    { iss: sa.issuer, sub: sa.subject, aud: sa.jwt_audience, iat: now, exp: now + 600 });
  const sts = await fetch(env.FCM_STS_URL || 'https://sts.googleapis.com/v1/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grantType: 'urn:ietf:params:oauth:grant-type:token-exchange', audience: sa.audience,
      scope: 'https://www.googleapis.com/auth/cloud-platform',
      requestedTokenType: 'urn:ietf:params:oauth:token-type:access_token',
      subjectToken, subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
    }),
  });
  const fed = (await sts.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
  if (!sts.ok || !fed.access_token) throw new Error('Google token exchange failed: ' + (fed.error_description || fed.error || sts.status));
  const iam = env.FCM_IAM_URL || `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(sa.service_account_email)}:generateAccessToken`;
  const res = await fetch(iam, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + fed.access_token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: ['https://www.googleapis.com/auth/firebase.messaging'], lifetime: '3600s' }),
  });
  const out = (await res.json().catch(() => ({}))) as { accessToken?: string; expireTime?: string; error?: { message?: string } };
  if (!res.ok || !out.accessToken) throw new Error('Firebase sign-in failed: ' + (out.error?.message || res.status));
  const until = out.expireTime ? Math.floor(Date.parse(out.expireTime) / 1000) : now + 3600;
  return { token: out.accessToken, until: Math.min(until, now + 3600) };
}

/** Key file: Google OAuth with a JWT signed by the service account's own key (RS256). */
async function keyFileToken(env: Env, sa: KeyFile, now: number): Promise<{ token: string; until: number }> {
  const tokenUrl = env.FCM_TOKEN_URL || 'https://oauth2.googleapis.com/token';
  const assertion = await signRs256(sa.private_key, { alg: 'RS256', typ: 'JWT' }, {
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  });
  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  });
  const out = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (!res.ok || !out.access_token) throw new Error('Firebase sign-in failed: ' + (out.error || res.status));
  return { token: out.access_token, until: now + Math.min(out.expires_in ?? 3600, 3600) };
}

/** One Firebase push. 'gone' = Firebase no longer knows the phone (app removed, token replaced): the token is deleted. */
async function sendFcm(env: Env, sa: ServiceAccount, bearer: string, p: Pending): Promise<Result> {
  const url = env.FCM_SEND_URL || `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: {
        token: p.token,
        notification: { title: pushTitle(p.title), body: BODY },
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

// ---------------------------------------------------------------- Web Push (iPhone home-screen app, browsers)

type Subscription = { endpoint: string; keys: { p256dh: string; auth: string } };

/** The token of a web device is its PushSubscription JSON; only https push-service endpoints are used. */
export function parseSubscription(token: string): Subscription | null {
  try {
    const s = JSON.parse(token) as Subscription;
    const u = new URL(s.endpoint);
    if (u.protocol !== 'https:' || !s.keys?.p256dh || !s.keys?.auth) return null;
    if (fromB64url(s.keys.p256dh).length !== 65 || fromB64url(s.keys.auth).length < 16) return null;
    return s;
  } catch { return null; }
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}

/** RFC 8291 message encryption, content coding aes128gcm (RFC 8188), one record. `seed` is for tests only. */
export async function encryptWebPush(sub: Subscription, payload: string,
  seed?: { salt: Uint8Array; serverKeys: CryptoKeyPair }): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const uaPublic = fromB64url(sub.keys.p256dh);
  const authSecret = fromB64url(sub.keys.auth);
  const serverKeys = seed?.serverKeys ?? (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', serverKeys.publicKey) as ArrayBuffer);
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey } as unknown as SubtleCryptoDeriveKeyAlgorithm, serverKeys.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = seed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const plain = concat(enc.encode(payload), new Uint8Array([2])); // 0x02 = last record, no padding
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, plain));
  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPublic.length;
  return concat(header, asPublic, cipher);
}

const vapidKeys = new Map<string, CryptoKey>();

/** RFC 8292 VAPID: an ES256 JWT for the push service's origin, valid 12 hours. */
export async function vapidAuthorization(v: Vapid, endpoint: string): Promise<string> {
  let key = vapidKeys.get(v.publicKey);
  if (!key) {
    const pub = fromB64url(v.publicKey);
    key = await crypto.subtle.importKey('jwk', {
      kty: 'EC', crv: 'P-256', d: v.privateKey, x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33, 65)), ext: true,
    }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    vapidKeys.set(v.publicKey, key);
  }
  const unsigned = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' })) + '.' + b64url(JSON.stringify({
    aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: v.subject,
  }));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(unsigned));
  return `vapid t=${unsigned}.${b64url(sig)}, k=${v.publicKey}`;
}

/** One Web Push. 'gone' = the push service dropped the subscription (404 / 410, app removed or permission withdrawn). */
async function sendWeb(v: Vapid, p: Pending): Promise<Result> {
  const sub = parseSubscription(p.token);
  if (!sub) return 'gone';
  const body = await encryptWebPush(sub, JSON.stringify({ id: p.id, title: pushTitle(p.title), body: BODY, link: p.link || '/' }));
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidAuthorization(v, sub.endpoint),
      'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
      TTL: '86400', Urgency: 'high', Topic: p.id.replace(/-/g, '').slice(0, 32),
    },
    body,
  });
  if (res.ok) return 'ok';
  if (res.status === 404 || res.status === 410) return 'gone';
  console.log('web push failed', res.status, (await res.text().catch(() => '')).slice(0, 200));
  return 'failed';
}

// ---------------------------------------------------------------- delivery

/** Claims the unpushed notifications (marks them pushed, so two runs never send twice) and sends them. */
export async function deliverPushes(env: Env, sql: Sql): Promise<{ sent: number; gone: number; failed: number }> {
  const sa = pushConfig(env);
  const vapid = webPushConfig(env);
  if (!sa && !vapid) return { sent: 0, gone: 0, failed: 0 };
  const platforms = [...(sa ? ['android'] : []), ...(vapid ? ['web'] : [])];
  // one statement: claim, then the devices of each recipient (a user, or every active user of a role in that workspace)
  const { result: rows } = await asSystem(sql, (tx) => tx<Pending[]>`
    with claimed as (
      update notifications n set pushed_at = now()
       where n.id in (select id from notifications
                       where pushed_at is null and created_at > now() - make_interval(mins => ${MAX_AGE_MIN})
                       order by created_at limit ${BATCH} for update skip locked)
      returning n.id, n.workspace_id, n.user_id, n.role, n.title, n.link
    )
    select c.id::text as id, c.title, c.link, d.token, d.platform
      from claimed c
      join profiles p on p.workspace_id = c.workspace_id and p.active
           and (p.id = c.user_id or (c.user_id is null and c.role is not null and p.role = c.role))
      join push_devices d on d.user_id = p.id and d.platform = any(${platforms})`);
  let sent = 0, gone = 0, failed = 0;
  if (!rows.length) return { sent, gone, failed };
  const bearer = sa && rows.some((r) => r.platform === 'android') ? await accessToken(env, sa) : '';
  const dead: string[] = [];
  for (const p of rows) {
    const r: Result = await (p.platform === 'web' ? sendWeb(vapid!, p) : sendFcm(env, sa!, bearer, p)).catch((e) => {
      console.log('push', (e as Error).message);
      return 'failed' as const;
    });
    if (r === 'ok') sent++; else if (r === 'gone') { gone++; dead.push(p.token); } else failed++;
  }
  if (dead.length) await asSystem(sql, (tx) => tx`delete from push_devices where token = any(${dead})`);
  return { sent, gone, failed };
}

/** After a request that wrote a notification: push it now, on a connection of its own (the request's is closing). */
export function pushSoon(env: Env, exec: ExecutionContext, changed: string[]) {
  if (!changed.includes('notifications') || (!pushConfig(env) && !webPushConfig(env))) return;
  exec.waitUntil((async () => {
    const sql = connect(env);
    try { await deliverPushes(env, sql); }
    catch (e) { console.log('push', (e as Error).message); }
    finally { await sql.end({ timeout: 2 }).catch(() => {}); }
  })());
}
