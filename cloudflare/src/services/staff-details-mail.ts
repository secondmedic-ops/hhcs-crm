// The customer gets the chosen field staff member's details by e-mail (migration staff_details_mail_to_customer).
// SecondMedic field staff (assignments) and a partner staff job's named person (partner_deployments) each get one mail to
// the patient's e-mail address, sent from the CareDesk mailbox (Settings > E-mail). The database decides who is due and
// the address (staff_details_mail_due / staff_details_mail_claim) and records the outcome on the timeline
// (staff_details_mail_done); this file only writes and sends the mail. Runs after any request that changed assignments /
// partner_deployments (with the security mail, services/security-mail.ts) and in the minute cron.
import { asSystem, type Sql } from '../db';
import type { Env } from '../env';
import { mailEnv, safeSmtpError, sendMail, smtpReady } from './smtp';
import { staffDetailsMailText, type Kind, type StaffDetailsClaim } from '../domain/staff-details-mail-text';

export type StaffDetailsDue = { kind: Kind; id: string }[];

/** Sends every customer staff-details mail that is due (a few per run). Never throws. dueList: what cron_minute (or the
 *  request's due query) already returned as 'staff_details_mail', so no extra transaction is opened for an empty list. */
export async function deliverStaffDetailsMails(env: Env, sql: Sql, mail: Env | undefined, dueList: StaffDetailsDue): Promise<{ sent: number; failed: number; changed: string[] }> {
  const out = { sent: 0, failed: 0, changed: [] as string[] };
  if (!dueList.length) return out;
  const menv = mail || await mailEnv(env, sql);
  for (const item of dueList) {
    try {
      const claim = await asSystem(sql, (tx) => tx`select staff_details_mail_claim(${item.kind}, ${item.id}::uuid) as k`);
      out.changed.push(...claim.changed);
      const k = claim.result[0]?.k as StaffDetailsClaim & { skip?: string };
      if (!k || k.skip) continue;
      const { subject, text } = staffDetailsMailText(k);
      let error: string | null = null;
      if (!smtpReady(menv)) error = 'The CareDesk mailbox is not set up (Settings > E-mail)';
      else {
        try { await sendMail(menv, { to: [k.to], subject, text, replyTo: menv.EMAIL_REPLY_TO }); }
        catch (e) { error = safeSmtpError(e); }
      }
      const done = await asSystem(sql, (tx) => tx`select staff_details_mail_done(${item.kind}, ${item.id}::uuid, ${k.to}, ${subject}, ${text}, ${error})`);
      out.changed.push(...done.changed);
      if (error) out.failed++; else out.sent++;
    } catch (e) {
      out.failed++;
      console.log('staff details mail', (e as Error).message);
    }
  }
  return out;
}
