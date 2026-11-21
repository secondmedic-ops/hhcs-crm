// Inbox reader (services/imap.ts) against a MOCK IMAP server: the saved mailbox (homecare@hindujahospital.com), new mail
// found by UID (never by unread flags, never marking anything read), first run starts from now.
import { describe, expect, it, vi } from 'vitest';
import { syncGmailInbox, imapConfig, type ImapState } from '../src/services/imap';
import type { Connector } from '../src/services/smtp';
import { DEFAULT_EMAIL_INTAKE_SETTINGS } from '../src/services/email-intake';

vi.mock('../src/services/email', () => ({
  ingestParsedEmail: vi.fn(async () => ['interactions', 'cases']),
}));

const PASSWORD = 'hinduja app pw';
const env: any = {
  SMTP_HOST: 'mail.hindujahospital.com', SMTP_PORT: '465', SMTP_SECURITY: 'ssl',
  IMAP_HOST: 'mail.hindujahospital.com', IMAP_PORT: '993',
  SMTP_USERNAME: 'homecare@hindujahospital.com', SMTP_FROM: 'homecare@hindujahospital.com', SMTP_FROM_NAME: 'Hinduja Homecare',
  SMTP_PASSWORD: PASSWORD, DEFAULT_WORKSPACE_CODE: 'HHC',
};
const at = (last: number, uidvalidity = '7'): ImapState => ({ host: 'mail.hindujahospital.com', user: 'homecare@hindujahospital.com', uidvalidity, last_uid: last });
const fast = { commandTimeoutMs: 300, totalTimeoutMs: 3000 };

function mockImapServer(opts: { loginFail?: boolean; uids?: number[]; uidNext?: number; uidValidity?: string; rawMessage?: string } = {}) {
  const log: string[] = [];
  let addr: any = null;
  const connect: Connector = (a) => {
    addr = a;
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const readable = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
    const writeLine = (s: string) => ctrl.enqueue(new TextEncoder().encode(s + '\r\n'));
    let buf = '';
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        buf += new TextDecoder().decode(chunk);
        let i;
        while ((i = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          log.push(line);
          const [tag, cmd] = line.split(' ');
          if (cmd === 'LOGIN') writeLine(opts.loginFail ? `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials` : `${tag} OK LOGIN completed`);
          else if (cmd === 'SELECT') writeLine(`* 5 EXISTS\r\n* OK [UIDVALIDITY ${opts.uidValidity ?? '7'}] UIDs valid\r\n* OK [UIDNEXT ${opts.uidNext ?? 120}] next\r\n${tag} OK [READ-WRITE] SELECT completed`);
          else if (cmd === 'UID' && line.includes(' SEARCH ')) writeLine(`* SEARCH ${(opts.uids ?? [101]).join(' ')}\r\n${tag} OK SEARCH completed`);
          else if (cmd === 'UID' && line.includes('FETCH')) {
            const raw = opts.rawMessage ?? 'From: patient@example.com\r\nTo: homecare@hindujahospital.com\r\nSubject: Need care [HHC-261021-00001]\r\n\r\nHello, please update.';
            const bytes = new TextEncoder().encode(raw);
            writeLine(`* 1 FETCH (UID 101 BODY[] {${bytes.length}}`);
            ctrl.enqueue(bytes);
            writeLine(`)\r\n${tag} OK FETCH completed`);
          } else if (cmd === 'LOGOUT') writeLine(`* BYE\r\n${tag} OK LOGOUT completed`);
          else writeLine(`${tag} BAD unexpected`);
        }
      },
    });
    queueMicrotask(() => writeLine('* OK The Microsoft Exchange IMAP4 service is ready.'));
    return { readable, writable, opened: Promise.resolve({}), close: () => {} };
  };
  return { connect, log, addr: () => addr };
}

const run = (s: ReturnType<typeof mockImapServer>, state: ImapState | null, extra: Record<string, unknown> = {}) => {
  const saved: ImapState[] = [];
  const res = syncGmailInbox(env, vi.fn() as any, undefined, { connect: s.connect, ...fast, state, saveState: async (x) => { saved.push(x); }, ...extra });
  return res.then((r) => ({ r, saved }));
};

