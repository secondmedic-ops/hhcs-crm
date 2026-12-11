// Outbound e-mail over SMTP through Cloudflare TCP sockets (cloudflare:sockets; the runtime verifies the server
// certificate, there is no switch to turn that off). Default: Gmail (smtp.gmail.com:465, implicit TLS). A mail server
// saved in Settings > Telephony > Outbound e-mail (integration_settings row 'smtp', for example the Hinduja mailbox)
// replaces the whole Worker set: mailEnv(env, sql) before any send. Port 465 = implicit TLS, 587 = STARTTLS (the
// connection is refused if the server does not offer it, never sent in clear). AUTH PLAIN, else AUTH LOGIN (Exchange).
// Port 25 is blocked on Workers. The inbox reader (services/imap.ts) uses the same saved login with IMAP_HOST.
// - Safe errors: SmtpError carries the step and the SMTP code only, never the password, recipients or message.
// - Bounded retries: connection / timeout / 4xx failures before the message is handed over are retried (3 tries).
//   Once the final "." has been sent, a lost answer is NOT retried (the mail may already be queued): outcome 'unknown'.
// - "accepted" means Gmail accepted the message for delivery. It does not prove it reached an inbox.
// - Debug transcript (level 2) only when a caller asks for it; AUTH, addresses and the message body are redacted.
import type { Sql } from '../db';
import type { Env } from '../env';
import { loadSmtpSettings } from './myoperator-config';

/** A file to attach. base64: either one line (wrapped here) or already in 76-character CRLF lines (used as is). */
export interface MailAttachment { filename: string; contentType: string; base64: string }
export interface Mail { to: string[]; subject: string; text: string; html?: string; replyTo?: string; attachments?: MailAttachment[] }
export interface SmtpResult { accepted: true; attempts: number; response: string; transcript?: string[] }
export interface SmtpSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  opened: Promise<unknown>;
  close(): Promise<void> | void;
  startTls?(): SmtpSocket;
}
export type Connector = (addr: { hostname: string; port: number }, opts: { secureTransport: 'on' | 'starttls'; allowHalfOpen: boolean }) => SmtpSocket;
export interface SendOptions { connect?: Connector; debug?: 0 | 2; commandTimeoutMs?: number; totalTimeoutMs?: number; maxAttempts?: number; backoffMs?: number }

export class SmtpError extends Error {
  constructor(public step: string, public code: number | null, message: string, public retryable: boolean, public ambiguous = false) {
    super(message);
  }
}

export const SMTP_HOST = 'smtp.gmail.com';
export const SMTP_PORT = 465;

export type SmtpSecurity = 'ssl' | 'starttls';
export interface SmtpConfig { host: string; port: number; security: SmtpSecurity; username: string; password: string; from: string; fromName: string }

