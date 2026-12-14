import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('ship4: typed provider person, confirm_assigned_person, Booking manpower gate, reached patient and role checks', async () => {
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
  const prov = Object.fromEntries((await db.query(`select id, code from providers where workspace_id = $1`, [ws])).rows.map((p) => [p.code, p.id]));
  await db.query(`update providers set contact_phone = '02240001111' where id = $1`, [prov.BMM]);

  const uid = (n) => `a0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const users = {
    agent1: uid(1),
    agent2: uid(2),
    coord1: uid(3),
    provBmm: uid(4),
    provSm: uid(5),
    admin: uid(6),
    disp: uid(7),
  };

  await db.query(
    `insert into profiles (id, workspace_id, role, full_name, email, provider_id, active) values
      ($1, $7, 'agent', 'Agent One', 'a1@example.com', null, true),
      ($2, $7, 'agent', 'Agent Two', 'a2@example.com', null, true),
      ($3, $7, 'coordinator', 'Coord One', 'c1@example.com', null, true),
      ($4, $7, 'provider', 'BMM Desk', 'bmm@example.com', $8, true),
      ($5, $7, 'provider', 'SM Desk', 'sm@example.com', $9, true),
      ($6, $7, 'admin', 'Admin One', 'adm@example.com', null, true)`,
    [users.agent1, users.agent2, users.coord1, users.provBmm, users.provSm, users.admin, ws, prov.BMM, prov.SM]
  );
  await db.query(`insert into profiles (id, workspace_id, role, full_name, email, active) values ($1, $2, 'dispatcher', 'Dispatcher One', 'd1@example.com', true)`, [users.disp, ws]);

  await db.query(
    `update workspaces set settings = settings || jsonb_build_object('default_coordinator_id', $1::text) where id = $2`,
    [users.coord1, ws]
  );

  const svcs = (await db.query(`select id, code, category from services where workspace_id = $1 and active and price > 0 order by code`, [ws])).rows;
  const nurseSvc = svcs.find((s) => ['nursing', 'physio', 'caretaker_attendant', 'eldercare', 'icu', 'homecare'].includes(s.category));
  const labSvc = svcs.find((s) => s.category === 'lab');
  expect(nurseSvc).toBeTruthy();

  const tpl = (await db.query(`select id from templates where code = 'T-03' and status = 'approved' limit 1`)).rows[0].id;
  const tplBook = (await db.query(`select id from templates where kind in ('whatsapp','sms','email') and status = 'approved' and code <> 'T-03' limit 1`)).rows[0].id;

  async function as(who, sql, params = []) {
    await db.exec('reset role');
    await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [users[who]]);
    await db.exec('set role caredesk_app');
    try {
      return await db.transaction(async (tx) => (await tx.query(sql, params)).rows);
    } finally {
      await db.exec('reset role');
    }
  }

  async function expectErr(who, sql, params, match) {
    try {
      await as(who, sql, params);
      throw new Error(`Expected ${who} query to fail matching ${match}`);
    } catch (e) {
      if (match instanceof RegExp) expect(e.message).toMatch(match);
      else expect(e.message).toContain(match);
    }
  }

  // ---- 1. Manpower case: moves from intake -> booking -> routed to BMM ----
  const [{ res: enq }] = await as('agent1', `select create_enquiry($1::jsonb) as res`, [JSON.stringify({
    patient: { full_name: 'Manpower Patient', mobile: '9820400001', address: '15 Turner Rd', pincode: '400050' },
    caller_name: 'Son Rajesh',
    caller_mobile: '9820400001',
    service_location: 'home',
    consent: true,
    service_ids: [nurseSvc.id],
    service_days: { [nurseSvc.id]: 5 },
  })]);
  const cid = enq.case_id;
  await db.query(`insert into calls(workspace_id, direction, customer_number, status, case_id) values ($1,'inbound','+919820400001','completed',$2)`, [ws, cid]);
  await as('coord1', `select coordinator_complete_review($1, $2::jsonb)`, [cid, JSON.stringify({ outcome: 'confirm_service' })]);
  await as('agent1', `select advance_case($1, null)`, [cid]);
  // route_case skips enquiry/pricing stages; add manual referral so BMM visibility works
  await db.query(`insert into case_referrals(workspace_id, case_id, provider_id, categories, status, auto, created_by) values ($1, $2, $3, '{"nursing"}', 'new', true, $4) on conflict (case_id, provider_id) do nothing`, [ws, cid, prov.BMM, users.agent1]);
  const nurseItem = (await db.query(`select id from case_items where case_id = $1`, [cid])).rows[0];
  await db.query(`update case_items set partner_id = $1 where id = $2`, [prov.BMM, nurseItem.id]);
  await as('agent1', `select send_quote($1, $2)`, [cid, tpl]);
  await as('agent1', `select record_quote_response($1, 'accepted', null, 'Agreed')`, [cid]);
  await as('coord1', `select confirm_booking($1, now() + interval '2 hours', $2, $3)`, [cid, users.coord1, tplBook]);

  // Booking gate requires "Assigned person confirmed" because manpower line is present
  await expectErr('coord1', `select advance_case($1, null)`, [cid], /Assigned person confirmed/);

  const [bmmRef] = (await db.query(`select id from case_referrals where case_id = $1 and provider_id = $2`, [cid, prov.BMM])).rows;
  expect(bmmRef).toBeTruthy();

  // Provider accepts lead and logs typed caregiver details WITHOUT any field-staff login
  await as('provBmm', `select update_referral($1, 'accepted')`, [bmmRef.id]);
  const [{ dep: d1 }] = await as('provBmm', `select log_deployment($1, $2::jsonb) as dep`, [
    bmmRef.id,
    JSON.stringify({
      case_item_id: nurseItem.id,
      resource_type: 'staff',
      status: 'dispatched',
      assigned_person_name: 'Sunita Patil',
      assigned_person_phone: '9820998877',
      assigned_person_role: 'GNM Nurse',
      assigned_person_start: '2026-11-27',
    }),
  ]);
  expect(d1.assigned_person_name).toBe('Sunita Patil');
  expect(d1.assigned_person_phone).toBe('9820998877');
  expect(d1.assigned_person_role).toBe('GNM Nurse');

  // Role isolation on confirm_assigned_person
  await expectErr('agent2', `select confirm_assigned_person($1, null)`, [d1.id], /owning agent or case coordinator/);
  await expectErr('provBmm', `select confirm_assigned_person($1, null)`, [d1.id], /owning agent or case coordinator/);
  await expectErr('admin', `select confirm_assigned_person($1, null)`, [d1.id], /owning agent or case coordinator/);

  // SM provider cannot see BMM lead or mark reached
  await expectErr('provSm', `select provider_mark_reached($1, now(), null)`, [d1.id], /Not allowed/);

  // The Dispatcher may confirm the partner's person too (Booking work on partner cases, 9 Dec 2026)
  const [{ dconf }] = await as('disp', `select confirm_assigned_person($1, null) as dconf`, [d1.id]);
  expect(dconf.ok).toBe(true);

  // Owning agent confirms assigned person -> notifies coordinator, Booking gate unblocks
  const [{ conf }] = await as('agent1', `select confirm_assigned_person($1, 'Verified qualification') as conf`, [d1.id]);
  expect(conf.ok).toBe(true);
  expect(conf.person_name).toBe('Sunita Patil');
  expect(conf.partner_desk_phone).toBe('02240001111');

  const coordNotifs = await as('coord1', `select title from notifications where user_id = $1 and link = $2`, [users.coord1, `/cases/${cid}`]);
  expect(coordNotifs.some((n) => n.title.includes('Assigned person confirmed'))).toBe(true);

  await as('coord1', `select advance_case($1, null)`, [cid]);
  const [cBooked] = (await db.query(`select stage from cases where id = $1`, [cid])).rows;
  expect(cBooked.stage).toBe('deployment');

  // Provider marks "Reached patient"; owning agent confirms arrival with family
  await as('provBmm', `select provider_mark_reached($1, now(), 'At gate')`, [d1.id]);
  const [{ res: reachConf }] = await as('agent1', `select confirm_reached_patient($1, 'Family confirmed arrival') as res`, [d1.id]);
  expect(reachConf.ok).toBe(true);

  // ---- 2. Non-manpower case (lab only) does NOT add "Assigned person confirmed" to Booking gate ----
  if (labSvc) {
    const [{ res: enq2 }] = await as('agent1', `select create_enquiry($1::jsonb) as res`, [JSON.stringify({
      patient: { full_name: 'Lab Only Patient', mobile: '9820400002', address: '20 Link Rd', pincode: '400058' },
      caller_name: 'Lab Caller',
      caller_mobile: '9820400002',
      service_location: 'home',
      consent: true,
      service_ids: [labSvc.id],
    })]);
    const cidLab = enq2.case_id;
    await db.query(`insert into calls(workspace_id, direction, customer_number, status, case_id) values ($1,'inbound','+919820400002','completed',$2)`, [ws, cidLab]);
    await as('coord1', `select coordinator_complete_review($1, $2::jsonb)`, [cidLab, JSON.stringify({ outcome: 'confirm_service' })]);
    await as('agent1', `select advance_case($1, null)`, [cidLab]);
    const [{ g: gLab }] = await as('coord1', `select case_gates($1) as g`, [cidLab]);
    expect(gLab.checks.some((c) => c.label === 'Assigned person confirmed')).toBe(false);
  }
}, 60000);
