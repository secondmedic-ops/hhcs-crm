import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('dashboard case scope sync: a case created by user A, owned/coordinated by B, appears in B dashboard_kpis and activated_cases_dashboard', async () => {
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;

  const userA = '11111111-1111-4000-8000-000000000001'; // Agent / Creator
  const coordB = '22222222-2222-4000-8000-000000000002'; // investigator B (Owner/investigator)
  const coordC = '33333333-3333-4000-8000-000000000003'; // investigator C (Unrelated)
  const sup = '44444444-4444-4000-8000-000000000004';    // Supervisor (Senior)

  await db.query(
    `insert into profiles (id, workspace_id, role, full_name, email, active) values
      ($1, $5, 'agent', 'Agent Alice', 'alice@demo.local', true),
      ($2, $5, 'investigator', 'investigator Bob', 'bob@demo.local', true),
      ($3, $5, 'investigator', 'investigator Charlie', 'charlie@demo.local', true),
      ($4, $5, 'supervisor', 'Supervisor Jane', 'jane@demo.local', true)`,
    [userA, coordB, coordC, sup, ws]
  );

  async function as(userId, sql, params = []) {
    await db.exec('reset role');
    await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [userId]);
    await db.exec('set role caredesk_app');
    try {
      return await db.transaction(async (tx) => (await tx.query(sql, params)).rows);
    } finally {
      await db.exec('reset role');
    }
  }

  const services = (await db.query(`select id, code, name, category, price, unit from services where active`)).rows;
  const nurseSvc = services.find((s) => s.category === 'nursing') || services[0];

  // 1. User A creates Case 1 (owned by coordB)
  const [{ create_enquiry: enq1 }] = await as(
    userA,
    `select create_enquiry($1::jsonb)`,
    [JSON.stringify({
      patient: { full_name: 'Patient One', mobile: '9820011111', address: 'Bandra', pincode: '400050' },
      caller_name: 'Family Member',
      caller_relation: 'son',
      source_channel: 'phone',
      consent: true,
      service_ids: [nurseSvc.id],
    })]
  );
  const case1Id = enq1.case_id;

  // Set coordB as owner_id (and investigator_id so it is not in the unassigned Needs investigator pool) on Case 1
  await db.query(`update cases set owner_id = $1, investigator_id = $1 where id = $2`, [coordB, case1Id]);

  // 2. User A creates Case 2 (coordinated by coordB)
  const [{ create_enquiry: enq2 }] = await as(
    userA,
    `select create_enquiry($1::jsonb)`,
    [JSON.stringify({
      patient: { full_name: 'Patient Two', mobile: '9820011122', address: 'Khar', pincode: '400052' },
      caller_name: 'Family Member',
      caller_relation: 'daughter',
      source_channel: 'phone',
      consent: true,
      service_ids: [nurseSvc.id],
    })]
  );
  const case2Id = enq2.case_id;

  // Set coordB as investigator_id on Case 2 (restore owner_id to userA so coordC has no access)
  await db.query(`update cases set investigator_id = $1, owner_id = $2 where id = $3`, [coordB, userA, case2Id]);

  const from = new Date(Date.now() - 7 * 86400e3).toISOString();
  const to = new Date(Date.now() + 7 * 86400e3).toISOString();

  // 3. Test dashboard_kpis
  const [{ dashboard_kpis: kpiA }] = await as(userA, `select dashboard_kpis($1::timestamptz, $2::timestamptz)`, [from, to]);
  const [{ dashboard_kpis: kpiB }] = await as(coordB, `select dashboard_kpis($1::timestamptz, $2::timestamptz)`, [from, to]);
  const [{ dashboard_kpis: kpiC }] = await as(coordC, `select dashboard_kpis($1::timestamptz, $2::timestamptz)`, [from, to]);
  const [{ dashboard_kpis: kpiSup }] = await as(sup, `select dashboard_kpis($1::timestamptz, $2::timestamptz)`, [from, to]);

  // User A created both cases
  expect(Number(kpiA.funnel.enquiries)).toBe(2);

  // investigator B did NOT create either case, but is owner of Case 1 and investigator of Case 2
  // Both cases must appear in investigator B's KPIs
  expect(Number(kpiB.funnel.enquiries)).toBe(2);

  // investigator C has no connection to either case
  expect(Number(kpiC.funnel.enquiries)).toBe(0);

  // Supervisor sees both
  expect(Number(kpiSup.funnel.enquiries)).toBeGreaterThanOrEqual(2);

  // 4. Test helper function is_my_case directly
  const [bCanSeeCase1] = await as(coordB, `select is_my_case(c) as ok from cases c where c.id = $1`, [case1Id]);
  const [bCanSeeCase2] = await as(coordB, `select is_my_case(c) as ok from cases c where c.id = $1`, [case2Id]);
  expect(bCanSeeCase1?.ok).toBe(true);
  expect(bCanSeeCase2?.ok).toBe(true);

  // Investigator C may see the row (investigators see every SecondMedic case, can_see_case), but it is not C's case
  const cRows = await as(coordC, `select is_my_case(c) as ok from cases c where c.id = $1`, [case1Id]);
  expect(cRows.every((r) => r.ok === false)).toBe(true);

  // 5. Activate both cases so they appear in activated_cases_dashboard
  await db.transaction(async (tx) => {
    await tx.query('select rpc_on()');
    await tx.query(
      `update cases set stage = 'deployment', journey_state = 'active_care', booked_slot = now() where id in ($1, $2)`,
      [case1Id, case2Id]
    );
  });
  await db.query(
    `insert into case_stage_history (case_id, from_stage, to_stage, changed_by, note) values
      ($1, 'enquiry', 'deployment', $3, 'Active care started'),
      ($2, 'enquiry', 'deployment', $3, 'Active care started')`,
    [case1Id, case2Id, userA]
  );

  // 6. Test activated_cases_dashboard
  const [{ res: dashA }] = await as(
    userA,
    `select activated_cases_dashboard($1::timestamptz, $2::timestamptz, 'This Week') as res`,
    [from, to]
  );
  const [{ res: dashB }] = await as(
    coordB,
    `select activated_cases_dashboard($1::timestamptz, $2::timestamptz, 'This Week') as res`,
    [from, to]
  );
  const [{ res: dashC }] = await as(
    coordC,
    `select activated_cases_dashboard($1::timestamptz, $2::timestamptz, 'This Week') as res`,
    [from, to]
  );
  const [{ res: dashSup }] = await as(
    sup,
    `select activated_cases_dashboard($1::timestamptz, $2::timestamptz, 'This Week') as res`,
    [from, to]
  );

  // User A (creator) sees 2
  expect(dashA.summary.total_activated).toBe(2);

  // investigator B (owner of case 1, investigator of case 2) sees 2
  expect(dashB.summary.total_activated).toBe(2);
  const bCaseIds = dashB.cases.map((c) => c.id);
  expect(bCaseIds).toContain(case1Id);
  expect(bCaseIds).toContain(case2Id);

  // investigator C sees 0
  expect(dashC.summary.total_activated).toBe(0);
  expect(dashC.cases.length).toBe(0);

  // Supervisor sees at least 2
  expect(dashSup.summary.total_activated).toBeGreaterThanOrEqual(2);

  // 7. Test Dashboard.jsx watch list scoping on v_cases
  const bWatchCases = await as(
    coordB,
    `select id, case_no, stage, created_by, owner_id, investigator_id from v_cases
     where stage not in ('closed', 'cancelled')
       and (created_by = $1 or owner_id = $1 or investigator_id = $1)`,
    [coordB]
  );
  expect(bWatchCases.length).toBe(2);
  const watchIds = bWatchCases.map((c) => c.id);
  expect(watchIds).toContain(case1Id);
  expect(watchIds).toContain(case2Id);

  const cWatchCases = await as(
    coordC,
    `select id, case_no, stage, created_by, owner_id, investigator_id from v_cases
     where stage not in ('closed', 'cancelled')
       and (created_by = $1 or owner_id = $1 or investigator_id = $1)`,
    [coordC]
  );
  expect(cWatchCases.length).toBe(0);
}, 120000);
