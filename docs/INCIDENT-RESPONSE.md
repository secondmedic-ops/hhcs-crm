# CareDesk data breach runbook

What to do when patient or business data in CareDesk may have been seen, changed, copied or lost by someone who should not have it. Print it, keep a copy outside CareDesk (if CareDesk is down you still need it), and fill in the contacts table now, not during an incident.

Hinduja is the Data Fiduciary and SecondMedic the Data Processor (DPDP Act 2023). SecondMedic's duty is to contain the incident, preserve evidence and tell Hinduja at once; Hinduja decides and sends the notices to the Data Protection Board and to patients. CERT-In reporting (6 hours) applies to SecondMedic as the operator of the system.

## 1. Contacts (fill in before go-live)

| Role | Who | Phone | E-mail |
|---|---|---|---|
| Incident lead (SecondMedic) | | | |
| Deputy incident lead | | | |
| Technical lead (Supabase, Cloudflare, GitHub owner) | | | |
| Hinduja Data Protection Officer / grievance officer | | | |
| Hinduja operations contact | | | |
| SecondMedic management sign-off | | | |
| Legal counsel | | | |
| MyOperator support (telephony, recordings) | | | |
| CERT-In | | +91-1800-11-4949 | incident@cert-in.org.in |

Accounts the technical lead must be able to open within minutes: Supabase organisation "SecondMedic" (project `hhcs-crm`, Mumbai), Cloudflare account with Worker `hhcs-caredesk`, GitHub `secondmedic-ops/hhcs-crm` (secrets), MyOperator panel, Google AI Studio (Gemini key), the Gmail account `customer.support@secondmedic.com` (SMTP app password).

## 2. What counts as an incident

Start this runbook for any of these, even if unconfirmed:

- A login used by someone other than its owner (shared password, phishing, lost phone with a signed-in session).
- Patient data sent to the wrong person (wrong WhatsApp, e-mail, quote, export or recording).
- An unusual export, many recordings played, or many cases opened by one login (see the queries in section 6).
- A leaked secret: database password, service key, MyOperator or Gemini key, SMTP password, a `.env` file shared or committed.
- A security alert from Supabase, Cloudflare, GitHub or MyOperator; a report from staff, a patient, Hinduja or a researcher.
- Data deleted or changed in bulk without a reason; ransomware on a staff computer that is signed in to CareDesk.
- A provider or partner login (Book My Medicare, field staff) seeing cases that are not theirs.

Severity:

| Level | Meaning | Example |
|---|---|---|
| 1 Critical | Patient data of many people exposed or copied, or attacker still inside | Supervisor login stolen and used; database password leaked |
| 2 High | Patient data of a few people exposed, contained | One quote sent to the wrong number; one agent password shared |
| 3 Low | No patient data reached anyone, or a near miss | Leaked key revoked before use; phishing mail reported, no click |

Levels 1 and 2 follow every step below. Level 3: steps 3 and 4, a short note to Hinduja, then section 8.

## 3. First hour: contain

Write down the time you learned of it (IST) and everything you do, with times. Do not wipe or reinstall anything before section 4 is done unless the attacker is still active.

1. **One login is suspect.** Settings > Users > the user: untick **Active** and save. CareDesk refuses that login within 60 seconds (`profiles.active`, role cache 60 s). Then in Supabase > Authentication > Users, reset the password and remove their two-factor factor if the phone is lost. If a supervisor was in a staff workspace, end it.
2. **Many logins or unknown scope: sign everyone out.** Supabase > Project Settings > JWT Keys: rotate to a new signing key, then revoke the old one. Every existing token stops working (the Worker refreshes its key list within 10 minutes; redeploying the Worker makes it immediate). Staff sign in again.
3. **Secret leaked.** Rotate it at its source, then update the GitHub secret of the same name and run `SHIP.bat` so the Worker gets it:
   - Database password: Supabase > Project Settings > Database > Reset password, then GitHub secret `SUPABASE_DB_URL` (the pipeline rebuilds Hyperdrive from it).
   - Service key: Supabase > API keys > roll the secret key, then `SUPABASE_SERVICE_ROLE_KEY`.
   - MyOperator keys (`MYOPERATOR_*`), webhook key (Settings > Telephony shows where it is used), Gemini (`GEMINI_API_KEY` and Settings > AI), Gmail app password (`SMTP_PASSWORD`).
   - Cloudflare API token and GitHub tokens of anyone involved.
4. **Attacker still active or scope unknown at level 1: take CareDesk offline.** Cloudflare > Workers > `hhcs-caredesk` > Settings > Domains & Routes: disable the workers.dev route. The app and API stop; data stays in Supabase. Tell agents to take enquiries on paper (callback list) until it is back.
5. **Wrong recipient.** Ask the recipient in writing to delete the message and confirm deletion; record the answer.
6. **Ransomware or malware on a staff computer.** Disconnect it from the network, deactivate that person's login (step 1), do not sign in to CareDesk from it again.

## 4. Preserve evidence (before cleaning up)

Logs expire: Cloudflare Workers Logs keep only a few days, Supabase logs 7 days on the Pro plan. Export them first.

- **CareDesk access and audit logs** (who opened, exported, played what). As a supervisor: Audit, filter to the incident window, download the CSV of each tab (changes, access, exports). Or run the queries in section 6 in the Supabase SQL editor and download the results as CSV.
- **Supabase**: Logs > Auth (sign-ins, IPs) and Postgres logs for the window; download.
- **Cloudflare**: Workers > `hhcs-caredesk` > Logs for the window; download. Security > Events if a WAF rule fired.
- **GitHub**: organisation and repository audit log (secret changes, new collaborators, pushes).
- **MyOperator**: call log and recording downloads for the window.
- **Database snapshot**: Supabase > Database > Backups: note the latest backup time. Do not restore over production; restore to a new project if you need to compare.

