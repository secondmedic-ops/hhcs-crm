import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { generateQuotationPdfBytes } from '../../src/lib/pdf.js';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('CareDesk 6 Fixes: investigator access, PDF quotation, Ward steppers, deduplication, Other relation, Case numbering', async () => {
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;

  // Test users
  const coordA = '11111111-aaaa-4000-8000-000000000001'; // Sandesh Alhat (investigator)
  const coordB = '22222222-bbbb-4000-8000-000000000002'; // investigator B
  const docUser = '33333333-cccc-4000-8000-000000000003'; // Dr. Anil Mhatre (ward_doctor)
  const adminUser = '44444444-dddd-4000-8000-000000000004'; // Admin

  await db.query(
    `insert into profiles (id, workspace_id, role, full_name, email, phone, active) values
      ($1, $5, 'investigator', 'Sandesh Alhat', 'sandesh@secondmedic.com', '+919820000009', true),
      ($2, $5, 'investigator', 'Other investigator', 'other@secondmedic.com', '+919820000010', true),
      ($3, $5, 'ward_doctor', 'Dr. Anil Mhatre', 'anil.mhatre@hindujahospital.com', '+919820000013', true),
      ($4, $5, 'client_manager', 'Hospital Admin', 'admin@hindujahospital.com', '+919820000001', true)`,
    [coordA, coordB, docUser, adminUser, ws]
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

  // Fetch General Nursing service with approved price
  const services = (await db.query(`select id, code, name, category, price, unit from services where active`)).rows;
  const nurseSvc = services.find((s) => s.code === 'NURSING-GENERAL-12H') || services.find((s) => Number(s.price) > 0 && s.category === 'nursing') || services[0];

  // -------------------------------------------------------------------
  // ISSUE 1 & 2: investigator creates case, can view case via v_cases and generate PDF
  // -------------------------------------------------------------------
  const [createdRes] = await as(coordA, `select create_enquiry($1::jsonb) as res`, [JSON.stringify({
    patient: { full_name: 'Patient Alpha', mobile: '9820099901' },
    caller_name: 'Sunil Alpha',
    caller_mobile: '9820099901',
    caller_relation: 'son',
    source_channel: 'referral',
    referral_subtype: 'Doctor', // Valid referral subtype
    services_requested: nurseSvc.name,
    consent: true,
    items: [
      { service_id: nurseSvc.id, staff_count: 1, period_days: 7 }
    ]
  })]);
  const caseId = createdRes.res.case_id;
  const caseNo = createdRes.res.case_no;
  expect(caseId).toBeDefined();
  expect(caseNo).toMatch(/^HHC-\d{6}-\d{5}$/);

  // Sandesh (investigator A who created it) must be able to select it from v_cases
  const coordView = await as(coordA, `select id, case_no, patient_name, total, quote_status from v_cases where id = $1`, [caseId]);
  expect(coordView.length).toBe(1);
  expect(coordView[0].case_no).toBe(caseNo);
  expect(Number(coordView[0].total)).toBeGreaterThan(0);

  // Sandesh must be able to select the quotation and line items to generate the PDF
  const itemRows = await as(coordA, `select id, case_id, service_name, category, unit, unit_price, qty, staff_count, period_days, line_total from case_items where case_id = $1`, [caseId]);
  expect(itemRows.length).toBe(1);

  // Generate PDF bytes without error
  const pdfBytes = await generateQuotationPdfBytes({
    k: coordView[0],
    patient: null,
    items: itemRows,
    workspace: { name: 'Hinduja Home Care Services' }
  });
  expect(pdfBytes).toBeInstanceOf(Uint8Array);
  expect(pdfBytes.length).toBeGreaterThan(100);

  // -------------------------------------------------------------------
  // ISSUE 3: Manpower stepper on Ward request form (+/- staff)
  // -------------------------------------------------------------------
  // Dr. Anil Mhatre raises a requirement with General Nursing for 2 staff and 7 days
  const [docReq] = await as(docUser, `select doctor_raise_requirement($1::jsonb) as res`, [JSON.stringify({
    branch: 'Mahim',
    ward: 'Ward 4B',
    bed: '402',
    patient: { full_name: 'Patient Beta', mrn: 'MRN-998877', age: 65, gender: 'male' },
    decision_maker_name: 'Beta Son',
    decision_maker_mobile: '9820099902',
    decision_maker_relation: 'son',
    family_agreed: true,
    service_ids: [nurseSvc.id],
    service_days: { [nurseSvc.id]: 7 },
    staff_counts: { [nurseSvc.id]: 2 },
    items: [
      { service_id: nurseSvc.id, staff_count: 2, period_days: 7 }
    ]
  })]);
  const wardCaseId = docReq.res.case_id;

  // Check case items in database
  const wardItems = await as(adminUser, `select service_name, staff_count, period_days, qty, unit_price, line_total from case_items where case_id = $1`, [wardCaseId]);
  expect(wardItems.length).toBe(1);
  expect(wardItems[0].staff_count).toBe(2);
  // qty should be 2 staff * 7 days = 14
  expect(wardItems[0].qty).toBe(14);
  expect(Number(wardItems[0].line_total)).toBe(Number(wardItems[0].unit_price) * 14);

  // PDF generation for ward request reflects 2 staff
  const [wardCase] = await as(adminUser, `select * from v_cases where id = $1`, [wardCaseId]);
  const wardPdfBytes = await generateQuotationPdfBytes({
    k: wardCase,
    patient: null,
    items: wardItems,
    workspace: { name: 'Hinduja Home Care Services' }
  });
  expect(wardPdfBytes).toBeInstanceOf(Uint8Array);

  // -------------------------------------------------------------------
  // ISSUE 4: Duplicate service entries in Ward service picker
  // -------------------------------------------------------------------
  // Insert another service with the exact same name and category (like duplicate Nursing IV)
  await db.query(
    `insert into services (workspace_id, code, name, category, price, unit, active, version, tax_basis, approved_at)
     values ($1, 'NURS-TEST-DUP', $2, $3, 2000.00, 'shift', true, 1, 'excl_gst', now())`,
    [ws, nurseSvc.name, nurseSvc.category]
  );

  const [formOpts] = await as(docUser, `select doctor_form_options() as opts`);
  const servicesList = formOpts.opts.services;
  const nurseMatches = servicesList.filter((s) => s.name === nurseSvc.name && s.category === nurseSvc.category);
  // Deduplicated by (category, name)
  expect(nurseMatches.length).toBe(1);

  // -------------------------------------------------------------------
  // ISSUE 5: "Other" relation requires and stores custom text
  // -------------------------------------------------------------------
  // Reject when 'other' is picked without specify text
  await expect(as(coordA, `select create_enquiry($1::jsonb)`, [JSON.stringify({
    patient: { full_name: 'Patient Gamma', mobile: '9820099903' },
    caller_name: 'Caller Gamma',
    caller_mobile: '9820099903',
    caller_relation: 'other',
    consent: true,
  })])).rejects.toThrow('Please specify the relationship when Other is selected');

  // Accept when custom text is given: 'Neighbour'
  const [otherEnq] = await as(coordA, `select create_enquiry($1::jsonb) as res`, [JSON.stringify({
    patient: { full_name: 'Patient Gamma', mobile: '9820099903' },
    caller_name: 'Caller Gamma',
    caller_mobile: '9820099903',
    caller_relation: 'other',
    caller_relation_other: 'Neighbour',
    consent: true,
  })]);
  const otherCaseId = otherEnq.res.case_id;

  // Verify in cases table
  const [rawCase] = await as(adminUser, `select caller_relation, caller_relation_other from cases where id = $1`, [otherCaseId]);
  expect(rawCase.caller_relation).toBe('other');
  expect(rawCase.caller_relation_other).toBe('Neighbour');

  // Verify in v_cases view (displays 'Neighbour' directly)
  const [vCase] = await as(adminUser, `select caller_relation, caller_relation_other from v_cases where id = $1`, [otherCaseId]);
  expect(vCase.caller_relation).toBe('Neighbour');
  expect(vCase.caller_relation_other).toBe('Neighbour');

  // -------------------------------------------------------------------
  // ISSUE 6: Case number sequence monotonic without reset in IST
  // -------------------------------------------------------------------
  const caseNumbers = [];
  for (let i = 0; i < 5; i++) {
    const [enq] = await as(coordA, `select create_enquiry($1::jsonb) as res`, [JSON.stringify({
      patient: { full_name: `Sequential Patient ${i}`, mobile: `982009991${i}` },
      caller_name: `Caller ${i}`,
      caller_mobile: `982009991${i}`,
      caller_relation: 'self',
      consent: true,
    })]);
    caseNumbers.push(enq.res.case_no);
  }

  // Parse sequence numbers
  const seqs = caseNumbers.map((cn) => parseInt(cn.split('-')[2], 10));
  for (let i = 1; i < seqs.length; i++) {
    expect(seqs[i]).toBe(seqs[i - 1] + 1);
  }

  // Now simulate case_counters being purged / emptied (the bug from 03-11-2026)
  await db.query(`delete from case_counters`);

  // Creating another case must NOT reset back to 00001; it must continue from max_existing + 1
  const [postPurgeEnq] = await as(coordA, `select create_enquiry($1::jsonb) as res`, [JSON.stringify({
    patient: { full_name: 'Post Purge Patient', mobile: '9820099999' },
    caller_name: 'Caller Post',
    caller_mobile: '9820099999',
    caller_relation: 'self',
    consent: true,
  })]);
  const postPurgeSeq = parseInt(postPurgeEnq.res.case_no.split('-')[2], 10);
  expect(postPurgeSeq).toBe(seqs[seqs.length - 1] + 1);
}, 60000);
