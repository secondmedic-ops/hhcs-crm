// MyOperator connection values entered in Settings > Telephony (table integration_settings, system-only).
// A value saved in the app wins over the Worker secret of the same name; an empty value falls back to the secret.
// Every MyOperator call goes through moEnv(), so click-to-call, recordings, WhatsApp and the webhook key all use it.
import type { Sql } from '../db';
import type { Env } from '../env';
import { DEFAULT_EMAIL_INTAKE_SETTINGS, type EmailIntakeSettings } from './email-intake';

type J = Record<string, any>;

/** The fields an admin can enter. `secret: false` fields are shown in full (they are identifiers, not credentials). */
export const MO_FIELDS = [
  { key: 'webhook_key', env: 'MYOPERATOR_WEBHOOK_KEY', label: 'Webhook key', secret: true },
  { key: 'company_id', env: 'MYOPERATOR_COMPANY_ID', label: 'Company ID', secret: false },
  { key: 'secret_token', env: 'MYOPERATOR_SECRET_TOKEN', label: 'Secret token', secret: true },
  { key: 'obd_api_key', env: 'MYOPERATOR_OBD_API_KEY', label: 'Calling API key (x-api-key)', secret: true },
  { key: 'public_ivr_id', env: 'MYOPERATOR_PUBLIC_IVR_ID', label: 'Public IVR ID', secret: false },
  { key: 'api_token', env: 'MYOPERATOR_API_TOKEN', label: 'API token (users, call logs, recordings)', secret: true },
  { key: 'caller_id', env: 'MYOPERATOR_CALLER_ID', label: 'Outgoing caller ID (optional)', secret: false },
  { key: 'outbound_number', env: 'MYOPERATOR_OUTBOUND_NUMBER', label: 'One phone for all outgoing calls (optional)', secret: false },
  { key: 'region', env: 'MYOPERATOR_REGION', label: 'Region (optional)', secret: false },
  { key: 'waba_api_key', env: 'MYOPERATOR_WABA_API_KEY', label: 'WhatsApp API key (optional)', secret: true },
  { key: 'waba_phone_id', env: 'MYOPERATOR_WABA_PHONE_ID', label: 'WhatsApp phone number ID (optional)', secret: false },
  { key: 'authkey_key', env: 'AUTHKEY_API_KEY', label: 'AuthKey.io API key (WhatsApp through AuthKey)', secret: true },
  { key: 'authkey_number', env: 'AUTHKEY_WHATSAPP_NUMBER', label: 'AuthKey WhatsApp number', secret: false },
  { key: 'authkey_reply_wid', env: 'AUTHKEY_REPLY_WID', label: 'AuthKey reply template WID (free-text replies)', secret: false },
  { key: 'authkey_forward_url', env: 'AUTHKEY_FORWARD_URL', label: 'AuthKey webhook: also pass chats on to (optional)', secret: true },
  { key: 'waba_company_id', env: 'MYOPERATOR_WABA_COMPANY_ID', label: 'WhatsApp Company ID (only if WhatsApp is on another MyOperator account)', secret: false },
] as const;
export type MoKey = (typeof MO_FIELDS)[number]['key'];

/** WhatsApp intake paused (26 Nov 2026): every incoming message was opening a new patient. Unless the Worker variable
 *  WHATSAPP_INTAKE is "on", message events from the MyOperator / AuthKey webhooks and the inbox sync are dropped before
 *  any database work (no patient, no chat row, no stored event). Sending from CareDesk is unchanged. */
export const whatsappIntakePaused = (env: Env) => String(env.WHATSAPP_INTAKE ?? '').trim().toLowerCase() !== 'on';

/** Calling readiness is shared by the dial endpoint and Settings; values never leave the server. */
export function missingCallingSettings(env: Env): string[] {
  return MO_FIELDS.filter((f) => ['company_id', 'secret_token', 'obd_api_key', 'public_ivr_id'].includes(f.key))
    .filter((f) => !String(env[f.env] || '').trim()).map((f) => f.label);
}

/** The MyOperator account the WhatsApp number is on: its own Company ID when WhatsApp runs on another account than calling. */
export function wabaCompanyId(env: Env): string {
  return env.MYOPERATOR_WABA_COMPANY_ID?.trim() || env.MYOPERATOR_COMPANY_ID?.trim() || '';
}

/** Presence is configuration, not proof that the provider accepts the credentials. An AuthKey key means WhatsApp goes
 *  through AuthKey.io; otherwise through MyOperator WABA. */
export function wabaConfiguration(env: Env) {
  if (env.AUTHKEY_API_KEY?.trim()) {
    return { ok: false, provider: 'authkey' as const, status: 'configured', missing: [] as string[],
      message: 'AuthKey key present. Test connection to verify it with AuthKey.' };
  }
  const missing = [
    !wabaCompanyId(env) && 'Company ID',
    !env.MYOPERATOR_WABA_API_KEY?.trim() && 'WhatsApp API key',
    !env.MYOPERATOR_WABA_PHONE_ID?.trim() && 'WhatsApp phone number ID',
  ].filter((v): v is string => !!v);
  return {
    ok: false, provider: 'myoperator' as const, status: missing.length ? 'missing_credentials' : 'configured', missing,
    message: missing.length ? 'Missing: ' + missing.join(', ') : 'Credentials present. Test WABA connection to verify them with MyOperator.',
  };
}

