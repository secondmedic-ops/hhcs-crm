// Outbound mail through a mail server saved in Settings (for example the Hinduja mailbox) instead of Gmail:
// host / port from the settings, STARTTLS on 587 (never in clear), AUTH LOGIN for Exchange-style servers, and the saved
// set replacing the Worker's Gmail values as a whole. Mock server only: no network.
import { describe, expect, it } from 'vitest';
import { overlaySmtp, sendMail, smtpConfig, SmtpError, type Connector } from '../src/services/smtp';

const gmail: any = { SMTP_USERNAME: 'customer.support@secondmedic.com', SMTP_FROM: 'customer.support@secondmedic.com', SMTP_FROM_NAME: 'Second Medic', SMTP_PASSWORD: 'gmail-app-pw' };
const saved = { host: 'mail.hindujahospital.com', port: 587, security: 'starttls', username: 'homecare', password: 'hinduja-pw', from: 'homecare@hindujahospital.com', from_name: 'Hinduja Homecare' };
const fast = { backoffMs: 1, commandTimeoutMs: 50, totalTimeoutMs: 2000 };
const mail = { to: ['patient@example.com'], subject: 'Visit', text: 'Hello' };

/** Exchange-like server: EHLO offers STARTTLS (unless told not to) and AUTH LOGIN only. */
function exchange(opts: { starttls?: boolean; auth?: string } = {}) {
  const log = { addr: null as any, opts: null as any, plain: [] as string[], tls: [] as string[], upgraded: false };
  const connect: Connector = (addr, o) => {
    log.addr = addr; log.opts = o;
    const make = (secure: boolean): any => {
      let ctrl!: ReadableStreamDefaultController<Uint8Array>;
      const readable = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
      const say = (s: string) => ctrl.enqueue(new TextEncoder().encode(s + '\r\n'));
      const lines = secure ? log.tls : log.plain;
      let buf = '', inData = false, authStep = 0;
      const writable = new WritableStream<Uint8Array>({
        write(chunk) {
          buf += new TextDecoder().decode(chunk);
          if (inData) { if (buf.endsWith('\r\n.\r\n')) { lines.push(buf); buf = ''; inData = false; say('250 2.6.0 Queued mail for delivery'); } return; }
          let i;
          while ((i = buf.indexOf('\r\n')) >= 0) {
            const line = buf.slice(0, i); buf = buf.slice(i + 2);
            lines.push(line);
            if (authStep === 1) { authStep = 2; say('334 UGFzc3dvcmQ6'); continue; }
            if (authStep === 2) { authStep = 0; say(atob(line) === saved.password ? '235 2.7.0 Authentication successful' : '535 5.7.3 Authentication unsuccessful'); continue; }
            if (line.startsWith('EHLO')) {
              const caps = secure ? [opts.auth ?? 'AUTH NTLM LOGIN'] : [opts.starttls === false ? 'SIZE 37748736' : 'STARTTLS'];
              say(['250-mail.hindujahospital.com Hello', ...caps.slice(0, -1).map((c) => '250-' + c), '250 ' + caps[caps.length - 1]].join('\r\n'));
            } else if (line === 'STARTTLS') say('220 2.0.0 SMTP server ready');
            else if (line === 'AUTH LOGIN') { authStep = 1; say('334 VXNlcm5hbWU6'); }
            else if (line.startsWith('AUTH PLAIN')) say('504 5.7.4 Unrecognized authentication type');
            else if (line.startsWith('MAIL') || line.startsWith('RCPT')) say('250 2.1.0 OK');
            else if (line === 'DATA') { inData = true; say('354 Start mail input'); }
            else if (line === 'QUIT') say('221 2.0.0 Closing');
          }
        },
      });
      const sock: any = { readable, writable, opened: Promise.resolve({}), close: () => {} };
      if (!secure) sock.startTls = () => { log.upgraded = true; const s = make(true); return s; };
      if (!secure) queueMicrotask(() => say('220 mail.hindujahospital.com Microsoft ESMTP MAIL Service ready'));
      return sock;
    };
    return make(o.secureTransport === 'on');
  };
  return { connect, log };
}

