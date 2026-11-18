# Email Intake & Quality Gating

CareDesk CRM receives inbound emails via Cloudflare Email Routing (`handleEmail` in `cloudflare/src/services/email.ts`) and optional IMAP polling (`syncGmailInbox` in `cloudflare/src/services/imap.ts`).

Because the original SMTP/IMAP inbox (`customer.support@secondmedic.com`) is a general test mailbox receiving unrelated communications (pharmacy order replies, insurer GMC emails, vendor solicitations, and automated bounce notices), CareDesk enforces strict, multi-tiered rule-based intake gating before creating any new enquiry cases.

---

## 1. Core Principles & Philosophy

No keyword heuristic or NLP parser can interpret arbitrary free-text email with 100% certainty. The intake system provides a deterministic guarantee:
1. **Unanimous Agreement Required**: A new case is automatically created only when **every single gate and inclusion rule agrees**.
2. **Doubtful Mail Goes to Human Review**: Any mail with ambiguous content, unknown reply threads, or exclusion markers is held in the `Needs review` queue.
3. **Auditability**: Every decision is stored alongside its exact reason code (`intake_status`, `intake_reason`, `decided_by`, `decided_at`).
4. **Hyperdrive Efficiency**: Rejected mail costs **zero** database queries. When mode is `off`, the IMAP client does not even connect to Gmail.

---

## 2. Decision Pipeline (`classifyInbound`)

The intake decision function in `cloudflare/src/services/email-intake.ts` is pure and operates with zero database lookups during evaluation. Rules are evaluated in this strict sequential order. The first rule that matches decides the outcome:

```
[Inbound Email]
       │
       ▼
[Step 0: Intake Switch]
  ├── Mode is 'off'? ──────────────► REJECT (intake_off)
  └── To/Delivered-To != mailbox? ──► REJECT (not_intake_mailbox)
       │
       ▼
[Step 1: Hard Reject]
  ├── Sender from own domain? ─────► REJECT (own_domain)
  ├── Automated header detected? ──► REJECT (automated_header:...)
  ├── System/daemon sender? ───────► REJECT (system_sender)
  └── Blocked domain or sender? ───► REJECT (blocked_domain / blocked_sender)
       │
       ▼
[Step 2: Attach to Existing Case]
  ├── Matches case number in WS? ──► ATTACH (case_number_match)
  ├── In-Reply-To known message? ──► ATTACH (message_thread_match)
  └── Sender has open case in WS? ─► ATTACH (open_case_patient_match)
       │
       ▼
[Step 3: Unknown Reply or Forward]
  └── In-Reply-To, References, or
      Subject starts with Re:/Fwd: ─► HOLD (reply_to_unknown_thread)
       │
       ▼
[Step 4: Home-Care Request Verification]
  ├── Mode is not 'on'? ───────────► HOLD (intake_not_on)
  ├── Cleaned body < 20 chars? ────► HOLD (body_too_short)
  ├── Exclusion term matched? ─────► HOLD (excluded:<term>)
  └── Inclusion term matched? ─────► CREATE (home_care_verified)
       │
       └── (No home-care terms) ───► HOLD (no_home_care_terms)
```

### Action Outcomes
- **`reject`**: Mail is ignored completely. When polled over IMAP, it is flagged as Seen and never written to the database (0 DB cost).
- **`attach`**: Appended as an interaction to the existing case and timeline.
- **`hold`**: Saved to `inbound_emails` with `case_id = null`, `intake_status = 'held'`, and the respective `intake_reason`. Appears in the **Needs review** queue on the Email screen.
- **`create`**: Triggers `create_enquiry` with `source_channel = 'email'`, creating a verified home-care enquiry case.

---

## 3. Reason Codes Reference

| Reason Code | Action | Meaning |
|---|---|---|
| `intake_off` | Reject | Intake mode is set to `off`. IMAP poll does not connect. |
| `not_intake_mailbox` | Reject | Inbound recipient does not match the configured `mailbox`. |
| `own_domain` | Reject | Sender domain is in `own_domains` (e.g. `secondmedic.com`). |
| `automated_header:<hdr>` | Reject | Detected `Auto-Submitted`, `Precedence: bulk`, `List-Unsubscribe`, or bounce report. |
| `system_sender` | Reject | Sender address matches daemon or automated pattern (`mailer-daemon`, `noreply`). |
| `blocked_domain` | Reject | Sender domain is in `blocked_domains` list. |
| `blocked_sender` | Reject | Sender email is in `blocked_senders` list. |
| `case_number_match` | Attach | Subject or body contains a valid case number (`HHC-YYMMDD-NNNNN`) in this workspace. |
| `message_thread_match` | Attach | Email headers reference a message sent or received by CareDesk. |
| `open_case_patient_match`| Attach | Sender matches a patient with an active, open case in this workspace. |
| `reply_to_unknown_thread`| Hold | Reply (`Re:`) or forward (`Fwd:`) to a thread not known to CareDesk. |
| `intake_not_on` | Hold | Email arrived while mode was `attach_only`. |
| `body_too_short` | Hold | Stripped body has fewer than 20 characters of actual content. |
| `excluded:<term>` | Hold | Body or subject matched an exclusion keyword (e.g. `partnership`, `invoice`, `job`). |
| `no_home_care_terms` | Hold | Body has no recognizable rate-card service or home-care keywords. |
| `home_care_verified` | Create | Verified home care request containing active service or clinical terms. |

