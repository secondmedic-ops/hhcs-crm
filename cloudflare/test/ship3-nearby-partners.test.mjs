import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('ship3: provider_zones, pincode zone_id mapping, nearby-first partner matrix and coordinator zone override', async () => {
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
  const provRows = (await db.query(`select id, code from providers where workspace_id = $1`, [ws])).rows;
  const prov = Object.fromEntries(provRows.map((p) => [p.code, p.id]));
  const zones = Object.fromEntries((await db.query(`select id, name, pincodes from zones where workspace_id = $1 and active`, [ws])).rows.map((z) => [z.name, z]));

  const zNames = Object.keys(zones);
  expect(zNames.length).toBeGreaterThanOrEqual(2);
  const zoneA = zones[zNames[0]];
  const zoneB = zones[zNames[1]];
  const pinA = zoneA.pincodes[0];
  const pinB = zoneB.pincodes[0];

  const uid = (n) => `90000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const users = {
    agent: uid(1),
    coord: uid(2),
    admin: uid(3),
    provBmm: uid(4),
    sup: uid(5),
    disp: uid(6),
  };

  await db.query(
    `insert into profiles (id, workspace_id, role, full_name, email, provider_id, active) values
      ($1, $5, 'agent', 'Agent One', 'a1@example.com', null, true),
      ($2, $5, 'coordinator', 'Coord One', 'c1@example.com', null, true),
      ($3, $5, 'admin', 'Admin One', 'adm@example.com', null, true),
      ($4, $5, 'provider', 'BMM Desk', 'bmm@example.com', $6, true),
      ($7, $5, 'supervisor', 'Sup One', 'sup@example.com', null, true),
      ($8, $5, 'dispatcher', 'Disp One', 'disp@example.com', null, true)`,
    [users.agent, users.coord, users.admin, users.provBmm, ws, prov.BMM, users.sup, users.disp]
  );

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

  // 1. Admin configures provider_zones via RPC: SM serves zoneA only, BMM serves zoneB only
  await as('admin', `select set_provider_zones($1, array[$2::uuid])`, [prov.SM, zoneA.id]);
  await as('coord', `select set_provider_zones($1, array[$2::uuid])`, [prov.BMM, zoneB.id]);

  // Agent and provider cannot modify provider_zones
  await expectErr('agent', `insert into provider_zones(workspace_id, provider_id, zone_id) values ($1, $2, $3)`, [ws, prov.BMM, zoneA.id], /row-level security/);
  await expectErr('provBmm', `select set_provider_zones($1, array[$2::uuid])`, [prov.BMM, zoneA.id], /administrators, coordinators or supervisors/);

  // 2. Active priced service + offers: BMM is cheaper (1000) than SM (1500), to prove nearby beats price sorting
  const svc = (await db.query(`select id, unit from services where workspace_id = $1 and active and price > 0 limit 1`, [ws])).rows[0];
  const [{ d: today }] = (await db.query(`select ws_today($1)::text d`, [ws])).rows;

  const [{ offer_sm: offSm }] = (await as('coord', `select set_partner_offer(jsonb_build_object('provider_id', $1::uuid, 'service_id', $2::uuid, 'unit', $3::text, 'price', 1500, 'effective_from', $4::date)) as offer_sm`, [prov.SM, svc.id, svc.unit, today])).rows ?? (await as('coord', `select set_partner_offer(jsonb_build_object('provider_id', $1::uuid, 'service_id', $2::uuid, 'unit', $3::text, 'price', 1500, 'effective_from', $4::date)) as offer_sm`, [prov.SM, svc.id, svc.unit, today]));
  const offBmm = (await as('coord', `select set_partner_offer(jsonb_build_object('provider_id', $1::uuid, 'service_id', $2::uuid, 'unit', $3::text, 'price', 1000, 'effective_from', $4::date)) as id`, [prov.BMM, svc.id, svc.unit, today]))[0].id;

  // 3. Case created with no pincode first, then pincode updated via set_case_requirements -> zone_id resolved via zone_for_pincode
  const [{ res: enq }] = await as('agent', `select create_enquiry($1::jsonb) as res`, [JSON.stringify({
    patient: { full_name: 'Zone Patient', mobile: '9820200001' },
    caller_name: 'Zone Caller',
    caller_mobile: '9820200001',
    service_location: 'home',
    consent: true,
    expected_discharge_on: '2026-12-31',
    service_ids: [svc.id],
    service_days: { [svc.id]: 3 },
  })]);
  const cid = enq.case_id;

  await db.query(`insert into calls(workspace_id, direction, customer_number, status, case_id) values ($1,'inbound','+919820200001','completed',$2)`, [ws, cid]);
  await as('coord', `select coordinator_complete_review($1, $2::jsonb)`, [cid, JSON.stringify({ outcome: 'confirm_service' })]);
  await as('agent', `select set_case_requirements($1, $2::jsonb)`, [cid, JSON.stringify({ service_location: 'home', address: '12 Main Rd', pincode: pinA })]);

  const [cRow] = (await db.query(`select zone_id, pincode from cases where id = $1`, [cid])).rows;
  expect(cRow.pincode).toBe(pinA);
  expect(cRow.zone_id).toBe(zoneA.id);

  // 4. case_partner_matrix returns serves_area and lists SM (zoneA) first despite BMM being cheaper
  const [{ m: matrix }] = await as('agent', `select case_partner_matrix($1) as m`, [cid]);
  expect(matrix.zone_id).toBe(zoneA.id);
  const offers = matrix.lines[0].offers.filter((o) => !o.rate_card); // the two selling offers (partners with only a buying rate follow)
  expect(offers.length).toBe(2);
  expect(offers[0].provider_id).toBe(prov.SM);
  expect(offers[0].serves_area).toBe(true);
  expect(offers[1].provider_id).toBe(prov.BMM);
  expect(offers[1].serves_area).toBe(false);

  // 5. choose_item_partner: only the Dispatcher or a supervisor chooses (20261214130000); the outside-zone BMM is refused
  //    to both, SM is allowed
  const itemId = matrix.lines[0].item_id;
  await expectErr('agent', `select choose_item_partner($1, $2, null)`, [itemId, offSm], /Only the Dispatcher or a supervisor/);
  await expectErr('coord', `select choose_item_partner($1, $2, 'coordinator override')`, [itemId, offSm], /Only the Dispatcher or a supervisor/);
  await expectErr('disp', `select choose_item_partner($1, $2, null)`, [itemId, offBmm], /does not service this case zone/i);
  await as('disp', `select choose_item_partner($1, $2, null)`, [itemId, offSm]);
  await expectErr('sup', `select choose_item_partner($1, $2, 'supervisor override')`, [itemId, offBmm], /does not service this case zone/i);

  // 6. Updating pincode to pinB flips zone_id to zoneB cleanly
  await as('agent', `select set_case_requirements($1, $2::jsonb)`, [cid, JSON.stringify({ service_location: 'home', address: '99 Bandra', pincode: pinB })]);
  const [cRowB] = (await db.query(`select zone_id from cases where id = $1`, [cid])).rows;
  expect(cRowB.zone_id).toBe(zoneB.id);

  // 7. Role checks: admin sees zero patient data; provider sees zero calls
  expect((await as('admin', `select id from v_cases`)).length).toBe(0);
  expect((await as('provBmm', `select id from v_calls`)).length).toBe(0);
}, 60000);
