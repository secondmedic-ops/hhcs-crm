// Inbound e-mail over IMAP (implicit TLS, default port 993) through Cloudflare TCP sockets (cloudflare:sockets,
// secureTransport 'on', certificate verified by the runtime). Reads the mailbox saved in Settings > Telephony >
// Two-way e-mail (for example homecare@hindujahospital.com on the hospital's own mail server) with the same login as
// outbound mail: mailEnv(env, sql) before calling. Nothing saved = nothing is read (the old Gmail inbox is retired).
// The mailbox is shared with people reading it in Outlook, so CareDesk never changes read / unread flags: it remembers
// the last UID it handled (integration_settings row 'imap_state', read in the shared settings query) and on the first
// run, or when the server resets UIDVALIDITY, starts from the newest message without importing the old ones.
import PostalMime from 'postal-mime';
import type { Sql } from '../db';
import type { Env } from '../env';
import { smtpConfig, type Connector, type SmtpSocket } from './smtp';
import { ingestParsedEmail } from './email';
import { classifyInbound, DEFAULT_EMAIL_INTAKE_SETTINGS, type EmailIntakeSettings } from './email-intake';
import { loadEmailIntakeSettings, loadImapState, rememberImapState } from './myoperator-config';

export const IMAP_PORT = 993;

/** Where CareDesk stopped reading: the mailbox, its UIDVALIDITY and the last UID handled. */
export interface ImapState { host: string; user: string; uidvalidity: string; last_uid: number }

/** Inbox server and login: IMAP_HOST / IMAP_PORT with the outbound login (smtpConfig), or why it is not set. */
export function imapConfig(env: Env): { ok: true; host: string; port: number; username: string; password: string; mailbox: string } | { ok: false; error: string } {
  const c = smtpConfig(env);
  if (!c.ok) return { ok: false, error: `E-mail is not configured (missing ${c.missing.join(', ')})` };
  const host = (env.IMAP_HOST || '').trim().toLowerCase();
  if (!host) return { ok: false, error: 'Inbox (IMAP) server is not set (Settings > Telephony > Two-way e-mail)' };
  const port = Number(env.IMAP_PORT || IMAP_PORT);
  return { ok: true, host, port, username: c.cfg.username, password: c.cfg.password, mailbox: c.cfg.from };
}

async function saveImapState(sql: Sql, s: ImapState) {
  await sql`insert into integration_settings (provider, settings, updated_at) values ('imap_state', ${sql.json(s as any)}, now())
    on conflict (provider) do update set settings = excluded.settings, updated_at = now()`;
  rememberImapState(s);
}