Store the exports in one restricted folder (not in the repository, not in a personal mailbox). Record who collected each file and when.

## 5. Notify (clock starts when SecondMedic becomes aware)

| Deadline | Who tells whom | What |
|---|---|---|
| Immediately, within a few hours | SecondMedic incident lead to Hinduja DPO | What happened, data and number of patients affected as far as known, what was done, contact person. By phone, then in writing |
| 6 hours | SecondMedic to CERT-In (incident@cert-in.org.in, form on cert-in.org.in) | Required for listed cyber incidents: unauthorised access, data breach or leak, compromise of systems |
| Without delay | Hinduja to the Data Protection Board and to each affected patient | DPDP Rules: nature, extent, timing, likely impact, steps taken, what patients can do, contact. SecondMedic supplies the facts and can send patient messages if Hinduja asks |
| 72 hours | Hinduja to the Data Protection Board (detailed report) | Facts, cause, mitigation, people responsible, findings, notices sent. SecondMedic supplies sections 3, 4 and 6 |
| As agreed | SecondMedic management, MyOperator / Google / Groq if their systems were involved | |

Never post about the incident on social media or in group chats. Patient notices use the wording Hinduja approves.

## 6. Scope: what was touched

Run in Supabase > SQL editor (read-only). Replace the user id and the window (UTC; IST minus 5:30).

The database keeps only the last 5 days (IST) of `audit_log` and `access_log` (`20261126190000_audit_log_archive`). Older entries are in the dated CSV files: `log-archive/<date>/record-changes.csv` and `access-log.csv` on the project PC (`ARCHIVE-LOGS.bat`), or `HHCS-<log>-before-<date>-saved-<date>.csv` saved from Audit trail > Download and clear older. Keep those files for at least 180 days (CERT-In); for an older window, search them instead of the queries below. Each clear is an `access_log` row with action `archive`.

```sql
-- everything one login did in the window (opens, exports, recording plays, delegated staff sessions)
select at, action, entity, entity_id, meta, staff_id
from public.access_log
where user_id = '<user uuid>' and at between '<from>' and '<to>'
order by at;

-- unusual volume: logins by number of distinct cases opened and recordings played
select user_id, count(distinct entity_id) filter (where entity = 'case') cases,
       count(*) filter (where action = 'play_recording') recordings, count(*) total
from public.access_log
where at > now() - interval '24 hours'
group by user_id order by total desc;

-- changes made (who changed what)
select * from public.audit_log
where actor_id = '<user uuid>' and at between '<from>' and '<to>'
order by at;

-- user ids to names
select id, full_name, role, active from public.profiles;
```

From the case ids, count the affected patients and the kind of data (contact details, clinical notes, recordings, payments). Hinduja's notice needs the count and the kinds, not the names.

## 7. Recover

1. Fix the cause (password reset with two-factor, revoked key, code fix through the normal pipeline with a test).
2. If data was changed or deleted: restore the latest good backup into a **new** Supabase project, copy back only the affected rows, then check them with the case owner. Never restore over production without the incident lead's sign-off; it loses everything since the backup.
3. Turn the Worker route back on (step 3.4), have one supervisor sign in and open a case, then let staff back in.
4. Watch the access log (section 6 volume query) daily for two weeks.

## 8. After the incident (within 2 weeks)

Write one page: timeline, cause, data and patients affected, notices sent and when, what went well, what changes (with owner and date). Send it to Hinduja and SecondMedic management. Add the changes to section 9 and update this runbook.

## 9. Readiness checklist

Review monthly. Status as of 28 Oct 2026.

| Item | Status | How |
|---|---|---|
| Contacts table above filled in and printed | Open | Section 1 |
| Two-factor sign-in for admin, platform admin, supervisors, Hinduja logins | Open (0 of 17 logins enrolled) | Each user: profile > Two-factor; then require it |
| Leaked password protection | Open | Supabase > Authentication > Attack Protection |
| Restore tested | Open | Restore the latest backup into a scratch project, open a case, delete the project |
| Copy of data outside Supabase | Open | Weekly Settings > Data > Export everything, stored encrypted by the incident lead |
| Logs kept 180 days (CERT-In) | Partial: CareDesk access and audit logs are in the database; Supabase 7 days, Cloudflare a few days | Monthly export of Supabase auth logs to the restricted folder |
| Groq as a sub-processor for call recordings approved by Hinduja | Open | Or switch the AI key to Gemini (Settings > AI) |
| Field staff seeing patient numbers approved by Hinduja | Open | |
| Breach drill (walk through section 3 to 6 on a made-up case) | Open | Twice a year |
| Database functions with a fixed search path | Done (28 Oct 2026, except the 4 RLS helpers kept inlinable) | `20261028155000_pin_function_search_path.sql` |
| Rate limit for unauthenticated requests shared across Worker instances | Done (28 Oct 2026) | `PUBLIC_LIMITER` in `wrangler.jsonc` |
| API answers cross-site requests only from CareDesk's own pages and the mobile app | Done (28 Oct 2026) | `corsOrigin` in `cloudflare/src/security.ts` |
| Supabase public Data API closed to tables, views and functions | Done (26 Oct 2026) | `function-grants.test.mjs` |
