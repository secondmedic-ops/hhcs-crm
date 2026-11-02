// Inbound e-mail through Gmail IMAP (imap.gmail.com:993, implicit TLS) over Cloudflare TCP sockets
// (cloudflare:sockets connect() with secureTransport 'on').
// Allows two-way communication directly with customer.support@secondmedic.com without requiring external
// Cloudflare DNS zones, domain hosting or nameserver transfers.
// Uses the existing SMTP_USERNAME and SMTP_PASSWORD (Gmail app password) already configured for outbound mail.
import PostalMime from 'postal-mime';
import type { Sql } from '../db';
import type { Env } from '../env';
import { isAddress, smtpConfig, type Connector, type SmtpSocket } from './smtp';
import { ingestParsedEmail } from './email';
import { classifyInbound, DEFAULT_EMAIL_INTAKE_SETTINGS, type EmailIntakeSettings } from './email-intake';
import { loadEmailIntakeSettings } from './myoperator-config';

export const IMAP_HOST = 'imap.gmail.com';
export const IMAP_PORT = 993;

export interface ImapOptions {
  connect?: Connector;
  commandTimeoutMs?: number;
  totalTimeoutMs?: number;
  maxMessages?: number;
  intakeSettings?: EmailIntakeSettings;
  rateCardTerms?: string[];
}

export interface ImapSyncResult {
  ok: boolean;
  checked: number;
  fetched: number;
  skipped: number;
  error?: string;
  transcript?: string[];
}

