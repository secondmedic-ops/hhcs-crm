// Mobile push: the Worker hands every new notification to Firebase (FCM HTTP v1, Android app) and to Web Push (iPhone
// home-screen app, browsers) for the devices of its user or role,
// once, with a lock-screen safe title, and forgets phones Firebase no longer knows. Runs the real sender against a
// database built from the migrations, with Google's two endpoints stubbed.
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import postgres from 'postgres';
import type { Env } from '../src/env';
import { deliverPushes, encryptWebPush, parseSubscription, pushClientConfig, pushConfig, pushTitle, vapidAuthorization, webPushConfig } from '../src/services/push';
// @ts-expect-error plain JS helper
import { startLocalDb } from './local-db.mjs';

let db: { url: string; stop: () => Promise<void> };
beforeAll(async () => { db = await startLocalDb({ root: new URL('../../', import.meta.url).pathname, port: 54333 }); }, 240000);
afterAll(async () => { vi.unstubAllGlobals(); await db?.stop(); });

const b64 = (buf: ArrayBuffer) => Buffer.from(buf).toString('base64');

test('titles hide phone numbers; a bad or missing service account means no push', () => {
  expect(pushTitle('Incoming call · +91 98200 12345')).toBe('Incoming call · …');
  expect(pushTitle('Case passed to you · HHC-261209-00001')).toBe('Case passed to you · HHC-261209-00001');
  expect(pushTitle('Missed call 9820012345 · HHC-261209-00002')).toBe('Missed call … · HHC-261209-00002');
  expect(pushConfig({} as Env)).toBeNull();
  expect(pushConfig({ FCM_SERVICE_ACCOUNT: '{not json' } as Env)).toBeNull();
});

test('new notifications go to the phones of their user or role, once; unknown phones are removed', async () => {
  const keys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const pem = '-----BEGIN PRIVATE KEY-----\n' + b64(await crypto.subtle.exportKey('pkcs8', keys.privateKey)) + '\n-----END PRIVATE KEY-----\n';
  const env = {
    DATABASE_URL: db.url,
    FCM_SERVICE_ACCOUNT: JSON.stringify({ project_id: 'caredesk-test', client_email: 'push@caredesk-test.iam.gserviceaccount.com', private_key: pem }),
    FCM_TOKEN_URL: 'https://oauth.test/token', FCM_SEND_URL: 'https://fcm.test/send',
  } as unknown as Env;

  const sends: any[] = [];
  let assertion = '';
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url === 'https://oauth.test/token') {
      assertion = new URLSearchParams(String(init.body)).get('assertion') || '';
      return new Response(JSON.stringify({ access_token: 'ya29.test', expires_in: 3600 }));
    }
    const body = JSON.parse(String(init.body));
    sends.push({ auth: (init.headers as Record<string, string>).Authorization, ...body.message });
    if (body.message.token.startsWith('gone-')) return new Response(JSON.stringify({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }), { status: 404 });
    return new Response(JSON.stringify({ name: 'projects/caredesk-test/messages/1' }));
  }));

  const sql = postgres(db.url, { max: 1, onnotice: () => {} });
  try {
    const [ws] = await sql`select id from workspaces where code = 'HHC'`;
    const coord = 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3', coord2 = 'c4c4c4c4-c4c4-4c4c-8c4c-c4c4c4c4c4c4', agent = 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3';
    await sql`insert into profiles (id, workspace_id, full_name, role, active) values
      (${coord}, ${ws.id}, 'Coord Push', 'coordinator', true), (${coord2}, ${ws.id}, 'Coord Gone', 'coordinator', true),
      (${agent}, ${ws.id}, 'Agent Push', 'agent', true)`;
    await sql`insert into push_devices (workspace_id, user_id, token) values
      (${ws.id}, ${coord}, ${'tok-coord-' + 'a'.repeat(30)}), (${ws.id}, ${coord2}, ${'gone-coord2-' + 'b'.repeat(30)}),
      (${ws.id}, ${agent}, ${'tok-agent-' + 'c'.repeat(30)})`;
    await sql`delete from notifications`;
    const [mine] = await sql`insert into notifications (workspace_id, user_id, kind, title, body, link)
      values (${ws.id}, ${coord}, 'case_handoff', 'Case passed to you · HHC-1', 'Patient details stay in the CRM', '/cases/x') returning id`;
    await sql`insert into notifications (workspace_id, role, kind, title, link)
      values (${ws.id}, 'coordinator', 'case_handoff', 'Case waiting for a coordinator · HHC-2', '/cases/y')`;
    await sql`insert into notifications (workspace_id, user_id, kind, title, created_at)
      values (${ws.id}, ${agent}, 'info', 'Old notice', now() - interval '1 hour')`;

    const r = await deliverPushes(env, sql);
    // coord: own notice + role notice; coord2: role notice (phone gone); the agent's old notice is too old to push
    expect(r).toEqual({ sent: 2, gone: 1, failed: 0 });
    expect(sends.every((s) => s.auth === 'Bearer ya29.test')).toBe(true);
    const own = sends.find((s) => s.data.id === mine.id);
    expect(own).toMatchObject({ token: 'tok-coord-' + 'a'.repeat(30), notification: { title: 'Case passed to you · HHC-1', body: 'Open CareDesk to view.' },
      data: { link: '/cases/x' }, android: { priority: 'high', notification: { channel_id: 'caredesk' } } });
    expect(JSON.stringify(sends)).not.toContain('Patient details');

    // the service-account JWT is signed with its key, for Firebase messaging
    const [h, p, s] = assertion.split('.');
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', keys.publicKey, Buffer.from(s, 'base64url'), new TextEncoder().encode(h + '.' + p));
    expect(ok).toBe(true);
    expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toMatchObject({ iss: 'push@caredesk-test.iam.gserviceaccount.com', scope: 'https://www.googleapis.com/auth/firebase.messaging' });

    // the phone Firebase no longer knows is removed; a second run sends nothing again
    expect((await sql`select user_id from push_devices order by token`).map((x) => x.user_id).sort()).toEqual([agent, coord].sort());
    sends.length = 0;
    expect(await deliverPushes(env, sql)).toEqual({ sent: 0, gone: 0, failed: 0 });
    expect(sends).toEqual([]);

    // without Firebase set up nothing is read or sent
    await sql`insert into notifications (workspace_id, user_id, kind, title) values (${ws.id}, ${coord}, 'info', 'Later')`;
    expect(await deliverPushes({ DATABASE_URL: db.url } as unknown as Env, sql)).toEqual({ sent: 0, gone: 0, failed: 0 });
    expect((await sql`select count(*)::int n from notifications where pushed_at is null`)[0].n).toBeGreaterThan(0);
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 240000);

