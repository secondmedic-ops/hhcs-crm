// Mobile push: the Worker hands every new notification to Firebase (FCM HTTP v1) for the phones of its user or role,
// once, with a lock-screen safe title, and forgets phones Firebase no longer knows. Runs the real sender against a
// database built from the migrations, with Google's two endpoints stubbed.
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import postgres from 'postgres';
import type { Env } from '../src/env';
import { deliverPushes, pushConfig, pushTitle } from '../src/services/push';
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
