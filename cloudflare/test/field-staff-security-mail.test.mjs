// Choosing field staff sends the hospital security desk a clearance mail with the person's name and the case details
// (migration field_staff_security_mail): SecondMedic field staff (assign_staff / reassign_staff) and a partner staff job
// once it names a person; a changed person gets a fresh mail; no security address = one failed log row, no retries.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { securityMailText } from '../src/domain/security-mail-text.ts';

test('field staff chosen -> security clearance mail is due, claimed once, recorded', async () => {
  const db = await createTestDb();
  try {
    const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
    const ws = (await one(`select id from workspaces where code = 'HHC'`)).id;
    const agent = '5a5a5a5a-0000-4000-8000-000000000001';
    const staffA = '5a5a5a5a-0000-4000-8000-000000000002';
    const staffB = '5a5a5a5a-0000-4000-8000-000000000003';
    await db.query(`insert into profiles(id, workspace_id, full_name, role) values ($1, $2, 'Agent Sec', 'agent')`, [agent, ws]);
    await db.query(`insert into profiles(id, workspace_id, full_name, role, phone) values ($1, $2, 'Ravi Field', 'field_staff', '9811100001')`, [staffA, ws]);
    await db.query(`insert into profiles(id, workspace_id, full_name, role, phone) values ($1, $2, 'Sunil Field', 'field_staff', '9811100002')`, [staffB, ws]);
    const pid = (await one(`insert into patients(workspace_id, full_name, mobile, mrn, age, gender) values ($1, 'Asha Rao', '9822200001', 'UH123', 70, 'F') returning id`, [ws])).id;
    const cid = (await one(`insert into cases(workspace_id, patient_id, case_no, booked_slot, booking_confirmed_at, stage, order_status, hospital_name, hospital_ward, hospital_room, hospital_bed)
      values ($1, $2, 'HHC-261212-00001', now() + interval '1 day', now(), 'deployment', 'unassigned', 'Hinduja Khar', 'W5', '512', 'B2') returning id`, [ws, pid])).id;

    const as = async (user, sql, params = []) => {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [user]);
      await db.exec('set role caredesk_app');
      try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
    };
    const system = async (sql, params = []) => {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.role', 'service_role', false), set_config('request.jwt.claim.sub', '', false)`);
      return (await db.query(sql, params)).rows[0];
    };
    const due = async () => (await system(`select security_mail_due(10) d`)).d.map((x) => `${x.kind}:${x.id}`);
    const claim = async (kind, id) => (await system(`select security_mail_claim($1, $2) k`, [kind, id])).k;
    const done = (kind, id, to, err = null) => system(`select security_mail_done($1, $2, $3, 'subj', 'body', $4)`, [kind, id, to, err]);

    // users cannot call the system functions
    await expect(as(agent, `select security_mail_due(10)`)).rejects.toThrow();

    // no security address set: the claim writes one failed log row and stops retrying
    const [{ assign_staff: a1 }] = await as(agent, `select assign_staff($1, $2, 'visit')`, [cid, staffA]);
    expect(await due()).toEqual([`assignment:${a1}`]);
    expect(await claim('assignment', a1)).toEqual({ skip: 'no_recipient' });
    expect((await one(`select status, error from security_mail_log where assignment_id = $1`, [a1])).status).toBe('failed');
    expect(await due()).toEqual([]);

    // address set in Settings (several, comma separated); a resend tries again
    await db.query(`update workspaces set settings = settings || '{"security_mail_to": "Security@Hinduja.test, desk2@hinduja.test"}' where id = $1`, [ws]);
    await as(agent, `select resend_field_staff_security_mail($1)`, [a1]);
    expect(await due()).toEqual([`assignment:${a1}`]);
    const k = await claim('assignment', a1);
    expect(k).toMatchObject({
      kind: 'assignment', to: ['desk2@hinduja.test', 'security@hinduja.test'], staff_name: 'Ravi Field', staff_phone: '9811100001',
      case_no: 'HHC-261212-00001', patient_name: 'Asha Rao', uhid: 'UH123', hospital: 'Hinduja Khar', ward: 'W5', room: '512', bed: 'B2', backup: false,
    });
    // claimed: not handed out again while it is being sent
    expect(await due()).toEqual([]);
    expect(await claim('assignment', a1)).toEqual({ skip: 'sending' });
    await done('assignment', a1, k.to.join(', '));
    const sent = await one(`select security_mail_sent_at is not null s, security_mail_to t from assignments where id = $1`, [a1]);
    expect(sent).toEqual({ s: true, t: 'desk2@hinduja.test, security@hinduja.test' });
    expect((await one(`select count(*)::int n from interactions where case_id = $1 and summary like 'Security clearance mail sent for Ravi Field%'`, [cid])).n).toBe(1);
    expect(await claim('assignment', a1)).toEqual({ skip: 'sent' });

    // the case screen reads the log
    expect((await as(agent, `select status from security_mail_log where assignment_id = $1 order by created_at`, [a1])).map((r) => r.status)).toEqual(['failed', 'sent']);

    // reassigning to another person: the new assignment gets its own mail
    const [{ reassign_staff: a2 }] = await as(agent, `select reassign_staff($1, $2, $3, 'staff_unavailable')`, [cid, a1, staffB]);
    expect(await due()).toEqual([`assignment:${a2}`]);
    expect((await claim('assignment', a2)).staff_name).toBe('Sunil Field');
    await done('assignment', a2, 'security@hinduja.test', 'Mail server refused');
    // a failed send is retried (up to 3 tries) once the 2-minute claim has passed
    await db.query(`update assignments set security_mail_claimed_at = now() - interval '3 minutes' where id = $1`, [a2]);
    expect(await due()).toEqual([`assignment:${a2}`]);

    // a partner staff job: due once it names a person, again when the person changes; equipment never
    const nursing = (await one(`select id from services where workspace_id = $1 and active and category = 'nursing' order by code limit 1`, [ws])).id;
    const line = (await one(`insert into case_items(case_id, service_id) values ($1, $2) returning id`, [cid, nursing])).id;
    const bmm = (await one(`select id from providers where workspace_id = $1 and code = 'BMM'`, [ws])).id;
    const ref = (await one(`insert into case_referrals(workspace_id, case_id, provider_id, categories, status) values ($1, $2, $3, '{nursing}', 'accepted')
      on conflict (case_id, provider_id) do update set status = 'accepted' returning id`, [ws, cid, bmm])).id;
    await db.query(`update assignments set security_mail_attempts = 3 where id = $1`, [a2]);
    const job = (await one(`insert into partner_deployments(workspace_id, case_id, referral_id, case_item_id, resource_type) values ($1, $2, $3, $4, 'staff') returning id`, [ws, cid, ref, line])).id;
    await db.query(`insert into partner_deployments(workspace_id, case_id, referral_id, case_item_id, resource_type, assigned_person_name) values ($1, $2, $3, $4, 'equipment', 'Delivery Guy')`, [ws, cid, ref, line]);
    expect(await due()).toEqual([]);
    await db.query(`update partner_deployments set assigned_person_name = 'Nurse Meena', assigned_person_phone = '9833300001', assigned_person_role = 'GNM Nurse' where id = $1`, [job]);
    expect(await due()).toEqual([`deployment:${job}`]);
    const kd = await claim('deployment', job);
    expect(kd).toMatchObject({ staff_name: 'Nurse Meena', staff_phone: '9833300001', staff_role: 'GNM Nurse', partner: expect.any(String), case_no: 'HHC-261212-00001' });
    await done('deployment', job, 'security@hinduja.test');
    expect(await due()).toEqual([]);
    await db.query(`update partner_deployments set assigned_person_name = 'Nurse Kavya' where id = $1`, [job]);
    expect(await due()).toEqual([`deployment:${job}`]);

    // the mail itself names the staff member and the case
    const mail = securityMailText(k, new Date('2026-12-12T06:30:00Z'));
    expect(mail.subject).toBe('Security clearance: Ravi Field for Asha Rao (HHC-261212-00001)');
    expect(mail.text).toContain('Name: Ravi Field');
    expect(mail.text).toContain('Mobile: 9811100001');
    expect(mail.text).toContain('Case ID: HHC-261212-00001');
    expect(mail.text).toContain('UHID: UH123');
    expect(mail.text).toContain('Hospital: Hinduja Khar');
    expect(mail.text).toContain('Age / gender: 70 yrs / Female');
  } finally { await db.close(); }
}, 120000);
