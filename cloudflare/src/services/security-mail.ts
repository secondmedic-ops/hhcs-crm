// Security clearance mail when field staff are chosen for a case (migration field_staff_security_mail).
// SecondMedic field staff (assignments) and a partner staff job's named person (partner_deployments) each get one mail to
// the hospital security desk, sent from the CareDesk mailbox (Settings > E-mail). The database decides who is due and
// to whom (security_mail_due / security_mail_claim) and records the outcome (security_mail_done); this file only writes
// and sends the mail. Runs after any request that changed assignments / partner_deployments and in the minute cron.
import { asSystem, connect, type Sql } from '../db';
import type { Env } from '../env';
import { notifyLive } from './live';
import { mailEnv, safeSmtpError, sendMail, smtpReady } from './smtp';

import { securityMailText, type Kind, type SecurityMailClaim } from '../domain/security-mail-text';
import { deliverStaffDetailsMails, type StaffDetailsDue } from './staff-details-mail';

/** Sends every clearance mail that is due (a few per run). Never throws. dueList: what the minute cron's cron_minute
 *  already returned as 'security_mail' (saves a transaction every minute); without it the database is asked here. */
export async function deliverSecurityMails(env: Env, sql: Sql, mail?: Env, dueList?: { kind: Kind; id: string }[]): Promise<{ sent: number; failed: number; changed: string[] }> {
  const out = { sent: 0, failed: 0, changed: [] as string[] };
  const list = dueList ?? ((await asSystem(sql, (tx) => tx`select security_mail_due(10) as d`)).result[0]?.d || []) as { kind: Kind; id: string }[];
  if (!list.length) return out;
  const menv = mail || await mailEnv(env, sql);
  for (const item of list) {
    try {
      const claim = await asSystem(sql, (tx) => tx`select security_mail_claim(${item.kind}, ${item.id}::uuid) as k`);
      out.changed.push(...claim.changed);
      const k = claim.result[0]?.k as SecurityMailClaim & { skip?: string };
      if (!k || k.skip) continue;
      const { subject, text } = securityMailText(k);
      const to = k.to.join(', ');
      let error: string | null = null;
      if (!smtpReady(menv)) error = 'The CareDesk mailbox is not set up (Settings > E-mail)';
      else {
        try { await sendMail(menv, { to: k.to, subject, text }); }
        catch (e) { error = safeSmtpError(e); }
      }
      const done = await asSystem(sql, (tx) => tx`select security_mail_done(${item.kind}, ${item.id}::uuid, ${to}, ${subject}, ${text}, ${error})`);
      out.changed.push(...done.changed);
      if (error) out.failed++; else out.sent++;
    } catch (e) {
      out.failed++;
      console.log('security mail', (e as Error).message);
    }
  }
  return out;
}

/** After a request that changed assignments or partner jobs: send any clearance mail, and the customer's staff-details
 *  mail (services/staff-details-mail.ts), now instead of at the next minute. One query asks for both due lists. */
export function securityMailSoon(env: Env, exec: ExecutionContext, changed: string[]) {
  if (!changed.includes('assignments') && !changed.includes('partner_deployments')) return;
  exec.waitUntil((async () => {
    const sql = connect(env);
    try {
      const [due] = (await asSystem(sql, (tx) => tx`select security_mail_due(10) as s, staff_details_mail_due(10) as c`)).result;
      const security = (due?.s || []) as { kind: Kind; id: string }[];
      const customer = (due?.c || []) as StaffDetailsDue;
      if (!security.length && !customer.length) return;
      const mail = await mailEnv(env, sql);
      const r1 = await deliverSecurityMails(env, sql, mail, security);
      const r2 = await deliverStaffDetailsMails(env, sql, mail, customer);
      notifyLive(env, exec, [...new Set([...r1.changed, ...r2.changed])]);
    }
    catch (e) { console.log('security mail', (e as Error).message); }
    finally { await sql.end({ timeout: 2 }).catch(() => {}); }
  })());
}
