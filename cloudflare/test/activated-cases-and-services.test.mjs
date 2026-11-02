import { test, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

test('multi-service billing, freetext locations, and activated cases dashboard', { timeout: 120000 }, async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');
  const db = new PGlite();

  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
  const coordId = '80000000-0000-4000-8000-000000000001';
  const clientMgrId = '80000000-0000-4000-8000-000000000002';
  const docId = '80000000-0000-4000-8000-000000000003';

  await db.query(
    `insert into profiles (id, workspace_id, role, full_name, email, active) values
      ($1, $4, 'coordinator', 'Coord One', 'coord1@example.com', true),
      ($2, $4, 'client_manager', 'Client Mgr', 'clientmgr@example.com', true),
      ($3, $4, 'ward_doctor', 'Dr Smith', 'drsmith@hindujahospital.com', true)`,
    [coordId, clientMgrId, docId, ws]
  );

  async function asUser(userId, sql, params = []) {
    await db.exec('reset role');
    await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [userId]);
    await db.exec('set role caredesk_app');
    try {
      return await db.transaction(async (tx) => (await tx.query(sql, params)).rows);
    } finally {
      await db.exec('reset role');
    }
  }

  // 1. REQUIREMENT 2: Freetext Location in Doctor Raise Requirement
  const raiseRows = await asUser(
    docId,
    `select doctor_raise_requirement($1::jsonb) as res`,
    [JSON.stringify({
      branch: 'Mahim',
      building: 'OPD building',
      floor: 'S2',
      block: 'West block',
      ward: 'ICU 4',
      bed: 'Bed 12',
      patient: {
        full_name: 'Patient Alpha',
        mrn: 'MRN-1001',
        age: 65,
        gender: 'male',
      },
      decision_maker_name: 'Family Alpha',
      decision_maker_relation: 'Son',
      decision_maker_mobile: '9876543210',
      family_agreed: true,
      service_ids: [],
      other_requirements: 'Critical home care',
      priority: 'urgent',
    })]
  );

  const caseId = raiseRows[0].res.case_id;
  expect(caseId).toBeTruthy();

  const caseRow = (await db.query(
    `select hospital_building, hospital_floor, hospital_block, hospital_ward, hospital_bed from cases where id = $1`,
    [caseId]
  )).rows[0];

  expect(caseRow.hospital_building).toBe('OPD building');
  expect(caseRow.hospital_floor).toBe('S2');
  expect(caseRow.hospital_block).toBe('West block');
  expect(caseRow.hospital_ward).toBe('ICU 4');
  expect(caseRow.hospital_bed).toBe('Bed 12');

  // Move patient to new unlisted location
  await asUser(
    docId,
    `select ward_request_move($1::uuid, null, 'Bed 5', 'Mahim', 'IPD building', 'S1', 'North block', 'ICU 2')`,
    [caseId]
  );

  const movedRow = (await db.query(
    `select hospital_building, hospital_floor, hospital_block, hospital_ward, hospital_bed from cases where id = $1`,
    [caseId]
  )).rows[0];

  expect(movedRow.hospital_building).toBe('IPD building');
  expect(movedRow.hospital_floor).toBe('S1');
  expect(movedRow.hospital_block).toBe('North block');
  expect(movedRow.hospital_ward).toBe('ICU 2');
  expect(movedRow.hospital_bed).toBe('Bed 5');

  // 2. REQUIREMENT 1: Multiple Service Entries (12h Day Shift + 12h Night Shift)
  await db.query(`update cases set coordinator_id = $1 where id = $2`, [coordId, caseId]);

  const services = (await db.query(`select id, name, unit, price from services order by name`)).rows;
  const nurseSvc = services.find((s) => s.name.toLowerCase().includes('nurs')) || services[0];

  const item1Rows = await asUser(
    coordId,
    `insert into case_items (case_id, service_id, qty, shift, staff_count, period_days) values ($1, $2, 1, '12_day', 2, 15) returning id`,
    [caseId, nurseSvc.id]
  );
  const item1Id = item1Rows[0].id;

  const item2Rows = await asUser(
    coordId,
    `insert into case_items (case_id, service_id, qty, shift, staff_count, period_days) values ($1, $2, 1, '12_night', 1, 30) returning id`,
    [caseId, nurseSvc.id]
  );
  const item2Id = item2Rows[0].id;
  expect(item2Id).not.toBe(item1Id);

  // Update period on item 1 via set_item_period RPC (15 days, 1 shift/day, 12_day shift, 2 staff)
  await asUser(
    coordId,
    `select set_item_period($1::uuid, 15, current_date, 1, '12_day', 2)`,
    [item1Id]
  );

  const items = (await db.query(
    `select id, shift, staff_count, period_days, qty, unit_price, line_total from case_items where case_id = $1 order by created_at`,
    [caseId]
  )).rows;

  expect(items.length).toBe(2);
  expect(items[0].shift).toBe('12_day');
  expect(items[0].staff_count).toBe(2);
  expect(items[0].period_days).toBe(15);
  expect(Number(items[0].qty)).toBe(30);
  expect(Number(items[0].line_total)).toBe(Number(items[0].unit_price) * 30);

  expect(items[1].shift).toBe('12_night');
  expect(items[1].staff_count).toBe(1);
  expect(items[1].period_days).toBe(30);
  expect(Number(items[1].qty)).toBe(30);
  expect(Number(items[1].line_total)).toBe(Number(items[1].unit_price) * 30);

  // 3. REQUIREMENT 3: Separate Activated Cases Dashboard
  await db.transaction(async (tx) => {
    await tx.query(`select rpc_on()`);
    await tx.query(
      `insert into case_stage_history (case_id, from_stage, to_stage, changed_by, note) values ($1, 'pricing', 'deployment', $2, 'Service started')`,
      [caseId, coordId]
    );
    await tx.query(
      `update cases set stage = 'deployment', journey_state = 'active_care' where id = $1`,
      [caseId]
    );
  });

  const from = new Date(Date.now() - 7 * 86400e3).toISOString();
  const to = new Date(Date.now() + 7 * 86400e3).toISOString();

  const coordDashRows = await asUser(
    coordId,
    `select activated_cases_dashboard($1::timestamptz, $2::timestamptz, 'This Week') as res`,
    [from, to]
  );
  const coordDash = coordDashRows[0].res;
  expect(coordDash.summary.total_activated).toBe(1);
  expect(coordDash.summary.running_cases).toBe(1);
  expect(coordDash.summary.ended_cases).toBe(0);
  expect(coordDash.can_see_margin).toBe(true);
  expect(coordDash.cases[0].hospital_building).toBe('IPD building');
  expect(coordDash.cases[0].hospital_block).toBe('North block');
  expect(coordDash.cases[0].services_summary).toContain('Critical Care Nursing');

  const clientDashRows = await asUser(
    clientMgrId,
    `select activated_cases_dashboard($1::timestamptz, $2::timestamptz, 'This Week') as res`,
    [from, to]
  );
  const clientDash = clientDashRows[0].res;
  expect(clientDash.summary.total_activated).toBe(1);
  expect(clientDash.summary.running_cases).toBe(1);
  expect(clientDash.summary.ended_cases).toBe(0);
  expect(clientDash.can_see_margin).toBe(false);
  expect(clientDash.summary.total_margin).toBe(null);
  expect(clientDash.cases[0].margin).toBe(null);
});