describe('Inbox reader (saved mailbox, IMAP)', () => {
  it('needs the IMAP host: nothing configured means nothing is read', () => {
    expect(imapConfig({ ...env, IMAP_HOST: '' }).ok).toBe(false);
    expect(imapConfig({}).ok).toBe(false);
    const c = imapConfig(env);
    expect(c.ok && [c.host, c.port, c.username]).toEqual(['mail.hindujahospital.com', 993, 'homecare@hindujahospital.com']);
  });

  it('first run starts from now: remembers UIDNEXT - 1 and imports no old mail', async () => {
    const s = mockImapServer({ uidNext: 5000 });
    const { r, saved } = await run(s, null);
    expect(r.ok).toBe(true);
    expect(r.fetched).toBe(0);
    expect(saved).toEqual([at(4999)]);
    expect(s.log.some((l) => l.includes('FETCH'))).toBe(false);
    expect(s.addr()).toEqual({ hostname: 'mail.hindujahospital.com', port: 993 });
  });

  it('new mail after the last UID is ingested, the position saved, and nothing is marked read', async () => {
    const s = mockImapServer({ uids: [101] });
    const { r, saved } = await run(s, at(100));
    expect(r).toMatchObject({ ok: true, checked: 1, fetched: 1, skipped: 0 });
    const login = s.log.find((l) => l.includes('LOGIN'))!;
    expect(login).toContain('homecare@hindujahospital.com');
    expect(s.log.some((l) => l.includes('UID SEARCH UID 101:*'))).toBe(true);
    expect(s.log.some((l) => l.includes('BODY.PEEK[]'))).toBe(true);
    expect(s.log.some((l) => /STORE|\\Seen/.test(l))).toBe(false);
    expect(saved).toEqual([at(101)]);
  });

  it('"n:*" answering with an old UID fetches nothing and saves nothing', async () => {
    const s = mockImapServer({ uids: [100] });
    const { r, saved } = await run(s, at(100));
    expect(r).toMatchObject({ ok: true, checked: 0, fetched: 0 });
    expect(saved).toEqual([]);
  });

  it('mail from the mailbox itself is skipped but still moves the position on', async () => {
    const s = mockImapServer({ uids: [102], rawMessage: 'From: homecare@hindujahospital.com\r\nSubject: Outbound copy\r\n\r\nTest' });
    const { r, saved } = await run(s, at(101));
    expect(r).toMatchObject({ ok: true, checked: 1, fetched: 0, skipped: 1 });
    expect(saved).toEqual([at(102)]);
  });

  it('server reset its UIDs (UIDVALIDITY changed): starts again from now', async () => {
    const s = mockImapServer({ uidValidity: '8', uidNext: 40, uids: [1, 2, 3] });
    const { r, saved } = await run(s, at(100, '7'));
    expect(r.fetched).toBe(0);
    expect(saved).toEqual([at(39, '8')]);
  });

  it('safe error when the server refuses the login, password never in it', async () => {
    const s = mockImapServer({ loginFail: true });
    const { r } = await run(s, at(100));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/refused IMAP login/i);
    expect(r.error).not.toContain(PASSWORD);
  });

  it('intake Off: the inbox is not opened and Check mail says why (not "up to date")', async () => {
    const s = mockImapServer({ uids: [101] });
    const { r } = await run(s, at(100), { intakeSettings: { ...DEFAULT_EMAIL_INTAKE_SETTINGS, mode: 'off' } });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/intake is Off/);
    expect(s.addr()).toBeNull();
  });

  it('the inbox being read is the intake mailbox, even when Email intake names another address', async () => {
    const s = mockImapServer({ uids: [101], rawMessage: 'From: patient@example.com\r\nTo: other-team@hindujahospital.com\r\nSubject: Re: Visit [HHC-261021-00001]\r\n\r\nThanks' });
    const { r } = await run(s, at(100), { intakeSettings: { ...DEFAULT_EMAIL_INTAKE_SETTINGS, mode: 'on', mailbox: 'someone-else@hindujahospital.com' } });
    expect(r).toMatchObject({ ok: true, checked: 1, fetched: 1, skipped: 0 });
  });

  it('a backlog is read oldest first, a few a minute, and the rest waits for the next run', async () => {
    const many = Array.from({ length: 50000 }, (_, i) => i + 101);
    const s = mockImapServer({ uids: many });
    const { r, saved } = await run(s, at(100), { maxMessages: 5 });
    expect(r).toMatchObject({ ok: true, checked: 50000, fetched: 5 });
    const fetches = s.log.filter((l) => l.includes('UID FETCH'));
    expect(fetches.map((l) => l.split(' ')[3])).toEqual(['101', '102', '103', '104', '105']);
    expect(saved).toEqual([at(105)]);
  });
});