---

## 4. Settings & Storage

Settings are stored in the database in `integration_settings` under provider `email_intake` per workspace:
```json
{
  "mode": "off",
  "mailbox": "customer.support@secondmedic.com",
  "own_domains": ["secondmedic.com"],
  "blocked_domains": [
    "sbigeneral.in", "googlemail.com", "justdial.com", "microsoft.com",
    "tiktok.com", "zoom.us", "10times.com", "medprone.com", "indiahealth-exhibition.com",
    "medboundtimes.com", "makemytrip.com", "airindia.com", "tataaig.com",
    "trendmicro.com", "alibaba.com", "foundit.ai", "brandshield.com",
    "redpoints.com", "accounts.google.com", "getvisitapp.com", "internationalsos.com"
  ],
  "blocked_senders": []
}
```

These settings can be viewed and managed by workspace administrators and client managers in **Settings > Workspace > Email intake**.

---

## 5. Staff Review & Decision Queue

When an email is held (`intake_status = 'held'`), it appears in the **Needs review** filter on the `/email` screen (`src/pages/Email.jsx`).
Staff members with operational roles (`agent`, `coordinator`, `supervisor`, `admin`) can inspect the full email text and trigger one of four actions via `email_intake_decide`:
- **Create enquiry**: Calls `create_enquiry` using the email subject, sender, and cleaned body, assigning the email to the newly generated case.
- **Discard**: Sets status to `discarded` without creating a case.
- **Block sender**: Appends the sender's email to `blocked_senders` in `integration_settings`, then discards the email.
- **Block domain**: Appends the sender's domain to `blocked_domains` in `integration_settings`, then discards the email.

---

## 6. Migration Runbook: Switching to the Hinduja Mailbox

When transitioning from the SecondMedic test mailbox to the production Hinduja Home Care intake mailbox (e.g. `homecare@hindujahospital.com`), follow this recommended 3-stage rollout:

1. **Step 1: Configure Mailbox & Keep Mode Off**
   - In **Settings > Workspace > Email intake**, change **Intake mailbox** to the production address.
   - Configure DNS / Cloudflare Email Routing or SMTP credentials for the new mailbox.
   - Keep intake mode set to **Off**.
2. **Step 2: Monitor in Attach Only Mode (24-48 Hours)**
   - Change intake mode to **Attach only**.
   - Inbound emails that match existing cases or known patients with open cases will link automatically.
   - All new senders will be safely routed to the **Needs review** queue.
   - Have staff review the queue to verify that genuine patient enquiries arrive as expected and evaluate hold reasons.
3. **Step 3: Enable Auto-Creation (`On`)**
   - Switch intake mode to **On**.
   - Verified patient inquiries containing active rate-card services or clinical terms will automatically create enquiry cases.
   - Excluded inquiries and replies to unknown threads will continue to be safely held for human review.

---

## 7. Sending patient e-mail from the Hinduja mailbox

Outbound mail goes through `sendMail` (`cloudflare/src/services/smtp.ts`). By default it uses the Worker's Gmail values (`SMTP_*`, smtp.gmail.com:465). A mail server saved in **Settings > Telephony > Two-way e-mail** (row `smtp` in `integration_settings`, system-only, password never returned) replaces that whole set for every send: patient e-mail, templates, feedback, follow-ups and the MIS. Every sender calls `mailEnv(env, sql)` first; the row is read in the shared settings query (`loadMoSettings`), so the minute cron pays no extra query.

- Port 465 = SSL (implicit TLS); 587 = STARTTLS. On 587 the send is refused if the server does not offer STARTTLS, so the login never goes in clear. Port 25 is blocked on Cloudflare Workers.
- AUTH PLAIN when offered, else AUTH LOGIN (Exchange / on-premise servers).
- The Gmail inbox poller (`imap.ts`) keeps the Worker's own Gmail login. Replies to homecare@hindujahospital.com reach CareDesk only through the redirect from section 6.
- **Send from Gmail instead** deletes the saved row and goes back to the Worker values.
- **Send test e-mail** goes to the sender address, or to an address you type (use an outside inbox to check SPF / DKIM and the spam folder).

Hinduja IT needs to give: sender address, display name, SMTP host and port (465 or 587), login username, app password, confirmation that the mailbox may log in from outside their network (Cloudflare IPs change), the daily sending limit, and SPF / DKIM / DMARC for hindujahospital.com covering that server.