// ---------------------------------------------------------------- Web Push (iPhone home-screen app, browsers)

/** Receiver side of RFC 8291 / 8188 (what the phone's browser does), to check what the Worker sends. */
async function decryptWebPush(body: Uint8Array, ua: CryptoKeyPair, auth: Uint8Array): Promise<string> {
  const salt = body.slice(0, 16), idlen = body[20], asPublic = body.slice(21, 21 + idlen), cipher = body.slice(21 + idlen);
  expect(new DataView(body.buffer, body.byteOffset).getUint32(16)).toBe(4096);
  const uaPublic = new Uint8Array(await crypto.subtle.exportKey('raw', ua.publicKey));
  const asKey = await crypto.subtle.importKey('raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey } as EcdhKeyDeriveParams, ua.privateKey, 256));
  const hk = async (s: Uint8Array, ikm: Uint8Array, info: Uint8Array, n: number) => new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: s, info }, await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), n * 8));
  const enc = new TextEncoder();
  const ikm = await hk(auth, shared, Buffer.concat([enc.encode('WebPush: info\0'), uaPublic, asPublic]), 32);
  const cek = await hk(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hk(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce },
    await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']), cipher));
  expect(plain[plain.length - 1]).toBe(2); // last record, no padding
  return new TextDecoder().decode(plain.slice(0, -1));
}

async function browserSubscription(endpoint: string) {
  const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const p256dh = Buffer.from(await crypto.subtle.exportKey('raw', ua.publicKey)).toString('base64url');
  return { ua, auth, token: JSON.stringify({ endpoint, keys: { p256dh, auth: Buffer.from(auth).toString('base64url') } }) };
}

async function vapidPair() {
  const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', k.privateKey);
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', k.publicKey)).toString('base64url');
  return { verifyKey: k.publicKey, secret: JSON.stringify({ publicKey, privateKey: jwk.d, subject: 'mailto:ops@caredesk.test' }), publicKey };
}

