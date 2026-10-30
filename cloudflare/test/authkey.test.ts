// WhatsApp through AuthKey.io (services/authkey.ts): template values in order, the send request AuthKey documents,
// refusals without provider data, and incoming chats turned into message events whatever the field names.
import { afterEach, expect, test, vi } from 'vitest';
import type { Env } from '../src/env';
import { authkeyEvent, forwardAuthKey, replyValue, sendAuthKey, templateValues } from '../src/services/authkey';
import { sendWhatsApp } from '../src/services/myoperator';
import { wabaConfiguration } from '../src/services/myoperator-config';

vi.mock('../src/services/live', () => ({ notifyLive: vi.fn() }));
afterEach(() => vi.unstubAllGlobals());
const env = { AUTHKEY_API_KEY: ' ak-secret ' } as Env;

test('template values come back in template order; no placeholders or no match gives none', () => {
  expect(templateValues('Dear {{patient_name}}, your case {{case_no}} is booked.', 'Dear Meera Joshi, your case HHC-12 is booked.'))
    .toEqual(['Meera Joshi', 'HHC-12']);
  expect(templateValues('Thank you for calling.', 'Thank you for calling.')).toEqual([]);
  expect(templateValues('Dear {{a}}, hi', 'Something else')).toEqual([]);
});

test('an AuthKey key makes AuthKey the WhatsApp provider', () => {
  expect(wabaConfiguration(env)).toMatchObject({ provider: 'authkey', status: 'configured', missing: [] });
  expect(wabaConfiguration({ MYOPERATOR_COMPANY_ID: 'c' } as Env)).toMatchObject({ provider: 'myoperator', status: 'missing_credentials' });
});

test('templates go to AuthKey by wid with Basic auth and positional values; the log id comes back', async () => {
  const fetch = vi.fn(async () => Response.json({ Message: 'Submitted Successfully', LogID: 'L123' }));
  vi.stubGlobal('fetch', fetch);
  const r = await sendWhatsApp(env, { to: '+919811122233', text: 'Dear Meera, case HHC-1', templateName: '53333', templateBody: 'Dear {{name}}, case {{case_no}}' });
  expect(r).toMatchObject({ id: 'L123', via: 'authkey' });
  const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe('https://console.authkey.io/restapi/requestjson.php');
  expect(init.headers).toMatchObject({ Authorization: 'Basic ak-secret' });
  expect(JSON.parse(String(init.body))).toEqual({ country_code: '91', mobile: '9811122233', wid: '53333', type: 'text', bodyValues: { 1: 'Meera', 2: 'HHC-1' } });
});

test('typed replies go through the reply template as its one value, and a refusal never repeats the number', async () => {
  await expect(sendWhatsApp(env, { to: '+919811122233', text: 'Hello' })).rejects.toThrow(/reply template WID/);
  const fetch0 = vi.fn(async () => Response.json({ Message: 'Submitted Successfully', LogID: 'R1' }));
  vi.stubGlobal('fetch', fetch0);
  const r = await sendWhatsApp({ ...env, AUTHKEY_REPLY_WID: '60001' }, { to: '+919811122233', text: 'Hi Pritesh,\n\nHow can I   help you?' });
  expect(r).toMatchObject({ id: 'R1', via: 'authkey' });
  expect(JSON.parse(String((fetch0.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toMatchObject({ wid: '60001', bodyValues: { 1: 'Hi Pritesh, | How can I help you?' } });
  expect(replyValue('a'.repeat(2000))).toHaveLength(1024);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ Message: 'Invalid template for 919811122233' })));
  const err = await sendAuthKey(env, { to: '+919811122233', wid: '1' }).catch((e) => e as Error);
  expect(err.message).toMatch(/AuthKey refused the message/);
  expect(err.message).not.toMatch(/9811122233/);
});

test('incoming chats become message events from the usual field names', () => {
  const a = authkeyEvent({ mobile: '9811122233', country_code: '91', message: 'Need a nurse', name: 'Meera', message_id: 'w1' });
  expect(a).toMatchObject({ event_id: 'ak:w1', event_type: 'message.received', customer_identifier: '+919811122233',
    payload: { id: 'w1', profile: { name: 'Meera' }, data: { context: { body: 'Need a nurse' } } } });
  expect(a!.fields).toEqual(['mobile', 'country_code', 'message', 'name', 'message_id']);
  // AuthKey's own nested post (WhatsApp Conversation webhook): sender, text and id inside eventContent / events
  const nested = authkeyEvent({ channel: 'WABA', appDetails: { type: 'LIVE' }, recipient: { to: '919082078172' },
    events: { eventType: 'User initiated', timestamp: '1793360134', date: '2026-10-30', mid: 'mid-1' },
    eventContent: { message: { from: '919811122233', id: 'wamid.X', to: '919082078172', contentType: 'text', text: { body: 'Need ICU nurse' }, senderName: 'Meera' } },
    aCode: 'x', media_url: '' });
  expect(nested).toMatchObject({ event_id: 'ak:mid-1', event_type: 'message.received', customer_identifier: '+919811122233',
    payload: { profile: { name: 'Meera' }, data: { context: { body: 'Need ICU nurse' } } } });
  expect(nested!.fields).toContain('eventContent.message.text.body');
  const delivered = authkeyEvent({ channel: 'WABA', recipient: { to: '919811122233' }, events: { eventType: 'DELIVERY EVENTS', mid: 'L9' },
    notificationAttributes: { status: 'delivered' }, eventContent: {}, media_url: '' });
  // a delivery report updates the sent message by its id; the recipient is never taken as a sender
  expect(delivered).toMatchObject({ event_type: 'message.status', customer_identifier: null, payload: { id: 'L9', status: 'delivered' } });
  const b = authkeyEvent({ data: { from: '919811122233', text: { body: 'Hi' }, id: 'w2' } });
  expect(b).toMatchObject({ event_type: 'message.received', customer_identifier: '+919811122233', payload: { data: { context: { body: 'Hi' } } } });
  const st = authkeyEvent({ Mobile: '9811122233', Status: 'Delivered', 'Log ID': 'L123', Time: '2026-10-30 14:00:00' });
  expect(st).toMatchObject({ event_type: 'message.status', payload: { id: 'L123', status: 'delivered' } });
  expect(authkeyEvent({ hello: 'world' })).toBeNull();
});

test('each AuthKey post is passed on unchanged to the previous webhook, without the CareDesk key', async () => {
  const fetch = vi.fn(async () => new Response('', { status: 302 }));
  vi.stubGlobal('fetch', fetch);
  const url = new URL('https://caredesk.example/webhooks/authkey?key=secret-hook&Mobile=9811122233&Status=read');
  const st = await forwardAuthKey('https://script.google.com/macros/s/abc/exec', 'POST', 'application/x-www-form-urlencoded', 'mobile=9811122233&message=Hi', url);
  expect(st).toBe(302);
  const [to, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(to).toBe('https://script.google.com/macros/s/abc/exec?Mobile=9811122233&Status=read');
  expect(init).toMatchObject({ method: 'POST', redirect: 'manual', body: 'mobile=9811122233&message=Hi', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  expect(await forwardAuthKey('http://plain.example/x', 'POST', '', '', url)).toBeNull(); // https only
  expect(fetch).toHaveBeenCalledTimes(1);
});