const TTL = 30_000;
let cache: { at: number; values: J } | null = null;

// The call-log sync state read in the same query, handed once to the sync that runs right after (one query fewer a minute).
let syncRow: { at: number; state: J } | null = null;
let emailIntakeRow: { at: number; settings: EmailIntakeSettings } | null = null;
// The outbound mail server saved in Settings (row 'smtp', services/smtp.ts mailEnv), read in the same query.
let smtpRow: { at: number; settings: J | null } | null = null;
// Where the inbox reader stopped (row 'imap_state', services/imap.ts), read in the same query.
let imapRow: { at: number; state: J | null } | null = null;

export function clearMoCache() { cache = null; syncRow = null; emailIntakeRow = null; smtpRow = null; imapRow = null; }

/** The 'myoperator_sync' row read with the settings a moment ago, once; null when it was not (then read it yourself). */
export function takeSyncState(): J | null {
  const r = syncRow;
  syncRow = null;
  return r && Date.now() - r.at < 5_000 ? r.state : null;
}

/** Values saved in the app (empty object before the migration ran or when nothing was saved). */
export async function loadMoSettings(sql: Sql): Promise<J> {
  if (cache && Date.now() - cache.at < TTL) return cache.values;
  let values: J = {};
  try {
    const rows = await sql`select provider, settings from integration_settings where provider in ('myoperator', 'myoperator_sync', 'email_intake', 'smtp', 'imap_state')`;
    values = (rows.find((r) => r.provider === 'myoperator')?.settings as J) || {};
    syncRow = { at: Date.now(), state: (rows.find((r) => r.provider === 'myoperator_sync')?.settings as J) || {} };
    emailIntakeRow = { at: Date.now(), settings: (rows.find((r) => r.provider === 'email_intake')?.settings as EmailIntakeSettings) || DEFAULT_EMAIL_INTAKE_SETTINGS };
    smtpRow = { at: Date.now(), settings: (rows.find((r) => r.provider === 'smtp')?.settings as J) || null };
    imapRow = { at: Date.now(), state: (rows.find((r) => r.provider === 'imap_state')?.settings as J) || null };
  } catch { values = {}; }
  cache = { at: Date.now(), values };
  return values;
}

/** The email_intake settings read in the same query (or cached). */
export async function loadEmailIntakeSettings(sql: Sql): Promise<EmailIntakeSettings> {
  if (emailIntakeRow && Date.now() - emailIntakeRow.at < TTL) return emailIntakeRow.settings;
  await loadMoSettings(sql);
  return emailIntakeRow?.settings || DEFAULT_EMAIL_INTAKE_SETTINGS;
}

/** The outbound mail server saved in the app (null = use the Worker's SMTP_* values), read in the same query (or cached). */
export async function loadSmtpSettings(sql: Sql): Promise<J | null> {
  if (smtpRow && Date.now() - smtpRow.at < TTL) return smtpRow.settings;
  await loadMoSettings(sql);
  return smtpRow?.settings ?? null;
}

/** Where the inbox reader stopped, read in the same query (or cached, kept current by rememberImapState). */
export async function loadImapState(sql: Sql): Promise<J | null> {
  if (imapRow && Date.now() - imapRow.at < TTL) return imapRow.state;
  await loadMoSettings(sql);
  return imapRow?.state ?? null;
}

export function rememberImapState(state: J) { imapRow = { at: Date.now(), state }; }

/** The Worker's env with the app's MyOperator values laid over the secrets. */
export async function moEnv(env: Env, sql: Sql): Promise<Env> {
  const s = await loadMoSettings(sql);
  const out: J = { ...env };
  for (const f of MO_FIELDS) {
    const v = typeof s[f.key] === 'string' ? s[f.key].trim() : '';
    out[f.env] = v || (typeof env[f.env] === 'string' ? env[f.env]!.trim() : '');
  }
  return out as Env;
}

/** Where each value comes from, for the settings screen. Credentials are never returned, only their last 4 characters. */
export async function describeMo(env: Env, sql: Sql) {
  const s = await loadMoSettings(sql);
  const e = env as unknown as J;
  return MO_FIELDS.map((f) => {
    const app = typeof s[f.key] === 'string' ? s[f.key].trim() : '';
    const sec = typeof e[f.env] === 'string' ? String(e[f.env]).trim() : '';
    const v = app || sec;
    return {
      key: f.key, label: f.label, secret: f.secret, set: !!v, source: app ? 'app' : sec ? 'secret' : null,
      value: !v ? null : f.secret ? '…' + v.slice(-4) : v,
    };
  });
}

export function randomKey(): string {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return 'hhcs_' + [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}