test('web push: only https subscriptions; config needs a valid key pair; the app is told the public key', async () => {
  const v = await vapidPair();
  expect(webPushConfig({ WEB_PUSH_VAPID: v.secret } as Env)?.publicKey).toBe(v.publicKey);
  expect(webPushConfig({ WEB_PUSH_VAPID: '{"publicKey":"abc","privateKey":"def"}' } as Env)).toBeNull();
  expect(pushClientConfig({ WEB_PUSH_VAPID: v.secret } as Env)).toEqual({ android: false, webPushKey: v.publicKey });
  expect(pushClientConfig({} as Env)).toEqual({ android: false, webPushKey: null });
  const ok = await browserSubscription('https://web.push.apple.com/abc');
  expect(parseSubscription(ok.token)?.endpoint).toBe('https://web.push.apple.com/abc');
  expect(parseSubscription(ok.token.replace('https://', 'http://'))).toBeNull();
  expect(parseSubscription('not json')).toBeNull();
});

test('web push: payload is encrypted for the device (RFC 8291) and signed with the VAPID key (RFC 8292)', async () => {
  const sub = await browserSubscription('https://fcm.googleapis.com/fcm/send/xyz');
  const body = await encryptWebPush(JSON.parse(sub.token), '{"title":"Case passed to you"}');
  expect(await decryptWebPush(body, sub.ua, sub.auth)).toBe('{"title":"Case passed to you"}');

  const v = await vapidPair();
  const header = await vapidAuthorization(webPushConfig({ WEB_PUSH_VAPID: v.secret } as Env)!, 'https://fcm.googleapis.com/fcm/send/xyz');
  const [, jwt, k] = header.match(/^vapid t=([^,]+), k=(.+)$/)!;
  expect(k).toBe(v.publicKey);
  const [h, p, s] = jwt.split('.');
  expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, v.verifyKey, Buffer.from(s, 'base64url'), new TextEncoder().encode(h + '.' + p))).toBe(true);
  expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toMatchObject({ aud: 'https://fcm.googleapis.com', sub: 'mailto:ops@caredesk.test' });
});

test('web push: iPhone / browser devices get each notice once; a dropped subscription is removed; Android only with Firebase', async () => {
  const v = await vapidPair();
  const env = { DATABASE_URL: db.url, WEB_PUSH_VAPID: v.secret } as unknown as Env;
  const phone = await browserSubscription('https://web.push.apple.com/phone-1');
  const old = await browserSubscription('https://web.push.apple.com/phone-gone');
  const posts: { url: string; headers: Record<string, string>; body: Uint8Array }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    posts.push({ url, headers: init.headers as Record<string, string>, body: new Uint8Array(init.body as Uint8Array) });
    return new Response(null, { status: url.endsWith('phone-gone') ? 410 : 201 });
  }));

  const sql = postgres(db.url, { max: 1, onnotice: () => {} });
  try {
    const [ws] = await sql`select id from workspaces where code = 'HHC'`;
    const disp = 'd5d5d5d5-d5d5-4d5d-8d5d-d5d5d5d5d5d5', disp2 = 'd6d6d6d6-d6d6-4d6d-8d6d-d6d6d6d6d6d6';
    await sql`insert into profiles (id, workspace_id, full_name, role, active) values
      (${disp}, ${ws.id}, 'Disp iPhone', 'dispatcher', true), (${disp2}, ${ws.id}, 'Disp Gone', 'dispatcher', true)`;
    await sql`insert into push_devices (workspace_id, user_id, token, platform) values
      (${ws.id}, ${disp}, ${phone.token}, 'web'), (${ws.id}, ${disp2}, ${old.token}, 'web'),
      (${ws.id}, ${disp}, ${'tok-android-disp-' + 'd'.repeat(30)}, 'android')`;
    await sql`delete from notifications`;
    const [n] = await sql`insert into notifications (workspace_id, role, kind, title, body, link)
      values (${ws.id}, 'dispatcher', 'partner_needed', 'Partner needed · call 98200 12345', 'Patient details stay in the CRM', '/cases/z') returning id`;

    // Web Push only: the Android phone is left alone (no Firebase key), both web devices are tried, the dropped one goes
    expect(await deliverPushes(env, sql)).toEqual({ sent: 1, gone: 1, failed: 0 });
    expect(posts.map((x) => x.url).sort()).toEqual(['https://web.push.apple.com/phone-1', 'https://web.push.apple.com/phone-gone']);
    const sent = posts.find((x) => x.url.endsWith('phone-1'))!;
    expect(sent.headers).toMatchObject({ 'Content-Encoding': 'aes128gcm', TTL: '86400', Urgency: 'high' });
    expect(sent.headers.Authorization).toMatch(/^vapid t=.+, k=/);
    const payload = JSON.parse(await decryptWebPush(sent.body, phone.ua, phone.auth));
    expect(payload).toEqual({ id: n.id, title: 'Partner needed · call …', body: 'Open CareDesk to view.', link: '/cases/z' });
    expect(Buffer.from(sent.body).toString()).not.toContain('Partner');
    expect((await sql`select platform from push_devices where user_id in (${disp}, ${disp2}) order by platform`).map((r) => r.platform)).toEqual(['android', 'web']);

    // once only
    posts.length = 0;
    expect(await deliverPushes(env, sql)).toEqual({ sent: 0, gone: 0, failed: 0 });
    expect(posts).toEqual([]);
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 240000);