export interface ImapOptions {
  connect?: Connector;
  commandTimeoutMs?: number;
  totalTimeoutMs?: number;
  maxMessages?: number;
  intakeSettings?: EmailIntakeSettings;
  rateCardTerms?: string[];
  /** Tests: the stored position (undefined = read it) and where to save it. */
  state?: ImapState | null;
  saveState?: (s: ImapState) => Promise<void>;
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

/** Read new mail from the saved mailbox (IMAP) into CareDesk cases / timeline, oldest first, without touching read flags. */
export async function syncGmailInbox(
  env: Env,
  sql: Sql,
  exec?: ExecutionContext,
  opts: ImapOptions = {}
): Promise<ImapSyncResult> {
  const c = imapConfig(env);
  if (!c.ok) return { ok: false, checked: 0, fetched: 0, skipped: 0, error: c.error };

  const loaded = opts.intakeSettings || (opts.connect ? { ...DEFAULT_EMAIL_INTAKE_SETTINGS, mode: 'on' as const } : await loadEmailIntakeSettings(sql));
  // When mode is 'off', do not open IMAP at all, and say so (it used to answer "up to date" while reading nothing)
  if (loaded.mode === 'off') {
    return { ok: false, checked: 0, fetched: 0, skipped: 0, error: 'E-mail intake is Off, so the inbox is not read. Settings > Email intake: choose Attach only (replies to known cases) or On.' };
  }
  // Everything in this inbox was delivered to it: the intake mailbox is the mailbox being read. A different address
  // saved in Email intake (homecare@ while the login is homecareops@) rejected every message as not_intake_mailbox.
  const intakeSettings: EmailIntakeSettings = { ...loaded, mailbox: c.mailbox.toLowerCase() };

  let rateCardTerms = opts.rateCardTerms;
  if (!rateCardTerms && intakeSettings.mode === 'on') {
    try {
      const rows = await sql`select name, code from services where active = true`;
      rateCardTerms = rows.flatMap((r) => [r.name, r.code]).filter(Boolean);
    } catch {}
  }

  const connect = opts.connect ?? ((await import('cloudflare:sockets')).connect as unknown as Connector);
  const save = opts.saveState ?? ((st: ImapState) => saveImapState(sql, st));
  const cmdMs = opts.commandTimeoutMs ?? 15000;
  const deadline = Date.now() + (opts.totalTimeoutMs ?? 45000);
  const maxFetch = Math.min(opts.maxMessages ?? 15, 50);

  let socket: SmtpSocket;
  try {
    socket = connect({ hostname: c.host, port: c.port }, { secureTransport: 'on', allowHalfOpen: false });
  } catch {
    return { ok: false, checked: 0, fetched: 0, skipped: 0, error: 'Inbox (IMAP) server could not be reached' };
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
  const searchUids = async (criteria: string): Promise<number[] | null> => {
    const tag = nextTag();
    await send(`${tag} UID SEARCH ${criteria}`);
    const r = await readResponse(tag);
    if (!r.ok) return null;
    const out: number[] = [];
    for (const l of r.untagged) {
      if (!/^\*\s*SEARCH/i.test(l)) continue;
      for (const m of l.matchAll(/\b\d+\b/g)) out.push(Number(m[0]));
    }
    return out;
  };
  const logout = async () => {
    const tag = nextTag();
    await send(`${tag} LOGOUT`);
    await readResponse(tag).catch(() => {});
  };

  let checked = 0;
  let fetched = 0;
  let skipped = 0;
  let state: ImapState | null = null;
  let lastUid = 0;

  try {
    // 1. Read greeting
    const greeting = await stream.readLine();
    if (!greeting.startsWith('* OK')) {
      throw new ImapError('greeting', 'Invalid greeting from the inbox (IMAP) server');
    }

    // 2. Login with the mailbox password
    const loginTag = nextTag();
    const cleanUser = c.username.replace(/[\\"]/g, '\\$&');
    const cleanPass = c.password.replace(/[\\"]/g, '\\$&');
    await send(`${loginTag} LOGIN "${cleanUser}" "${cleanPass}"`);
    const loginRes = await readResponse(loginTag);
    if (!loginRes.ok) {
      return { ok: false, checked: 0, fetched: 0, skipped: 0, error: 'The mail server refused IMAP login (check the username and app password)' };
    }

    // 3. Select INBOX (UIDVALIDITY / UIDNEXT tell where new mail starts)
    const selectTag = nextTag();
    await send(`${selectTag} SELECT INBOX`);
    const selectRes = await readResponse(selectTag);
    if (!selectRes.ok) {
      return { ok: false, checked: 0, fetched: 0, skipped: 0, error: 'Could not open the INBOX' };
    }
    const sel = selectRes.untagged.join('\n');
    const validity = sel.match(/\[UIDVALIDITY (\d+)\]/i)?.[1] || '';
    const uidNext = Number(sel.match(/\[UIDNEXT (\d+)\]/i)?.[1] || 0);
    const user = c.username.toLowerCase();
    const saved = opts.state !== undefined ? opts.state : ((await loadImapState(sql)) as ImapState | null);

    // 4. First run on this mailbox (or the server reset its UIDs): start from now, do not import the old mail
    if (!saved || saved.host !== c.host || saved.user !== user || saved.uidvalidity !== validity) {
      let start = uidNext > 0 ? uidNext - 1 : 0;
      if (!uidNext) start = Math.max(0, ...((await searchUids('ALL')) || []));
      await save({ host: c.host, user, uidvalidity: validity, last_uid: start });
      await logout();
      return { ok: true, checked: 0, fetched: 0, skipped: 0 };
    }
    state = saved;
    lastUid = saved.last_uid;

    // 5. New mail since the last UID handled ("n:*" also returns the highest UID, so filter)
    const found = await searchUids(`UID ${lastUid + 1}:*`);
    if (!found) {
      return { ok: false, checked: 0, fetched: 0, skipped: 0, error: 'Failed to search the INBOX for new mail' };
    }
    const uids = [...new Set(found.filter((u) => u > lastUid))].sort((a, b) => a - b);
    checked = uids.length;

    // 6. Fetch oldest first (BODY.PEEK: read flags stay as they are), at most maxFetch a run; the rest next minute
    for (const uid of uids.slice(0, maxFetch)) {
      const fetchTag = nextTag();
      await send(`${fetchTag} UID FETCH ${uid} (BODY.PEEK[])`);

      let rawBytes: Uint8Array | null = null;
      let taggedRead = false;
      for (;;) {
        const line = await stream.readLine();
        const litMatch = line.match(/\{(\d+)\}\s*$/);
        if (litMatch) {
          rawBytes = await stream.readExact(parseInt(litMatch[1], 10));
          break;
        }
        if (line.startsWith(fetchTag + ' ')) {
          taggedRead = true;
          break;
        }
      }

      if (rawBytes) {
        await readResponse(fetchTag);
        try {
          const parsed = await PostalMime.parse(rawBytes);
          if (!parsed.to || (Array.isArray(parsed.to) && parsed.to.length === 0)) {
            parsed.to = [{ name: '', address: c.mailbox }];
          }
          // Everything in this inbox was delivered to it (also Bcc and group mail): say so for the intake mailbox check
          (parsed as any).deliveredTo = c.mailbox;
          const pre = classifyInbound(parsed, { settings: intakeSettings });
          if (pre.action === 'reject') {
            skipped++;
          } else {
            await ingestParsedEmail(sql, env, exec, parsed, c.mailbox, { settings: intakeSettings, rateCardTerms });
            fetched++;
          }
        } catch (err) {
          console.log(`Failed to ingest email UID ${uid}:`, (err as Error).message);
          skipped++;
        }
      } else if (!taggedRead) {
        await readResponse(fetchTag).catch(() => {});
      }
      // handled (ingested, skipped or unreadable): never read again, so one bad message cannot block the inbox
      lastUid = uid;
    }

    await logout();
    return { ok: true, checked, fetched, skipped };
  } catch (err) {
    return { ok: false, checked, fetched, skipped, error: (err as Error).message };
  } finally {
    if (state && lastUid > state.last_uid) {
      try { await save({ ...state, last_uid: lastUid }); } catch (e) { console.log('imap state not saved', (e as Error).message); }
    }
    try { reader.releaseLock(); } catch {}
    try { writer.releaseLock(); } catch {}
    try { await socket.close(); } catch {}
  }
}
