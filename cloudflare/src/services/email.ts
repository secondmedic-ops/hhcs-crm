// Inbound email -> ticket. Point the Hinduja-branded mailbox (or a forwarding rule) at this Worker through Cloudflare
// Email Routing, OR polled automatically from the Gmail inbox via IMAP (services/imap.ts).
// Each mail lands on the patient's timeline; a new sender opens an enquiry case only if all intake rules agree.
import PostalMime from 'postal-mime';
import { asSystem, connect, pgArray, type Sql } from '../db';
import type { Env } from '../env';
import { notifyLive } from './live';
import { receiveFeedbackReply } from './feedback-replies';
import { classifyInbound, type EmailIntakeSettings } from './email-intake';
import { loadEmailIntakeSettings } from './myoperator-config';

export interface IngestOptions {
  settings?: EmailIntakeSettings;
  rateCardTerms?: string[];
}

/** Ingest a parsed RFC822 email message into the CareDesk case/patient timeline. */
export async function ingestParsedEmail(
  sql: Sql,
  env: Env,
  exec: ExecutionContext | undefined,
  mail: any,
  toAddress: string,
  options?: IngestOptions
): Promise<string[]> {
  const settings = options?.settings || await loadEmailIntakeSettings(sql);

  const from = String(mail.from?.address || (typeof mail.from === 'string' ? mail.from : '')).toLowerCase().trim();
  const rawHtml = String(mail.html || '');
  const htmlLinks = rawHtml.match(/https?:\/\/[^\s"'<>]+/gi)?.join('\n') || '';
  const bodyText = String(mail.text || rawHtml.replace(/<blockquote[\s\S]*?<\/blockquote>/gi, '').replace(/<[^>]+>/g, ' ')).trim();
  const text = String(mail.text || `${bodyText}\n> Quoted:\n${htmlLinks}`).trim().slice(0, 8000);

  const { changed } = await asSystem(sql, async (tx) => {
    const [w] = await tx`select id from workspaces where code = ${env.DEFAULT_WORKSPACE_CODE || 'HHC'}`;
    const ws = w.id;

    const feedback = await receiveFeedbackReply(tx, { workspace: ws, channel: 'email', sender: from, subject: String(mail.subject || ''), text, messageId: mail.messageId });
    if (feedback.handled) return;

    // Quick pre-check before further database queries
    const pre = classifyInbound(mail, { settings });
    if (pre.action === 'reject') return;

    // Step 2 lookups (in this workspace only):
    // 1. Case reference in subject/body
    const ref = `${mail.subject || ''} ${text}`.match(/[A-Z]{2,5}-\d{6}-\d{5}/)?.[0];
    let matchedCaseId: string | null = null;
    let patientId: string | null = null;

    if (ref) {
      const [kase] = await tx`select id, patient_id from cases where workspace_id = ${ws} and case_no = ${ref} limit 1`;
      if (kase) {
        matchedCaseId = kase.id;
        patientId = kase.patient_id;
      }
    }

    // 2. In-Reply-To / References matching a stored message_id
    if (!matchedCaseId) {
      const replyIds = [mail.inReplyTo, ...(mail.references ? String(mail.references).split(/\s+/) : [])]
        .map((x) => String(x || '').trim())
        .filter(Boolean);
      if (replyIds.length > 0) {
        const [prev] = await tx`select case_id, patient_id from inbound_emails
          where workspace_id = ${ws} and message_id = any(${pgArray(replyIds)}::text[]) and case_id is not null limit 1`;
        if (prev?.case_id) {
          matchedCaseId = prev.case_id;
          patientId = prev.patient_id;
        }
      }
    }

    // 3. Sender equals patient with an open case (not closed/cancelled) in this workspace
    if (!matchedCaseId && from) {
      const [kase] = await tx`select c.id, c.patient_id from cases c
        join patients p on p.id = c.patient_id
        where p.workspace_id = ${ws} and lower(p.email) = ${from} and c.stage not in ('closed', 'cancelled')
        order by c.created_at desc limit 1`;
      if (kase) {
        matchedCaseId = kase.id;
        patientId = kase.patient_id;
      }
    }

    // Rate card terms
    let rateCardTerms = options?.rateCardTerms;
    if (!rateCardTerms && settings.mode === 'on') {
      const svcRows = await tx`select name, code from services where active = true`;
      rateCardTerms = svcRows.flatMap((r) => [r.name, r.code]).filter(Boolean);
    }

    // Full classification
    const decision = classifyInbound(mail, { settings, rateCardTerms, matchedCaseId });

    if (decision.action === 'reject') {
      return;
    }

    if (decision.action === 'hold') {
      await tx`insert into inbound_emails (workspace_id, message_id, from_address, to_address, subject, text_body, patient_id, case_id, intake_status, intake_reason)
        values (${ws}, ${mail.messageId ?? null}, ${from}, ${toAddress}, ${mail.subject ?? null}, ${text}, null, null, 'held', ${decision.reason})
        on conflict do nothing`;
      return;
    }

    if (decision.action === 'attach') {
      const caseId = decision.caseId!;
      if (!patientId) {
        const [c] = await tx`select patient_id from cases where id = ${caseId}`;
        patientId = c?.patient_id ?? null;
      }
      const [saved] = await tx`insert into inbound_emails (workspace_id, message_id, from_address, to_address, subject, text_body, patient_id, case_id)
        values (${ws}, ${mail.messageId ?? null}, ${from}, ${toAddress}, ${mail.subject ?? null}, ${text}, ${patientId}, ${caseId})
        on conflict do nothing returning id`;
      if (mail.messageId && !saved) return;
      await tx`insert into interactions (workspace_id, case_id, patient_id, channel, direction, actor_label, summary, body, evidence)
        values (${ws}, ${caseId}, ${patientId}, 'email', 'inbound', ${mail.from?.name || from}, ${`Email: ${mail.subject || '(no subject)'}`}, ${text}, 'Ticket + mail copy')`;
      return;
    }

    if (decision.action === 'create') {
      const [r] = await tx`select create_enquiry(${tx.json({
        workspace_id: ws, source_channel: 'email', services_requested: `${mail.subject || ''}\n${text}`.slice(0, 500),
        patient: { full_name: mail.from?.name || from, email: from },
      })}) as r`;
      const caseId = r.r.case_id;
      patientId = r.r.patient_id;

      const [saved] = await tx`insert into inbound_emails (workspace_id, message_id, from_address, to_address, subject, text_body, patient_id, case_id)
        values (${ws}, ${mail.messageId ?? null}, ${from}, ${toAddress}, ${mail.subject ?? null}, ${text}, ${patientId}, ${caseId})
        on conflict do nothing returning id`;
      if (mail.messageId && !saved) return;
      await tx`insert into interactions (workspace_id, case_id, patient_id, channel, direction, actor_label, summary, body, evidence)
        values (${ws}, ${caseId}, ${patientId}, 'email', 'inbound', ${mail.from?.name || from}, ${`Email: ${mail.subject || '(no subject)'}`}, ${text}, 'Ticket + mail copy')`;
    }
  });

  if (exec && changed?.length) notifyLive(env, exec, changed);
  return changed;
}

export async function handleEmail(message: ForwardableEmailMessage, env: Env, exec: ExecutionContext) {
  const raw = await new Response(message.raw).arrayBuffer();
  const mail = await PostalMime.parse(raw);
  const sql = connect(env);
  try {
    const intakeSettings = await loadEmailIntakeSettings(sql);
    await ingestParsedEmail(sql, env, exec, mail, message.to, { settings: intakeSettings });
  } finally {
    exec.waitUntil(sql.end({ timeout: 2 }).catch(() => {}));
  }
  if (env.EMAIL_ARCHIVE_TO) await message.forward(env.EMAIL_ARCHIVE_TO);
}
