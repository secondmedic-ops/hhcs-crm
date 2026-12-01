import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { generateQuotationPdfBytes } from '../../src/lib/pdf.js';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('creator access, scoped dashboard, other relation, equipment surcharge and 18% GST', async () => {
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;

  // Test users
  const coordA = '11111111-aaaa-4000-8000-000000000001'; // Sandesh (investigator A)
  const coordB = '22222222-bbbb-4000-8000-000000000002'; // investigator B
  const sup = '33333333-cccc-4000-8000-000000000003';    // Supervisor
  const clientMgr = '44444444-dddd-4000-8000-000000000004'; // Client Manager

  await db.query(
    `insert into profiles (id, workspace_id, role, full_name, email, active) values
      ($1, $5, 'investigator', 'Sandesh investigator', 'sandesh@example.com', true),
      ($2, $5, 'investigator', 'Other investigator', 'othercoord@example.com', true),
      ($3, $5, 'supervisor', 'Supervisor Jane', 'sup@example.com', true),
      ($4, $5, 'client_manager', 'Hinduja Admin', 'admin@hinduja.com', true)`,
    [coordA, coordB, sup, clientMgr, ws]
  );
  await db.query(
    `update workspaces set settings = coalesce(settings, '{}'::jsonb) || jsonb_build_object('default_investigator_id', $1::text) where id = $2`,
    [coordA, ws]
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

  async function expectError(userId, sql, params, match) {
    try {
      await as(userId, sql, params);
      throw new Error('Expected query to fail with: ' + match);
    } catch (e) {
      expect(e.message).toContain(match);
    }
  }

  // Get services from rate card
  const services = (await db.query(`select id, code, name, category, price, unit from services where active`)).rows;
  const nurseSvc = services.find((s) => s.category === 'nursing') || services[0];

  // Insert a test medical equipment with ₹10,000 base rate per 30 days (month) to test confirmed examples
  const eqSvcId = '99999999-eeee-4000-8000-000000000099';
  await db.query(
    `insert into services (id, workspace_id, code, name, category, price, unit, active, version, tax_basis, approved_at)
     values ($1, $2, 'EQ-TEST-10K', 'Test Medical Equipment 10K', 'equipment', 10000.00, 'month', true, 1, 'excl_gst', now())`,
    [eqSvcId, ws]
  );

  // ------------------------------------------------------------------------------------
  // VERIFICATION 4 & 7 & 8: Relationship field validation, persistence, and 'Other' handling
  // ------------------------------------------------------------------------------------
  // Blank / whitespace / empty relation is validated in Agent Console
  // If 'other' is sent as caller_relation without custom text, server rejects
  await expectError(
    coordA,
    `select create_enquiry($1::jsonb)`,
    [JSON.stringify({
      patient: { full_name: 'Patient Rel Test', mobile: '9820011101', address: 'Bandra', pincode: '400050' },
      caller_name: 'Caller Rel Test',
      caller_relation: 'other',
      source_channel: 'phone',
      consent: true,
      service_ids: [nurseSvc.id],
    })],
    'Please specify the relationship when Other is selected'
  );

  // Custom relationship (e.g. 'Neighbor') is accepted and persisted
  const [{ create_enquiry: relEnq }] = await as(
    coordA,
    `select create_enquiry($1::jsonb)`,
    [JSON.stringify({
      patient: { full_name: 'Patient Rel Test', mobile: '9820011101', address: 'Bandra', pincode: '400050' },
      caller_name: 'Caller Rel Test',
      caller_relation: 'Neighbor',
      source_channel: 'phone',
      consent: true,
      service_ids: [nurseSvc.id],
    })]
  );
  expect(relEnq.case_id).toBeDefined();
  const [relCase] = await as(coordA, `select caller_relation from cases where id = $1`, [relEnq.case_id]);
  expect(relCase.caller_relation).toBe('Neighbor');

  // ------------------------------------------------------------------------------------
  // VERIFICATION 1: investigator A creates an enquiry; stored creator is A and A can open it
  // Even when an equipment item triggers external BMM referral routing!
  // ------------------------------------------------------------------------------------
  const [{ create_enquiry: enqA }] = await as(
    coordA,
    `select create_enquiry($1::jsonb)`,
    [JSON.stringify({
      patient: { full_name: 'Patient Alpha', mobile: '9820011102', address: 'Khar West', pincode: '400052' },
      caller_name: 'Family Member',
      caller_relation: 'son',
      created_by: coordB,
      source_channel: 'phone',
      consent: true,
      service_ids: [eqSvcId],
    })]
  );
  const caseAId = enqA.case_id;
  // route_case skips enquiry stage, so add a manual referral to establish provider ownership
  const bmmProvId = (await db.query(`select id from providers where workspace_id = $1 and code = 'BMM'`, [ws])).rows[0].id;
  await db.query(`insert into case_referrals(workspace_id, case_id, provider_id, categories, status, auto, created_by) values ($1, $2, $3, '{"equipment"}', 'new', true, $4) on conflict (case_id, provider_id) do nothing`, [ws, caseAId, bmmProvId, coordA]);

  // Stored creator is investigator A
  const [caseARow] = await db.query(`select created_by, stage from cases where id = $1`, [caseAId]).then(r => r.rows);
  expect(caseARow.created_by).toBe(coordA);

  // investigator A can immediately query and open the case details via v_cases
  const coordAView = await as(coordA, `select id, case_no, caller_relation, subtotal, total from v_cases where id = $1`, [caseAId]);
  expect(coordAView.length).toBe(1);
  expect(coordAView[0].id).toBe(caseAId);

  // ------------------------------------------------------------------------------------
  // VERIFICATION 2: investigator B isolation & direct access rejection
  // ------------------------------------------------------------------------------------
  // investigator B cannot see investigator A's case via v_cases
  const coordBView = await as(coordB, `select id from v_cases where id = $1`, [caseAId]);
  expect(coordBView.length).toBe(0);

  // can_see_case returns false for investigator B
  const [canSeeB] = await as(coordB, `select can_see_case($1) as ok`, [caseAId]);
  expect(canSeeB.ok).toBe(false);

  // ------------------------------------------------------------------------------------
  // VERIFICATION 5 & 9: Confirmed Equipment Rental Examples (15 days vs 30 days) and GST
  // ------------------------------------------------------------------------------------
  // Example 1: 15 days, ₹10,000 per 30 days
  // Rental amount = ₹5,000
  // Surcharge (15%) = ₹750
  // Amount before GST = ₹5,750
  // 18% GST = ₹1,035
  // Final Total = ₹6,785
  await as(
    coordA,
    `update case_items set period_days = 15 where case_id = $1 and service_id = $2`,
    [caseAId, eqSvcId]
  );
  await as(coordA, `select recalc_case($1)`, [caseAId]);

  const [item15] = await as(
    coordA,
    `select qty, unit_price, surcharge, line_total from case_items where case_id = $1`,
    [caseAId]
  );
  expect(Number(item15.unit_price)).toBe(10000.00);
  expect(Number(item15.surcharge)).toBe(750.00);
  expect(Number(item15.line_total)).toBe(5750.00);

  const [case15] = await as(
    coordA,
    `select subtotal, discount_amount, tax_amount, total from cases where id = $1`,
    [caseAId]
  );
  expect(Number(case15.subtotal)).toBe(5750.00);
  expect(Number(case15.discount_amount)).toBe(0.00);
  expect(Number(case15.tax_amount)).toBe(1035.00);
  expect(Number(case15.total)).toBe(6785.00);

  // Example 2: 30 days, ₹10,000 per 30 days
  // Rental amount = ₹10,000
  // Surcharge (below 30 days) = ₹0
  // Amount before GST = ₹10,000
  // 18% GST = ₹1,800
  // Final Total = ₹11,800
  const [{ create_enquiry: enq30 }] = await as(
    coordA,
    `select create_enquiry($1::jsonb)`,
    [JSON.stringify({
      patient: { full_name: 'Patient 30-Day', mobile: '9820011103', address: 'Juhu', pincode: '400049' },
      caller_name: 'Patient 30-Day',
      caller_relation: 'self',
      source_channel: 'phone',
      consent: true,
      service_ids: [eqSvcId],
    })]
  );
  const case30Id = enq30.case_id;
  await as(
    coordA,
    `update case_items set period_days = 30 where case_id = $1 and service_id = $2`,
    [case30Id, eqSvcId]
  );
  await as(coordA, `select recalc_case($1)`, [case30Id]);

  const [item30] = await as(
    coordA,
    `select unit_price, surcharge, line_total from case_items where case_id = $1`,
    [case30Id]
  );
  expect(Number(item30.unit_price)).toBe(10000.00);
  expect(Number(item30.surcharge)).toBe(0.00);
  expect(Number(item30.line_total)).toBe(10000.00);

  const [case30] = await as(
    coordA,
    `select subtotal, discount_amount, tax_amount, total from cases where id = $1`,
    [case30Id]
  );
  expect(Number(case30.subtotal)).toBe(10000.00);
  expect(Number(case30.discount_amount)).toBe(0.00);
  expect(Number(case30.tax_amount)).toBe(1800.00);
  expect(Number(case30.total)).toBe(11800.00);

  // ------------------------------------------------------------------------------------
  // VERIFICATION 10: Non-equipment items receive NO surcharge
  // ------------------------------------------------------------------------------------
  const [{ create_enquiry: enqNurse }] = await as(
    coordA,
    `select create_enquiry($1::jsonb)`,
    [JSON.stringify({
      patient: { full_name: 'Patient Nursing', mobile: '9820011104', address: 'Dadar', pincode: '400028' },
      caller_name: 'Daughter',
      caller_relation: 'child',
      source_channel: 'phone',
      consent: true,
      service_ids: [nurseSvc.id],
    })]
  );
  const caseNurseId = enqNurse.case_id;
  await as(
    coordA,
    `update case_items set period_days = 15 where case_id = $1 and service_id = $2`,
    [caseNurseId, nurseSvc.id]
  );
  await as(coordA, `select recalc_case($1)`, [caseNurseId]);

  const [nurseItem] = await as(
    coordA,
    `select category, surcharge, line_total, unit_price, qty from case_items where case_id = $1`,
    [caseNurseId]
  );
  expect(nurseItem.category).toBe('nursing');
  expect(Number(nurseItem.surcharge)).toBe(0.00); // 0 surcharge for non-equipment

  // Beds are rented like equipment: ₹3,000 / month for 10 days = 1,000 + 15% = 1,150, then 18% GST
  const bedSvcId = '99999999-eeee-4000-8000-000000000098';
  await db.query(
    `insert into services (id, workspace_id, code, name, category, price, unit, active, version, tax_basis, approved_at)
     values ($1, $2, 'BED-TEST-3K', 'Test Bed 3K', 'beds', 3000.00, 'month', true, 1, 'excl_gst', now())`,
    [bedSvcId, ws]
  );
  const [{ create_enquiry: enqBed }] = await as(
    coordA,
    `select create_enquiry($1::jsonb)`,
    [JSON.stringify({
      patient: { full_name: 'Patient Bed', mobile: '9820011105', address: 'Dadar', pincode: '400028' },
      caller_name: 'Son',
      caller_relation: 'child',
      source_channel: 'phone',
      consent: true,
      service_ids: [bedSvcId],
    })]
  );
  await as(coordA, `update case_items set period_days = 10 where case_id = $1`, [enqBed.case_id]);
  const [bedItem] = await as(coordA, `select surcharge, line_total from case_items where case_id = $1`, [enqBed.case_id]);
  expect(Number(bedItem.surcharge)).toBe(150.00);
  expect(Number(bedItem.line_total)).toBe(1150.00);
  const [bedCase] = await as(coordA, `select tax_amount, total from cases where id = $1`, [enqBed.case_id]);
  expect(Number(bedCase.tax_amount)).toBe(207.00);
  expect(Number(bedCase.total)).toBe(1357.00);

  // ------------------------------------------------------------------------------------
  // VERIFICATION 5 & 11: Quotation generation and PDF output for authorized creator
  // ------------------------------------------------------------------------------------
  const [cFinal] = (await as(coordA, `select * from v_cases where id = $1`, [caseAId]));
  const [pFinal] = (await as(coordA, `select * from v_patients where id = $1`, [cFinal.patient_id]));
  const itemsFinal = await as(coordA, `select * from case_items where case_id = $1`, [caseAId]);
  const [wsRow] = (await db.query(`select brand_name from workspaces where id = $1`, [ws])).rows;

  const pdfBytes = generateQuotationPdfBytes({
    k: cFinal,
    patient: pFinal,
    items: itemsFinal,
    workspace: wsRow,
  });

  expect(pdfBytes instanceof Uint8Array).toBe(true);
  expect(pdfBytes.length).toBeGreaterThan(1000);
  const pdfStr = new TextDecoder().decode(pdfBytes.slice(0, 50));
  expect(pdfStr.startsWith('%PDF-1.4')).toBe(true);

  // ------------------------------------------------------------------------------------
  // VERIFICATION 2 & 3: Scoped Live Dashboard & Activated Cases for investigator vs Supervisor
  // ------------------------------------------------------------------------------------
  // Move Case A into active care so it qualifies for activated cases
  await db.transaction(async (tx) => {
    await tx.query('select rpc_on()');
    await tx.query(`update cases set stage = 'deployment', journey_state = 'active_care', booked_slot = now() where id = $1`, [caseAId]);
  });
  await db.query(
    `insert into case_stage_history (case_id, from_stage, to_stage, changed_by, note)
     values ($1, 'enquiry', 'deployment', $2, 'Service started')`,
    [caseAId, coordA]
  );

  const from = new Date(Date.now() - 7 * 86400e3).toISOString();
  const to = new Date(Date.now() + 7 * 86400e3).toISOString();

  // investigator A sees Case A (which A created) in activated dashboard
  const [{ res: coordADash }] = await as(
    coordA,
    `select activated_cases_dashboard($1::timestamptz, $2::timestamptz, 'This Week') as res`,
    [from, to]
  );
  expect(coordADash.summary.total_activated).toBe(1);
  expect(coordADash.cases[0].id).toBe(caseAId);

  // investigator B (who did not create Case A) sees 0 in activated dashboard
  const [{ res: coordBDash }] = await as(
    coordB,
    `select activated_cases_dashboard($1::timestamptz, $2::timestamptz, 'This Week') as res`,
    [from, to]
  );
  expect(coordBDash.summary.total_activated).toBe(0);
  expect(coordBDash.cases.length).toBe(0);

  // Supervisor sees all activated cases (management role preserved)
  const [{ res: supDash }] = await as(
    sup,
    `select activated_cases_dashboard($1::timestamptz, $2::timestamptz, 'This Week') as res`,
    [from, to]
  );
  expect(supDash.summary.total_activated).toBeGreaterThanOrEqual(1);

  // Live dashboard scoping: dashboard_kpis()
  const [{ dashboard_kpis: kpiA }] = await as(coordA, `select dashboard_kpis($1::timestamptz, $2::timestamptz)`, [from, to]);
  const [{ dashboard_kpis: kpiB }] = await as(coordB, `select dashboard_kpis($1::timestamptz, $2::timestamptz)`, [from, to]);
  const [{ dashboard_kpis: kpiSup }] = await as(sup, `select dashboard_kpis($1::timestamptz, $2::timestamptz)`, [from, to]);

  // investigator A's KPIs reflect A's created cases
  expect(Number(kpiA.funnel.enquiries)).toBeGreaterThan(0);
  // investigator B's KPIs reflect B's created cases (0 since B created none)
  expect(Number(kpiB.funnel.enquiries)).toBe(0);
  // Supervisor's KPIs reflect all cases
  expect(Number(kpiSup.funnel.enquiries)).toBeGreaterThanOrEqual(Number(kpiA.funnel.enquiries));
}, 120000);