// Gmail IMAP inbox synchroniser (services/imap.ts) against a MOCK IMAP server.
import { describe, expect, it, vi } from 'vitest';
import { syncGmailInbox, IMAP_HOST, IMAP_PORT } from '../src/services/imap';
import type { Connector } from '../src/services/smtp';

vi.mock('../src/services/email', () => ({
  ingestParsedEmail: vi.fn(async () => ['interactions', 'cases']),
}));

const PASSWORD = 'abcd efgh ijkl mnop';
const env: any = {
  SMTP_USERNAME: 'customer.support@secondmedic.com',
  SMTP_FROM: 'customer.support@secondmedic.com',
  SMTP_FROM_NAME: 'Second Medic',
  SMTP_PASSWORD: PASSWORD,
  DEFAULT_WORKSPACE_CODE: 'HHC',
};

function mockImapServer(opts: {
  loginFail?: boolean;
  unseenUids?: string[];
  rawMessage?: string;
} = {}) {
  const log: string[] = [];
  const connect: Connector = (addr, o) => {
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const readable = new ReadableStream<Uint8Array>({
      start(c) { ctrl = c; },
    });
    const writeLine = (s: string) => {
      ctrl.enqueue(new TextEncoder().encode(s + '\r\n'));
    };
    const writeBytes = (b: Uint8Array) => {
      ctrl.enqueue(b);
    };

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
          if (cmd === 'LOGIN') {
            if (opts.loginFail) writeLine(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`);
            else writeLine(`${tag} OK user authenticated`);
          } else if (cmd === 'SELECT') {
            writeLine(`* 5 EXISTS\r\n${tag} OK [READ-WRITE] INBOX selected`);
          } else if (cmd === 'UID' && line.includes('SEARCH UNSEEN')) {
            const list = (opts.unseenUids ?? ['101']).join(' ');
            writeLine(`* SEARCH ${list}\r\n${tag} OK SEARCH completed`);
          } else if (cmd === 'UID' && line.includes('FETCH')) {
            const raw = opts.rawMessage ?? 'From: patient@example.com\r\nTo: customer.support@secondmedic.com\r\nSubject: Need care [HHC-261021-00001]\r\n\r\nHello, please update.';
            const bytes = new TextEncoder().encode(raw);
            writeLine(`* 1 FETCH (UID 101 BODY[] {${bytes.length}}`);
            writeBytes(bytes);
            writeLine(`)\r\n${tag} OK FETCH completed`);
          } else if (cmd === 'UID' && line.includes('STORE')) {
            writeLine(`* 1 FETCH (FLAGS (\\Seen) UID 101)\r\n${tag} OK STORE completed`);
          } else if (cmd === 'LOGOUT') {
            writeLine(`* BYE LOGOUT Requested\r\n${tag} OK 73 good day`);
          }
        }
      },
    });

    queueMicrotask(() => {
      writeLine('* OK Gimap ready for requests');
    });

    return { readable, writable, opened: Promise.resolve({}), close: () => {} };
  };

  return { connect, log };
}

describe('Gmail IMAP Inbox Sync', () => {
  it('connects via TLS, authenticates with app password, and ingests unseen email', async () => {
    const s = mockImapServer({ unseenUids: ['101'] });
    const fakeSql: any = vi.fn();
    const res = await syncGmailInbox(env, fakeSql, undefined, { connect: s.connect, commandTimeoutMs: 200, totalTimeoutMs: 1000 });

    expect(res.ok).toBe(true);
    expect(res.checked).toBe(1);
    expect(res.fetched).toBe(1);
    expect(res.skipped).toBe(0);

    const loginLine = s.log.find((l) => l.includes('LOGIN'))!;
    expect(loginLine).toContain('customer.support@secondmedic.com');
    expect(loginLine).toContain(PASSWORD);
    expect(s.log.some((l) => l.includes('UID SEARCH UNSEEN'))).toBe(true);
    expect(s.log.some((l) => l.includes('UID STORE 101 +FLAGS (\\Seen)'))).toBe(true);
  });

  it('skips emails sent from the support account itself to prevent duplicate tickets', async () => {
    const s = mockImapServer({
      unseenUids: ['102'],
      rawMessage: 'From: customer.support@secondmedic.com\r\nSubject: Outbound copy\r\n\r\nTest',
    });
    const fakeSql: any = vi.fn();
    const res = await syncGmailInbox(env, fakeSql, undefined, { connect: s.connect, commandTimeoutMs: 200, totalTimeoutMs: 1000 });

    expect(res.ok).toBe(true);
    expect(res.checked).toBe(1);
    expect(res.fetched).toBe(0);
    expect(res.skipped).toBe(1);
  });

  it('returns safe error when Gmail rejects credentials', async () => {
    const s = mockImapServer({ loginFail: true });
    const fakeSql: any = vi.fn();
    const res = await syncGmailInbox(env, fakeSql, undefined, { connect: s.connect, commandTimeoutMs: 200, totalTimeoutMs: 1000 });

    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/refused IMAP login/i);
    // Never leaks the password in error messages
    expect(res.error).not.toContain(PASSWORD);
  });

  it('handles huge unseen list without call stack overflow and processes newest UIDs first', async () => {
    // 50,000 unseen UIDs like an active mailbox with backlog
    const manyUids = Array.from({ length: 50000 }, (_, i) => String(i + 1));
    const s = mockImapServer({ unseenUids: manyUids });
    const fakeSql: any = vi.fn();
    const res = await syncGmailInbox(env, fakeSql, undefined, {
      connect: s.connect,
      commandTimeoutMs: 500,
      totalTimeoutMs: 3000,
      maxMessages: 5,
    });

    expect(res.ok).toBe(true);
    expect(res.checked).toBe(50000);
    expect(res.fetched).toBe(5);

    // Verify it fetched the NEWEST UIDs (50000 down to 49996), not the oldest (1, 2, 3...)
    const fetchLines = s.log.filter((l) => l.includes('UID FETCH'));
    expect(fetchLines.length).toBe(5);
    expect(fetchLines[0]).toContain('UID FETCH 50000');
    expect(fetchLines[1]).toContain('UID FETCH 49999');
    expect(fetchLines[2]).toContain('UID FETCH 49998');
    expect(fetchLines[3]).toContain('UID FETCH 49997');
    expect(fetchLines[4]).toContain('UID FETCH 49996');
  });
});