describe('saved mail server (Hinduja mailbox)', () => {
  it('a saved server replaces the whole Gmail set; nothing saved keeps Gmail', () => {
    const e = overlaySmtp(gmail, saved);
    const c = smtpConfig(e);
    expect(c.ok && c.cfg).toMatchObject({ host: 'mail.hindujahospital.com', port: 587, security: 'starttls', username: 'homecare', password: 'hinduja-pw', from: 'homecare@hindujahospital.com', fromName: 'Hinduja Homecare' });
    expect(overlaySmtp(gmail, null)).toBe(gmail);
    expect(overlaySmtp(gmail, { host: '' })).toBe(gmail);
    // a saved host without a password never borrows the Gmail password
    const half = smtpConfig(overlaySmtp(gmail, { ...saved, password: '' }));
    expect(half.ok).toBe(false);
    const g = smtpConfig(gmail);
    expect(g.ok && g.cfg).toMatchObject({ host: 'smtp.gmail.com', port: 465, security: 'ssl' });
  });

  it('refuses port 25 and odd host names before connecting', () => {
    expect(smtpConfig(overlaySmtp(gmail, { ...saved, port: 25 })).ok).toBe(false);
    expect(smtpConfig(overlaySmtp(gmail, { ...saved, host: 'bad host;' })).ok).toBe(false);
  });

  it('587: STARTTLS first, then EHLO again and AUTH LOGIN; nothing secret before TLS', async () => {
    const s = exchange();
    const r = await sendMail(overlaySmtp(gmail, saved), mail, { ...fast, connect: s.connect, debug: 2 });
    expect(r.accepted).toBe(true);
    expect(s.log.addr).toEqual({ hostname: 'mail.hindujahospital.com', port: 587 });
    expect(s.log.opts.secureTransport).toBe('starttls');
    expect(s.log.upgraded).toBe(true);
    expect(s.log.plain).toEqual(['EHLO hhcs-caredesk.workers.dev', 'STARTTLS']);
    expect(s.log.tls.slice(0, 4)).toEqual(['EHLO hhcs-caredesk.workers.dev', 'AUTH LOGIN', btoa('homecare'), btoa('hinduja-pw')]);
    const body = s.log.tls.find((l) => l.includes('MIME-Version'))!;
    expect(body).toContain('From: "Hinduja Homecare" <homecare@hindujahospital.com>');
    expect(body).toContain('@hindujahospital.com>');
    const t = r.transcript!.join('\n');
    expect(t).not.toContain(btoa('hinduja-pw'));
    expect(t).not.toContain(btoa('homecare'));
  });

  it('SSL saved on 587 (live fault, 19 Nov 2026) still goes out by STARTTLS; STARTTLS saved on 465 goes out by SSL', async () => {
    const c587 = smtpConfig(overlaySmtp(gmail, { ...saved, security: 'ssl' }));
    expect(c587.ok && [c587.cfg.port, c587.cfg.security]).toEqual([587, 'starttls']);
    const c465 = smtpConfig(overlaySmtp(gmail, { ...saved, port: 465, security: 'starttls' }));
    expect(c465.ok && [c465.cfg.port, c465.cfg.security]).toEqual([465, 'ssl']);
    const c2525 = smtpConfig(overlaySmtp(gmail, { ...saved, port: 2525, security: 'ssl' }));
    expect(c2525.ok && c2525.cfg.security).toBe('ssl');
    const s = exchange();
    const r = await sendMail(overlaySmtp(gmail, { ...saved, security: 'ssl' }), mail, { ...fast, connect: s.connect });
    expect(r.accepted).toBe(true);
    expect(s.log.opts.secureTransport).toBe('starttls');
    expect(s.log.upgraded).toBe(true);
  });

  it('no STARTTLS offered on 587: refused, no login sent in clear, not retried', async () => {
    const s = exchange({ starttls: false });
    const e = await sendMail(overlaySmtp(gmail, saved), mail, { ...fast, connect: s.connect }).catch((x) => x);
    expect(e).toBeInstanceOf(SmtpError);
    expect(e.step).toBe('starttls');
    expect(e.retryable).toBe(false);
    expect(s.log.plain.some((l) => l.startsWith('AUTH'))).toBe(false);
  });

  it('wrong password: safe error naming the login, no password in it', async () => {
    const s = exchange();
    const e = await sendMail(overlaySmtp(gmail, { ...saved, password: 'wrong' }), mail, { ...fast, connect: s.connect }).catch((x) => x);
    expect(e).toBeInstanceOf(SmtpError);
    expect(e.code).toBe(535);
    expect(e.message).toMatch(/refused the login/);
    expect(e.message).not.toContain('wrong');
  });
});