export class ImapError extends Error {
  constructor(public step: string, message: string, public retryable = true) {
    super(message);
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder();

class BufferStreamReader {
  private chunks: Uint8Array[] = [];
  private total = 0;

  constructor(private reader: ReadableStreamDefaultReader<Uint8Array>, private deadline: number, private cmdTimeoutMs: number) {}

  private async pull(): Promise<void> {
    const ms = Math.max(1, Math.min(this.cmdTimeoutMs, this.deadline - Date.now()));
    let t: ReturnType<typeof setTimeout>;
    const r = await Promise.race([
      this.reader.read(),
      new Promise<ReadableStreamReadResult<Uint8Array>>((_, rej) => {
        t = setTimeout(() => rej(new ImapError('timeout', 'IMAP server timed out')), ms);
      }),
    ]).finally(() => clearTimeout(t));
    if (r.done) throw new ImapError('read', 'IMAP server closed connection unexpectedly');
    this.chunks.push(r.value);
    this.total += r.value.length;
  }

  async readLine(): Promise<string> {
    for (;;) {
      let offset = 0;
      for (let i = 0; i < this.chunks.length; i++) {
        const c = this.chunks[i];
        const idx = c.indexOf(10); // \n
        if (idx >= 0) {
          const cut = offset + idx + 1;
          let merged: Uint8Array;
          if (i === 0) {
            merged = c.subarray(0, idx + 1);
          } else {
            merged = new Uint8Array(cut);
            let pos = 0;
            for (let j = 0; j < i; j++) {
              merged.set(this.chunks[j], pos);
              pos += this.chunks[j].length;
            }
            merged.set(c.subarray(0, idx + 1), pos);
          }

          const remainder = c.subarray(idx + 1);
          if (remainder.length > 0) {
            this.chunks.splice(0, i + 1, remainder);
          } else {
            this.chunks.splice(0, i + 1);
          }
          this.total -= cut;
          return dec.decode(merged).replace(/\r?\n$/, '');
        }
        offset += c.length;
      }
      await this.pull();
    }
  }

  async readExact(bytes: number): Promise<Uint8Array> {
    while (this.total < bytes) {
      await this.pull();
    }
    const out = new Uint8Array(bytes);
    let written = 0;
    while (written < bytes) {
      const first = this.chunks[0];
      const needed = bytes - written;
      if (first.length <= needed) {
        out.set(first, written);
        written += first.length;
        this.chunks.shift();
      } else {
        out.set(first.subarray(0, needed), written);
        written += needed;
        this.chunks[0] = first.subarray(needed);
      }
    }
    this.total -= bytes;
    return out;
  }
}

/** Synchronise unread incoming emails from the Gmail inbox via IMAP into CareDesk cases/timeline. */
export async function syncGmailInbox(
  env: Env,
  sql: Sql,
  exec?: ExecutionContext,
  opts: ImapOptions = {}
): Promise<ImapSyncResult> {
  const c = smtpConfig(env);
  if (!c.ok) return { ok: false, checked: 0, fetched: 0, skipped: 0, error: `E-mail is not configured (missing ${c.missing.join(', ')})` };

  const intakeSettings = opts.intakeSettings || (opts.connect ? { ...DEFAULT_EMAIL_INTAKE_SETTINGS, mode: 'on' as const } : await loadEmailIntakeSettings(sql));
  // When mode is 'off', do not open IMAP at all
  if (intakeSettings.mode === 'off') {
    return { ok: true, checked: 0, fetched: 0, skipped: 0 };
  }

  let rateCardTerms = opts.rateCardTerms;
  if (!rateCardTerms && intakeSettings.mode === 'on') {
    try {
      const rows = await sql`select name, code from services where active = true`;
      rateCardTerms = rows.flatMap((r) => [r.name, r.code]).filter(Boolean);
    } catch {}
  }

  const connect = opts.connect ?? ((await import('cloudflare:sockets')).connect as unknown as Connector);
  const cmdMs = opts.commandTimeoutMs ?? 15000;
  const deadline = Date.now() + (opts.totalTimeoutMs ?? 45000);
  const maxFetch = Math.min(opts.maxMessages ?? 15, 50);

  let socket: SmtpSocket;
  try {
    socket = connect({ hostname: IMAP_HOST, port: IMAP_PORT }, { secureTransport: 'on', allowHalfOpen: false });
  } catch {
    return { ok: false, checked: 0, fetched: 0, skipped: 0, error: 'Gmail IMAP server could not be reached' };
  }

  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  const stream = new BufferStreamReader(reader, deadline, cmdMs);
  let tagSeq = 1;
  const nextTag = () => `A${(tagSeq++).toString().padStart(4, '0')}`;

  const send = async (line: string) => {
    await writer.write(enc.encode(line + '\r\n'));
  };

  const readResponse = async (tag: string): Promise<{ ok: boolean; statusText: string; untagged: string[] }> => {
    const untagged: string[] = [];
    for (;;) {
      const line = await stream.readLine();
      if (line.startsWith(tag + ' ')) {
        const rest = line.slice(tag.length + 1);
        const isOk = rest.startsWith('OK');
        return { ok: isOk, statusText: rest, untagged };
      }
      untagged.push(line);
    }
  };

  let checked = 0;
  let fetched = 0;
  let skipped = 0;

  try {
    // 1. Read greeting
    const greeting = await stream.readLine();
    if (!greeting.startsWith('* OK')) {
      throw new ImapError('greeting', 'Invalid IMAP greeting from Gmail');
    }

    // 2. Login using the app password
    const loginTag = nextTag();
    const cleanUser = c.cfg.username.replace(/[\\"]/g, '\\$&');
    const cleanPass = c.cfg.password.replace(/[\\"]/g, '\\$&');
    await send(`${loginTag} LOGIN "${cleanUser}" "${cleanPass}"`);
    const loginRes = await readResponse(loginTag);
    if (!loginRes.ok) {
      return { ok: false, checked: 0, fetched: 0, skipped: 0, error: 'Gmail refused IMAP login (check app password)' };
    }

    // 3. Select INBOX
    const selectTag = nextTag();
    await send(`${selectTag} SELECT INBOX`);
    const selectRes = await readResponse(selectTag);
    if (!selectRes.ok) {
      return { ok: false, checked: 0, fetched: 0, skipped: 0, error: 'Could not select Gmail INBOX' };
    }

    // 4. Search for unseen messages
    const searchTag = nextTag();
    await send(`${searchTag} UID SEARCH UNSEEN`);
    const searchRes = await readResponse(searchTag);
    if (!searchRes.ok) {
      return { ok: false, checked: 0, fetched: 0, skipped: 0, error: 'Failed to search unseen messages in Gmail' };
    }

    const uids: string[] = [];
    const uidRe = /\b\d+\b/g;
    for (const l of searchRes.untagged) {
      if (/^\*\s*SEARCH/i.test(l)) {
        let m: RegExpExecArray | null;
        while ((m = uidRe.exec(l)) !== null) {
          uids.push(m[0]);
        }
      }
    }

    checked = uids.length;
    if (checked === 0) {
      // Clean logout
      const logoutTag = nextTag();
      await send(`${logoutTag} LOGOUT`);
      await readResponse(logoutTag).catch(() => {});
      return { ok: true, checked: 0, fetched: 0, skipped: 0 };
    }

    // Sort numerically to ensure ascending order, then process newest UIDs first
    uids.sort((a, b) => Number(a) - Number(b));
    const toProcess = uids.slice(-maxFetch).reverse();

    // 5. Fetch each unread message
    for (const uid of toProcess) {
      const fetchTag = nextTag();
      await send(`${fetchTag} UID FETCH ${uid} (BODY.PEEK[])`);

      // Read until we see the FETCH literal specification {length}
      let rawBytes: Uint8Array | null = null;
      let taggedRead = false;
      for (;;) {
        const line = await stream.readLine();
        const litMatch = line.match(/\{(\d+)\}\s*$/);
        if (litMatch) {
          const byteLen = parseInt(litMatch[1], 10);
          rawBytes = await stream.readExact(byteLen);
          break;
        }
        if (line.startsWith(fetchTag + ' ')) {
          taggedRead = true;
          break; // Done without literal
        }
      }

      // Read remaining lines until the fetch command is tagged OK
      if (rawBytes) {
        await readResponse(fetchTag);

        // Parse and ingest the email
        try {
          const parsed = await PostalMime.parse(rawBytes);
          if (!parsed.to || (Array.isArray(parsed.to) && parsed.to.length === 0)) {
            parsed.to = [{ name: '', address: c.cfg.username }];
          }
          const pre = classifyInbound(parsed, { settings: intakeSettings });
          if (pre.action === 'reject') {
            skipped++;
          } else {
            await ingestParsedEmail(sql, env, exec, parsed, c.cfg.username, { settings: intakeSettings, rateCardTerms });
            fetched++;
          }
        } catch (err) {
          console.log(`Failed to ingest email UID ${uid}:`, (err as Error).message);
          skipped++;
        } finally {
          // Always mark seen on Gmail so it's not repeatedly ingested
          try {
            const storeTag = nextTag();
            await send(`${storeTag} UID STORE ${uid} +FLAGS (\\Seen)`);
            await readResponse(storeTag);
          } catch {}
        }
      } else if (!taggedRead) {
        await readResponse(fetchTag).catch(() => {});
      }
    }

    // 6. Logout
    const logoutTag = nextTag();
    await send(`${logoutTag} LOGOUT`);
    await readResponse(logoutTag).catch(() => {});

    return { ok: true, checked, fetched, skipped };
  } catch (err) {
    return { ok: false, checked, fetched, skipped, error: (err as Error).message };
  } finally {
    try { reader.releaseLock(); } catch {}
    try { writer.releaseLock(); } catch {}
    try { await socket.close(); } catch {}
  }
}
