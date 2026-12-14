// Choosing field staff e-mails the customer the person's details (migration staff_details_mail_to_customer):
// SecondMedic field staff (assign_staff / reassign_staff) and a partner staff job once it names a person; a changed person
// gets a fresh mail; no patient e-mail = one timeline note, no retries; cron_minute hands out the due list.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { staffDetailsMailText } from '../src/domain/staff-details-mail-text.ts';

test('field staff chosen -> customer staff-details mail is due, claimed once, recorded on the timeline', async () => {
  const db = await createTestDb();
  try {
    const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
    const ws = (await one(`select id from workspaces where code = 'HHC'`)).id;
    const agent = '5b5b5b5b-0000-4000-8000-000000000001';
    const staffA = '5b5b5b5b-0000-4000-8000-000000000002';
    const staffB = '5b5b5b5b-0000-4000-8000-000000000003';
    await db.query(`insert into profiles(id, workspace_id, full_name, role) values ($1, $2, 'Agent Cust', 'agent')`, [agent, ws]);
    await db.query(`insert into profiles(id, workspace_id, full_name, role, phone) values ($1, $2, 'Ravi Field', 'field_staff', '9811100011')`, [staffA, ws]);
    await db.query(`insert into profiles(id, workspace_id, full_name, role, phone) values ($1, $2, 'Sunil Field', 'field_staff', '9811100012')`, [staffB, ws]);
    const pid = (await one(`insert into patients(workspace_id, full_name, mobile) values ($1, 'Asha Rao', '9822200011') returning id`, [ws])).id;
    const cid = (await one(`insert into cases(workspace_id, patient_id, case_no, caller_name, booked_slot, booking_confirmed_at, stage, order_status)
      values ($1, $2, 'HHC-261212-00011', 'Rohit Rao', now() + interval '1 day', now(), 'deployment', 'unassigned') returning id`, [ws, pid])).id;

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
    const due = async () => (await system(`select staff_details_mail_due(10) d`)).d.map((x) => `${x.kind}:${x.id}`);
    const claim = async (kind, id) => (await system(`select staff_details_mail_claim($1, $2) k`, [kind, id])).k;
    const done = (kind, id, to, err = null) => system(`select staff_details_mail_done($1, $2, $3, 'subj', 'body', $4)`, [kind, id, to, err]);
    const timeline = async (like) => (await one(`select count(*)::int n from interactions where case_id = $1 and summary like $2`, [cid, like])).n;

    // users cannot call the system functions
    await expect(as(agent, `select staff_details_mail_due(10)`)).rejects.toThrow();
    await expect(as(agent, `select staff_details_mail_claim('assignment', gen_random_uuid())`)).rejects.toThrow();

    // no e-mail on the patient: one timeline note, no retries
    const [{ assign_staff: a1 }] = await as(agent, `select assign_staff($1, $2, 'visit')`, [cid, staffA]);
    expect(await due()).toEqual([`assignment:${a1}`]);
    expect(await claim('assignment', a1)).toEqual({ skip: 'no_recipient' });
    expect(await timeline('Staff details not e-mailed to the customer for Ravi Field%')).toBe(1);
    expect(await due()).toEqual([]);

    // the minute cron hands out the due list
    await db.query(`update patients set email = ' Rohit@Example.com ' where id = $1`, [pid]);
    const [{ reassign_staff: a2 }] = await as(agent, `select reassign_staff($1, $2, $3, 'staff_unavailable')`, [cid, a1, staffB]);
    const cron = (await system(`select cron_minute(false, false) r`)).r;
    expect(cron.staff_details_mail.map((x) => `${x.kind}:${x.id}`)).toEqual([`assignment:${a2}`]);
    expect(cron.errors.staff_details_mail).toBeUndefined();

    const k = await claim('assignment', a2);
    expect(k).toMatchObject({
      kind: 'assignment', to: 'rohit@example.com', staff_name: 'Sunil Field', staff_phone: '9811100012', task: 'Visit',
      case_no: 'HHC-261212-00011', patient_name: 'Asha Rao', customer_name: 'Rohit Rao', brand: expect.any(String), backup: false,
    });
    // claimed: not handed out again while it is being sent
    expect(await due()).toEqual([]);
    expect(await claim('assignment', a2)).toEqual({ skip: 'sending' });
    // a failed send is retried once the 2-minute claim has passed
    await done('assignment', a2, k.to, 'Mail server refused');
    await db.query(`update assignments set customer_mail_claimed_at = now() - interval '3 minutes' where id = $1`, [a2]);
    expect(await due()).toEqual([`assignment:${a2}`]);
    await claim('assignment', a2);
    await done('assignment', a2, k.to);
    expect((await one(`select customer_mail_sent_at is not null s from assignments where id = $1`, [a2])).s).toBe(true);
    expect(await timeline('Staff details of Sunil Field e-mailed to the customer (rohit@example.com)')).toBe(1);
    expect(await claim('assignment', a2)).toEqual({ skip: 'sent' });
    expect(await due()).toEqual([]);

    // a partner staff job: due once it names a person, again when the person changes; equipment never
    const nursing = (await one(`select id, name from services where workspace_id = $1 and active and category = 'nursing' order by code limit 1`, [ws]));
    const line = (await one(`insert into case_items(case_id, service_id) values ($1, $2) returning id`, [cid, nursing.id])).id;
    const bmm = (await one(`select id from providers where workspace_id = $1 and code = 'BMM'`, [ws])).id;
    const ref = (await one(`insert into case_referrals(workspace_id, case_id, provider_id, categories, status) values ($1, $2, $3, '{nursing}', 'accepted')
      on conflict (case_id, provider_id) do update set status = 'accepted' returning id`, [ws, cid, bmm])).id;
    const job = (await one(`insert into partner_deployments(workspace_id, case_id, referral_id, case_item_id, resource_type) values ($1, $2, $3, $4, 'staff') returning id`, [ws, cid, ref, line])).id;
    await db.query(`insert into partner_deployments(workspace_id, case_id, referral_id, case_item_id, resource_type, assigned_person_name) values ($1, $2, $3, $4, 'equipment', 'Delivery Guy')`, [ws, cid, ref, line]);
    expect(await due()).toEqual([]);
    await db.query(`update partner_deployments set assigned_person_name = 'Nurse Meena', assigned_person_phone = '9833300011', assigned_person_role = 'GNM Nurse',
      assigned_person_start = '2026-12-14' where id = $1`, [job]);
    expect(await due()).toEqual([`deployment:${job}`]);
    const kd = await claim('deployment', job);
    expect(kd).toMatchObject({ staff_name: 'Nurse Meena', staff_phone: '9833300011', staff_role: 'GNM Nurse', task: nursing.name, start_date: '2026-12-14' });
    expect(kd).not.toHaveProperty('partner');
    await done('deployment', job, kd.to);
    expect(await due()).toEqual([]);
    await db.query(`update partner_deployments set assigned_person_name = 'Nurse Kavya' where id = $1`, [job]);
    expect(await due()).toEqual([`deployment:${job}`]);
    // a cancelled job is not mailed
    await db.query(`update partner_deployments set status = 'cancelled' where id = $1`, [job]);
    expect(await due()).toEqual([]);

    // the mail names the staff member, the case and the helpline, and not the partner
    const mail = staffDetailsMailText({ ...kd, from: null, until: null, support_number: '+91 80493 68621', support_email: null });
    expect(mail.subject).toBe(`${kd.brand}: your staff member Nurse Meena [HHC-261212-00011]`);
    expect(mail.text).toContain('Dear Rohit Rao,');
    expect(mail.text).toContain('Name: Nurse Meena');
    expect(mail.text).toContain('Mobile: 9833300011');
    expect(mail.text).toContain('Role: GNM Nurse');
    expect(mail.text).toContain('Visit / duty time: From 14 Dec 2026');
    expect(mail.text).toContain('For any help, call +91 80493 68621, quoting case HHC-261212-00011.');
    expect(mail.text).not.toMatch(/Book My Medicare|SecondMedic/i);
  } finally { await db.close(); }
}, 120000);
