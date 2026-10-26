import type { Env } from '../env';
import { asSystem, type Sql } from '../db';
import { sendWhatsApp } from './myoperator';
import { sendMail, smtpReady } from './smtp';

export interface PatientFollowupClaim {
  case_id: string;
  case_no: string;
  patient_id: string;
  patient_name: string | null;
  caller_name: string | null;
  mobile: string | null;
  email: string | null;
  callback_id: string | null;
  message_text: string;
  workspace_id: string;
  template_id?: string | null;
}

export async function deliverPatientFollowup(env: Env, sql: Sql, claim: PatientFollowupClaim) {
  const changed: string[] = ['cases', 'callbacks', 'interactions'];
  let sentVia: string | null = null;

  // 1. Dispatch WhatsApp message if mobile is present and WABA configured. Three days after the service the patient is
  // usually outside WhatsApp's 24-hour window, where plain text is refused: send T-11's approved WABA template when
  // Settings > Templates names one (as every other WhatsApp send does), else the text.
  if (claim.mobile) {
    try {
      const [tpl] = claim.template_id ? await sql`select provider_template_name from templates where id = ${claim.template_id}::uuid` : [];
      const res = await sendWhatsApp(env, {
        to: claim.mobile,
        text: claim.message_text,
        templateName: tpl?.provider_template_name || null,
      }, sql);
      if (!res?.skipped) {
        sentVia = 'whatsapp';
        await asSystem(sql, (tx) => tx`
          insert into interactions (workspace_id, case_id, patient_id, channel, direction, summary, body, template_id, meta)
          values (${claim.workspace_id}::uuid, ${claim.case_id}::uuid, ${claim.patient_id}::uuid, 'whatsapp', 'outbound',
            'Post-service follow-up WhatsApp message sent to patient', ${claim.message_text}, ${claim.template_id || null}::uuid,
            ${tx.json({ via: 'waba', to: claim.mobile, response: res })})
        `);
      }
    } catch (e) {
      console.log('followup whatsapp delivery error', (e as Error).message);
    }
  }

  // 2. Dispatch Email if email is present and SMTP is ready
  if (claim.email && smtpReady(env)) {
    try {
      await sendMail(env, {
        to: [claim.email],
        subject: `Hinduja Home Care Services · Patient Care Follow-up [${claim.case_no}]`,
        text: claim.message_text,
      });
      sentVia = sentVia ? sentVia + '+email' : 'email';
      await asSystem(sql, (tx) => tx`
        insert into interactions (workspace_id, case_id, patient_id, channel, direction, summary, body, template_id, meta)
        values (${claim.workspace_id}::uuid, ${claim.case_id}::uuid, ${claim.patient_id}::uuid, 'email', 'outbound',
          'Post-service follow-up Email sent to patient', ${claim.message_text}, ${claim.template_id || null}::uuid,
          ${tx.json({ via: 'smtp', to: claim.email })})
      `);
    } catch (e) {
      console.log('followup email delivery error', (e as Error).message);
    }
  }

  return { ok: true, sentVia, changed };
}

