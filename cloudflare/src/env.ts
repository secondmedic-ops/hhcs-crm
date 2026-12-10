// Bindings and settings of the Worker. Secrets are set by the pipeline (wrangler deploy --secrets-file), never in git.
export interface Env {
  ASSETS: Fetcher;
  /** Supabase Postgres through Cloudflare Hyperdrive (made by the pipeline from the GitHub secret SUPABASE_DB_URL). */
  HYPERDRIVE?: Hyperdrive;
  /** Live-updates hub (Durable Object, SQLite class: allowed on the Workers Free plan). */
  LIVE: DurableObjectNamespace;
  /** Local test / rehearsal only: a database on this computer, used when there is no Hyperdrive binding. */
  DATABASE_URL?: string;
  /** https://<ref>.supabase.co - login tokens are checked against its signing keys (JWKS). */
  SUPABASE_URL?: string;
  /** Secret, optional: Supabase service_role key, only for Settings > Users > "New user" (creates the login). */
  SUPABASE_SERVICE_ROLE_KEY?: string;
  DEFAULT_WORKSPACE_CODE?: string;
  APP_URL?: string;
  BUILD_SHA?: string;
  /** Rehearsal only ("1"): serves /api/_contract and /api/_schema-check. Never set in production. */
  EXPOSE_CONTRACT?: string;
  /** WhatsApp intake: incoming messages are dropped unless this is "on" (paused 26 Nov 2026, see WHATSAPP_INTAKE_PAUSED). */
  WHATSAPP_INTAKE?: string;
  /** Workers Rate Limiting binding (wrangler.jsonc ratelimits): unauthenticated requests per IP, shared across
   *  Worker instances. Absent in local runs. */
  PUBLIC_LIMITER?: RateLimit;
  /** Local test only ("off"): no login, pick a role. Refused unless DATABASE_URL points at this computer. */
  AUTH_MODE?: string;

  // MyOperator (secrets)
  MYOPERATOR_WEBHOOK_KEY?: string;
  MYOPERATOR_COMPANY_ID?: string;
  MYOPERATOR_SECRET_TOKEN?: string;
  MYOPERATOR_OBD_API_KEY?: string;
  MYOPERATOR_PUBLIC_IVR_ID?: string;
  MYOPERATOR_API_TOKEN?: string;
  MYOPERATOR_WABA_API_KEY?: string;
  MYOPERATOR_WABA_PHONE_ID?: string;
  MYOPERATOR_WABA_COMPANY_ID?: string;
  AUTHKEY_API_KEY?: string;
  AUTHKEY_WHATSAPP_NUMBER?: string;
  AUTHKEY_FORWARD_URL?: string;
  AUTHKEY_REPLY_WID?: string;
  MYOPERATOR_CALLER_ID?: string;
  /** The one phone every outgoing call rings first (Settings > Telephony); empty = each login's own MyOperator agent. */
  MYOPERATOR_OUTBOUND_NUMBER?: string;
  MYOPERATOR_REGION?: string;
  /** Overridable endpoints (tests point these at a stand-in). */
  MYOPERATOR_OBD_URL?: string;
  MYOPERATOR_RECORDING_URL?: string;
  MYOPERATOR_API_URL?: string;
  MYOPERATOR_WABA_URL?: string;

  // AI (Google AI Studio key) and e-mail
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  /** Gemini API base URL (rehearsal points it at a local stand-in). */
  GEMINI_API_URL?: string;
  AI_AUTO_PROCESS_CALLS?: string;
  /** Cloudflare Workers AI binding (optional). */
  AI?: any;
  /** E-mail (services/smtp.ts, imap.ts). Set from the mail server saved in Settings > Telephony > Two-way e-mail by
   *  mailEnv(env, sql); the Worker itself has none (the old Gmail mailbox is retired). */
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  /** 'ssl' (implicit TLS, 465) or 'starttls' (587). */
  SMTP_SECURITY?: string;
  /** Inbox server read with the same login (implicit TLS); port default 993. */
  IMAP_HOST?: string;
  IMAP_PORT?: string;
  SMTP_USERNAME?: string;
  SMTP_FROM?: string;
  SMTP_FROM_NAME?: string;
  /** Secret: Gmail app password for SMTP_USERNAME (GitHub secret SMTP_PASSWORD, uploaded by the pipeline). */
  SMTP_PASSWORD?: string;
  /** Secret: comma-separated MIS recipients. */
  MIS_RECIPIENTS?: string;
  EMAIL_ARCHIVE_TO?: string;
  /** Optional Reply-To for patient e-mail from the Email page: an address routed to this Worker (Cloudflare Email
   *  Routing) brings replies back into CareDesk; unset = replies go to SMTP_FROM's mailbox. */
  EMAIL_REPLY_TO?: string;

  /** Secret, optional: Firebase sign-in for the Android push, one JSON string: either a service-account key file, or the
   *  keyless form {"type":"workload_identity", ...} written by `node scripts/push-setup.mjs firebase-keyless` (used now:
   *  SecondMedic's Google organisation blocks key files). Set = the Android app gets a push for every notification
   *  (services/push.ts); unset = no push and no extra database work. */
  FCM_SERVICE_ACCOUNT?: string;
  /** Secret, optional: Web Push (VAPID) keys for the iPhone home-screen app and browsers, one JSON string
   *  {"publicKey","privateKey","subject"} written by scripts/push-setup.mjs (`node scripts/push-setup.mjs web`).
   *  Set = devices registered as 'web' get a push for every notification (services/push.ts, public/sw.js). */
  WEB_PUSH_VAPID?: string;
  /** Firebase endpoints (tests point these at a stand-in). */
  FCM_TOKEN_URL?: string;
  FCM_SEND_URL?: string;
  FCM_STS_URL?: string;
  FCM_IAM_URL?: string;
}