test('keyless Firebase (Workload Identity Federation): own signed token -> STS -> send-only account -> push', async () => {
  const keys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const pem = '-----BEGIN PRIVATE KEY-----\n' + b64(await crypto.subtle.exportKey('pkcs8', keys.privateKey)) + '\n-----END PRIVATE KEY-----\n';
  const secret = {
    type: 'workload_identity', project_id: 'caredesk-test', service_account_email: 'caredesk-push@caredesk-test.iam.gserviceaccount.com',
    audience: '//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/caredesk/providers/cloudflare-worker',
    jwt_audience: 'caredesk-push', issuer: 'https://caredesk.test', subject: 'caredesk-worker', kid: 'k1', private_key: pem,
  };
  expect(pushConfig({ FCM_SERVICE_ACCOUNT: JSON.stringify(secret) } as Env)).toMatchObject({ kind: 'keyless', project_id: 'caredesk-test' });
  expect(pushConfig({ FCM_SERVICE_ACCOUNT: JSON.stringify({ ...secret, kid: '' }) } as Env)).toBeNull();
  expect(pushClientConfig({ FCM_SERVICE_ACCOUNT: JSON.stringify(secret) } as Env).android).toBe(true);

  const env = { DATABASE_URL: db.url, FCM_SERVICE_ACCOUNT: JSON.stringify(secret),
    FCM_STS_URL: 'https://sts.test/token', FCM_IAM_URL: 'https://iam.test/generate', FCM_SEND_URL: 'https://fcm.test/send' } as unknown as Env;
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url === 'https://sts.test/token') return new Response(JSON.stringify({ access_token: 'fed-token', token_type: 'Bearer' }));
    if (url === 'https://iam.test/generate') return new Response(JSON.stringify({ accessToken: 'ya29.keyless', expireTime: new Date(Date.now() + 3600e3).toISOString() }));
    return new Response(JSON.stringify({ name: 'projects/caredesk-test/messages/2' }));
  }));

  const sql = postgres(db.url, { max: 1, onnotice: () => {} });
  try {
    const [ws] = await sql`select id from workspaces where code = 'HHC'`;
    const sup = 'e7e7e7e7-e7e7-4e7e-8e7e-e7e7e7e7e7e7';
    await sql`insert into profiles (id, workspace_id, full_name, role, active) values (${sup}, ${ws.id}, 'Sup Android', 'supervisor', true)`;
    await sql`insert into push_devices (workspace_id, user_id, token, platform) values (${ws.id}, ${sup}, ${'tok-sup-' + 'e'.repeat(30)}, 'android')`;
    await sql`delete from notifications`;
    await sql`insert into notifications (workspace_id, user_id, kind, title, link) values (${ws.id}, ${sup}, 'escalation', 'Escalation · HHC-9', '/cases/q')`;

    expect(await deliverPushes(env, sql)).toEqual({ sent: 1, gone: 0, failed: 0 });
    // 1. Google's STS gets a JWT signed with the Worker's own key, for the pool's provider
    const sts = JSON.parse(String(calls[0].init.body));
    expect(sts).toMatchObject({ audience: secret.audience, subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt' });
    const [h, p, s] = sts.subjectToken.split('.');
    expect(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', keys.publicKey, Buffer.from(s, 'base64url'), new TextEncoder().encode(h + '.' + p))).toBe(true);
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toMatchObject({ alg: 'RS256', kid: 'k1' });
    expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toMatchObject({ iss: 'https://caredesk.test', sub: 'caredesk-worker', aud: 'caredesk-push' });
    // 2. the federated token asks for a messaging-only token of the send-only account
    expect((calls[1].init.headers as Record<string, string>).Authorization).toBe('Bearer fed-token');
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ scope: ['https://www.googleapis.com/auth/firebase.messaging'], lifetime: '3600s' });
    // 3. the push itself uses that token
    expect(calls[2].url).toBe('https://fcm.test/send');
    expect((calls[2].init.headers as Record<string, string>).Authorization).toBe('Bearer ya29.keyless');
  } finally {
    await sql.end({ timeout: 2 });
  }
}, 240000);
