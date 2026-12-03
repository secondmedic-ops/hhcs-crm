import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('create_enquiry regression: visit_time, coordinator assignment, consent, duplicates, equipment surcharge', async () => {
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
  const uid = '99999999-9999-4999-8999-999999999999';
  await db.query(`insert into profiles(id, workspace_id, role, full_name, email, active) values ($1, $2, 'agent', 'Agent Reg', 'reg@example.com', true)`, [uid, ws]);

  await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [uid]);
  await db.exec('set role caredesk_app');

  const svc = (await db.query(`select id from services where workspace_id = $1 and category not in ('equipment','beds') and active and price > 0 limit 1`, [ws])).rows[0].id;

  // 1. Home case with visit_time
  const resHome = (await db.query('select create_enquiry($1::jsonb) as res', [JSON.stringify({
    patient: { full_name: 'Reg Home', mobile: '9811111111' },
    caller_name: 'Self', caller_relation: 'self', caller_mobile: '9811111111',
    service_location: 'home', consent: true,
    items: [{ service_id: svc, visit_time: '09:00', period_days: 5, staff_count: 1 }]
  })])).rows[0].res;

  expect(resHome.case_id).toBeTruthy();
  const caseId = resHome.case_id;

  const [caseRow] = (await db.query('select service_location, created_by, intake_agent_id, total from cases where id = $1', [caseId])).rows;
  expect(caseRow.service_location).toBe('home');
  expect(caseRow.created_by).toBe(uid);
  expect(caseRow.intake_agent_id).toBe(uid);
  expect(Number(caseRow.total)).toBeGreaterThan(0);

  const [itemRow] = (await db.query('select visit_time from case_items where case_id = $1', [caseId])).rows;
  expect(itemRow.visit_time).toBe('09:00:00');

  // 2. Duplicate detection within 5s
  const resDup = (await db.query('select create_enquiry($1::jsonb) as res', [JSON.stringify({
    patient: { full_name: 'Reg Home', mobile: '9811111111' },
    caller_name: 'Self', caller_relation: 'self', caller_mobile: '9811111111',
    service_location: 'home', consent: true,
    items: [{ service_id: svc, visit_time: '09:00', period_days: 5, staff_count: 1 }]
  })])).rows[0].res;
  expect(resDup.duplicate).toBe(true);

  // 3. Hospital case with branch
  const resHosp = (await db.query('select create_enquiry($1::jsonb) as res', [JSON.stringify({
    patient: { full_name: 'Reg Hosp', mobile: '9822222222' },
    caller_name: 'Doctor', caller_relation: 'other', caller_relation_other: 'Physician', caller_mobile: '9822222222',
    service_location: 'hospital', branch: 'Mahim', hospital_ward: 'ICU', consent: true,
    service_ids: [svc]
  })])).rows[0].res;
  expect(resHosp.case_id).toBeTruthy();

  // 4. Equipment surcharge test (period < 30 days has surcharge)
  const eqSvc = (await db.query(`select id from services where workspace_id = $1 and category = 'equipment' and active limit 1`, [ws])).rows[0]?.id;
  if (eqSvc) {
    const resEq = (await db.query('select create_enquiry($1::jsonb) as res', [JSON.stringify({
      patient: { full_name: 'Reg Eq', mobile: '9833333333' },
      caller_name: 'Self', caller_relation: 'self', caller_mobile: '9833333333',
      service_location: 'home', consent: true, expected_discharge_on: '2026-12-31',
      items: [{ service_id: eqSvc, period_days: 10, staff_count: 1 }]
    })])).rows[0].res;
    const [eqItem] = (await db.query('select surcharge, line_total from case_items where case_id = $1', [resEq.case_id])).rows;
    expect(Number(eqItem.surcharge)).toBeGreaterThan(0);
  }

  // 5. Reject without consent
  await expect(db.query('select create_enquiry($1::jsonb)', [JSON.stringify({
    patient: { full_name: 'No Consent', mobile: '9844444444' },
    caller_name: 'Self', caller_relation: 'self', caller_mobile: '9844444444',
    service_location: 'home', consent: false, service_ids: [svc]
  })])).rejects.toThrow(/consent/i);

  // 6. Reject hospital case with no branch
  await expect(db.query('select create_enquiry($1::jsonb)', [JSON.stringify({
    patient: { full_name: 'No Branch', mobile: '9855555555' },
    caller_name: 'Self', caller_relation: 'self', caller_mobile: '9855555555',
    service_location: 'hospital', consent: true, service_ids: [svc]
  })])).rejects.toThrow(/branch/i);
});