const HOST = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
export const isHost = (h: string) => HOST.test(h);
/** A login name: an address, DOMAIN\\user or a plain name; no spaces, quotes or control characters. */
export const isLogin = (u: string) => u.length > 0 && u.length <= 254 && /^[^\s\x00-\x1f"]+$/.test(u);
export const isPort = (p: number) => Number.isInteger(p) && p > 0 && p < 65536 && p !== 25;
/** 465 is always implicit TLS and 587 always STARTTLS (RFC 8314 / 6409). SSL saved on 587 opened TLS on a plain-text
 *  port: "TLS connection failed" on every send (19 Nov 2026, mum.hindujahospital.com). Other ports keep the saved choice. */
export const securityForPort = (port: number, chosen: SmtpSecurity): SmtpSecurity =>
  port === 465 ? 'ssl' : port === 587 ? 'starttls' : chosen;

/** Settings for the sender, or the names of what is missing (never the values). */
export function smtpConfig(env: Env): { ok: true; cfg: SmtpConfig } | { ok: false; missing: string[] } {
  const username = (env.SMTP_USERNAME || '').trim();
  const from = (env.SMTP_FROM || '').trim();
  const password = env.SMTP_PASSWORD || '';
  const host = (env.SMTP_HOST || SMTP_HOST).trim().toLowerCase();
  const chosen: SmtpSecurity = env.SMTP_SECURITY === 'starttls' ? 'starttls' : 'ssl';
  const port = Number(env.SMTP_PORT || (chosen === 'starttls' ? 587 : SMTP_PORT));
  const security = securityForPort(port, chosen);
  const missing = [!username && 'SMTP_USERNAME', !from && 'SMTP_FROM', !password && 'SMTP_PASSWORD'].filter(Boolean) as string[];
  if (missing.length) return { ok: false, missing };
  if (!isAddress(from) || !isLogin(username)) return { ok: false, missing: ['valid SMTP_FROM / SMTP_USERNAME'] };
  if (!isHost(host) || !isPort(port)) return { ok: false, missing: ['valid SMTP_HOST / SMTP_PORT'] };
  return { ok: true, cfg: { host, port, security, username, password, from, fromName: (env.SMTP_FROM_NAME || 'Hinduja Care@Home').trim() } };
}

/** Mail server saved in the app (row 'smtp'). */
export type SavedSmtp = { host?: string; port?: number; security?: string; username?: string; password?: string; from?: string; from_name?: string; imap_host?: string; imap_port?: number };

/** The Worker's env with the mail server saved in the app laid over it. A saved host replaces the whole set (never a
 *  Hinduja host with the Gmail password); nothing saved = the Worker's own SMTP_* values. Read in the shared settings
 *  query (myoperator-config), so the minute cron pays no extra query. */
export async function mailEnv(env: Env, sql: Sql): Promise<Env> {
  return overlaySmtp(env, await loadSmtpSettings(sql));
}

export function overlaySmtp(env: Env, s: SavedSmtp | null | undefined): Env {
  if (!s || typeof s.host !== 'string' || !s.host.trim()) return env;
  return {
    ...env,
    SMTP_HOST: s.host.trim(), SMTP_PORT: s.port ? String(s.port) : '', SMTP_SECURITY: s.security === 'starttls' ? 'starttls' : 'ssl',
    SMTP_USERNAME: s.username || '', SMTP_PASSWORD: s.password || '', SMTP_FROM: s.from || '', SMTP_FROM_NAME: s.from_name || env.SMTP_FROM_NAME,
    IMAP_HOST: s.imap_host || '', IMAP_PORT: s.imap_port ? String(s.imap_port) : '',
  } as Env;
}

export const smtpReady = (env: Env) => smtpConfig(env).ok;

const ADDR = /^[^\s<>()",;:\\@]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
export const isAddress = (a: string) => a.length <= 254 && ADDR.test(a);

/** A message that is safe to show or store (no secrets, no addresses, no server text that could echo them). */
export const safeSmtpError = (e: unknown) =>
  e instanceof SmtpError ? e.message : 'E-mail could not be sent (internal error)';

const enc = new TextEncoder();
const b64 = (s: string) => {
  const bytes = enc.encode(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const wrap76 = (s: string) => s.replace(/.{1,76}/g, (m) => m + '\r\n');
const header = (s: string) => {
  if (/[\r\n]/.test(s)) throw new SmtpError('message', null, 'E-mail subject or name contains a line break', false);
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`;
};

/** RFC 5322 message, multipart/alternative when there is HTML; bodies base64 (UTF-8, ₹ and Indian scripts safe). */
export function buildMessage(cfg: Pick<SmtpConfig, 'from' | 'fromName'>, mail: Mail, now = new Date()): string {
  const id = crypto.randomUUID();
  const domain = cfg.from.split('@')[1];
  const name = cfg.fromName.replace(/"/g, '');
  const head = [
    `From: ${/^[\x20-\x7e]*$/.test(name) ? `"${name}"` : header(name)} <${cfg.from}>`,
    `To: ${mail.to.join(', ')}`,
    ...(mail.replyTo && isAddress(mail.replyTo) ? [`Reply-To: ${mail.replyTo}`] : []),
    `Subject: ${header(mail.subject)}`,
    `Date: ${now.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${id}@${domain}>`,
    'MIME-Version: 1.0',
  ];
  const part = (type: string, body: string) => `Content-Type: ${type}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap76(b64(body))}`;
  const boundary = `=_cd_${id.replace(/-/g, '')}`;
  const body = !mail.html ? part('text/plain', mail.text)
    : `Content-Type: multipart/alternative; boundary="${boundary}"\r\n\r\n`
      + `--${boundary}\r\n${part('text/plain', mail.text)}--${boundary}\r\n${part('text/html', mail.html)}--${boundary}--\r\n`;
  if (!mail.attachments?.length) return `${head.join('\r\n')}\r\n${body}`;
  const mixed = `=_cdm_${id.replace(/-/g, '')}`;
  const files = mail.attachments.map((a) => {
    const name = a.filename.replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 120) || 'attachment';
    if (!/^[a-z]+\/[a-z0-9.+-]+$/i.test(a.contentType)) throw new SmtpError('message', null, 'Attachment type is invalid', false);
    const data = /\r\n/.test(a.base64) ? (a.base64.endsWith('\r\n') ? a.base64 : a.base64 + '\r\n') : wrap76(a.base64.replace(/\s+/g, ''));
    return `--${mixed}\r\nContent-Type: ${a.contentType}; name="${name}"\r\nContent-Transfer-Encoding: base64\r\n`
      + `Content-Disposition: attachment; filename="${name}"\r\n\r\n${data}`;
  });
  return `${head.join('\r\n')}\r\nContent-Type: multipart/mixed; boundary="${mixed}"\r\n\r\n--${mixed}\r\n${body}${files.join('')}--${mixed}--\r\n`;
}

/** Send one message. Throws SmtpError (safe message) unless the mail server accepted it. */
export async function sendMail(env: Env, mail: Mail, o: SendOptions = {}): Promise<SmtpResult> {
  const c = smtpConfig(env);
  if (!c.ok) throw new SmtpError('config', null, `E-mail is not configured (missing ${c.missing.join(', ')})`, false);
  const to = [...new Set(mail.to.map((a) => a.trim()).filter(Boolean))];
  if (!to.length) throw new SmtpError('message', null, 'No recipient', false);
  if (to.length > 50) throw new SmtpError('message', null, 'Too many recipients (50 at most)', false);
  if (!to.every(isAddress)) throw new SmtpError('message', null, 'A recipient address is not valid', false);
  const data = buildMessage(c.cfg, { ...mail, to });
  const connect = o.connect ?? ((await import('cloudflare:sockets')).connect as unknown as Connector);
  const max = Math.min(Math.max(o.maxAttempts ?? 3, 1), 5);
  const transcript: string[] | undefined = o.debug === 2 ? [] : undefined;
  let last: SmtpError | null = null;
  for (let attempt = 1; attempt <= max; attempt++) {
    try {
      const response = await session(connect, c.cfg, to, data, o, transcript);
      return { accepted: true, attempts: attempt, response, transcript };
    } catch (e) {
      last = e instanceof SmtpError ? e : new SmtpError('connect', null, 'E-mail server could not be reached', true);
      transcript?.push(`-- attempt ${attempt} failed: ${last.message}`);
      if (!last.retryable || last.ambiguous || attempt === max) break;
      await new Promise((r) => setTimeout(r, (o.backoffMs ?? 1000) * attempt));
    }
  }
  throw last!;
}

async function session(connect: Connector, cfg: SmtpConfig, to: string[], data: string, o: SendOptions, transcript?: string[]): Promise<string> {
  const cmdMs = o.commandTimeoutMs ?? 15000;
  const deadline = Date.now() + (o.totalTimeoutMs ?? 45000);
  let socket: SmtpSocket;
  try {
    socket = connect({ hostname: cfg.host, port: cfg.port }, { secureTransport: cfg.security === 'starttls' ? 'starttls' : 'on', allowHalfOpen: false });
  } catch {
    throw new SmtpError('connect', null, 'E-mail server could not be reached', true);
  }
  let reader = socket.readable.getReader();
  let writer = socket.writable.getWriter();
  const dec = new TextDecoder();
  let buf = '';
  let step = 'connect';
  let dataSent = false;

  const timed = <T>(p: Promise<T>): Promise<T> => {
    const ms = Math.max(1, Math.min(cmdMs, deadline - Date.now()));
    let t: ReturnType<typeof setTimeout>;
    return Promise.race([p, new Promise<T>((_, rej) => { t = setTimeout(() => rej(new SmtpError(step, null, `E-mail server timed out (${step})`, !dataSent, dataSent)), ms); })])
      .finally(() => clearTimeout(t));
  };
  const reply = async (): Promise<{ code: number; text: string }> => {
    const lines: string[] = [];
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        lines.push(line);
        if (/^\d{3}(?: |$)/.test(line)) {
          transcript?.push(`S: ${step === 'auth' ? line.slice(0, 3) + ' [redacted]' : line}`);
          return { code: Number(line.slice(0, 3)), text: lines.join('\n') };
        }
        if (!/^\d{3}-/.test(line)) throw new SmtpError(step, null, `Unexpected answer from the e-mail server (${step})`, !dataSent, dataSent);
        continue;
      }
      if (buf.length > 64 * 1024) throw new SmtpError(step, null, 'E-mail server answer too long', false, dataSent);
      const r = await timed(reader.read()).catch((e) => {
        throw e instanceof SmtpError ? e : new SmtpError(step, null, `E-mail connection failed (${step})`, !dataSent, dataSent);
      });
      if (r.done) throw new SmtpError(step, null, `E-mail server closed the connection (${step})`, !dataSent, dataSent);
      buf += dec.decode(r.value, { stream: true });
    }
  };
  const send = async (line: string, shown = line) => {
    transcript?.push(`C: ${shown}`);
    await timed(writer.write(enc.encode(line + '\r\n'))).catch((e) => {
      throw e instanceof SmtpError ? e : new SmtpError(step, null, `E-mail connection failed (${step})`, !dataSent, dataSent);
    });
  };
  const expect = async (s: string, ok: number[]) => {
    step = s;
    const r = await reply();
    if (!ok.includes(r.code)) {
      const enh = r.text.match(/\b([245]\.\d{1,3}\.\d{1,3})\b/)?.[1];
      const why = s === 'auth' && r.code === 535 ? 'The mail server refused the login (check the username and app password)' : `E-mail server refused ${s}`;
      throw new SmtpError(s, r.code, `${why}: ${r.code}${enh ? ' ' + enh : ''}`, r.code >= 400 && r.code < 500);
    }
    return r;
  };

  try {
    await timed(Promise.resolve(socket.opened)).catch((e) => {
      throw e instanceof SmtpError ? e : new SmtpError('connect', null, 'E-mail server could not be reached (TLS connection failed)', true);
    });
    await expect('greeting', [220]);
    step = 'ehlo'; await send('EHLO hhcs-caredesk.workers.dev');
    let caps = (await expect('ehlo', [250])).text;
    if (cfg.security === 'starttls') {
      if (!/^250[ -]STARTTLS\b/im.test(caps) || !socket.startTls) throw new SmtpError('starttls', null, 'The mail server does not offer STARTTLS on this port (use 465, or ask IT to enable TLS)', false);
      step = 'starttls'; await send('STARTTLS');
      await expect('starttls', [220]);
      try { reader.releaseLock(); } catch {}
      try { writer.releaseLock(); } catch {}
      try { socket = socket.startTls(); } catch { throw new SmtpError('starttls', null, 'TLS could not be started with the mail server', true); }
      reader = socket.readable.getReader();
      writer = socket.writable.getWriter();
      buf = '';
      step = 'ehlo'; await send('EHLO hhcs-caredesk.workers.dev');
      caps = (await expect('ehlo', [250])).text;
    }
    const auth = caps.match(/^250[ -]AUTH[ =](.*)$/im)?.[1].toUpperCase().split(/\s+/) || [];
    if (auth.includes('PLAIN') || !auth.includes('LOGIN')) {
      step = 'auth'; await send(`AUTH PLAIN ${b64(`\0${cfg.username}\0${cfg.password}`)}`, 'AUTH PLAIN [redacted]');
    } else {
      step = 'auth'; await send('AUTH LOGIN');
      await expect('auth', [334]);
      await send(b64(cfg.username), '[redacted]');
      await expect('auth', [334]);
      await send(b64(cfg.password), '[redacted]');
    }
    await expect('auth', [235]);
    step = 'mail'; await send(`MAIL FROM:<${cfg.from}>`, 'MAIL FROM:<[sender]>');
    await expect('mail', [250]);
    for (const r of to) { step = 'rcpt'; await send(`RCPT TO:<${r}>`, 'RCPT TO:<[redacted]>'); await expect('rcpt', [250, 251]); }
    step = 'data'; await send('DATA');
    await expect('data', [354]);
    const body = data.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
    transcript?.push(`C: [message redacted, ${body.length} bytes]`);
    transcript?.push('C: .');
    dataSent = true;
    step = 'message';
    await timed(writer.write(enc.encode(body + (body.endsWith('\r\n') ? '' : '\r\n') + '.\r\n'))).catch((e) => {
      throw e instanceof SmtpError ? e : new SmtpError('message', null, 'E-mail connection failed while sending (outcome unknown)', false, true);
    });
    const done = await expect('message', [250]);
    step = 'quit';
    await send('QUIT').then(() => reply()).catch(() => {});
    return done.text.split('\n').pop()!.slice(0, 120);
  } catch (e) {
    if (e instanceof SmtpError && e.ambiguous && !/unknown/.test(e.message)) e.message += ' (outcome unknown, not retried)';
    throw e;
  } finally {
    try { reader.releaseLock(); } catch {}
    try { writer.releaseLock(); } catch {}
    try { await socket.close(); } catch {}
  }
}
