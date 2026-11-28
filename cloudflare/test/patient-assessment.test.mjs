import { test, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('patient assessment, diagnosis, patient details, and coordinator review clinical notes', { timeout: 60000 }, async () => {
  const db = new PGlite();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
  const users = {
    agent: '11111111-1111-1111-1111-111111111111',
    coord: '22222222-2222-2222-2222-222222222222',
    prov: '33333333-3333-3333-3333-333333333333',
  };

  const smProv = (await db.query(`select id from providers where workspace_id=$1 and code='SM'`, [ws])).rows[0].id;

  await db.query(`insert into profiles(id, workspace_id, full_name, role, active) values
    ($1::uuid, $3::uuid, $2::text, 'agent'::app_role, true),
    ($4::uuid, $3::uuid, $5::text, 'coordinator'::app_role, true)`,
    [users.agent, 'Agent One', ws, users.coord, 'Coord One']);

  await db.query(`insert into profiles(id, workspace_id, full_name, role, active, provider_id) values
    ($1::uuid, $2::uuid, $3::text, 'provider'::app_role, true, $4::uuid)`,
    [users.prov, ws, 'Prov One', smProv]);

  async function as(user, sql, params = []) {
    await db.exec('reset role');
    await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [users[user]]);
    await db.exec('set role caredesk_app');
    try {
      return await db.transaction(async (tx) => (await tx.query(sql, params)).rows);
    } finally { await db.exec('reset role'); }
  }

  // Create an enquiry as agent
  const [{ create_enquiry: enq }] = await as('agent', `select create_enquiry($1::jsonb)`, [JSON.stringify({
    patient: { full_name: 'Test Patient', age: 60, gender: 'M', mobile: '9820098200', address: 'Test Addr', pincode: '400058' },
    caller_name: 'Test Caller', caller_relation: 'self', caller_mobile: '9820098200', services_requested: 'Nursing',
    consent: true, service_ids: [],
  })]);

  const cid = enq.case_id;
  const res = await db.query(`select patient_id from cases where id = $1::uuid`, [cid]);
  const pid = res.rows[0].patient_id;

  // Claim case as coordinator
  await as('coord', `select claim_case_coordinator($1::uuid)`, [cid]);
  // Log a call so coordinator review has a call logged
  await db.query(`insert into calls(workspace_id, case_id, patient_id, direction, status, customer_number) values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::text)`, [ws, cid, pid, 'inbound', 'completed', '9820098200']);

  // Agent cannot save assessment
  await expect(as('agent', `select save_patient_assessment($1::uuid, $2::jsonb)`, [cid, JSON.stringify({ diagnosis: { primary: 'Hypertension' } })])).rejects.toThrow();

  // Provider cannot read patient assessments (RLS filters out rows -> returns [])
  const provRes = await as('prov', `select * from patient_assessments where case_id = $1::uuid`, [cid]);
  expect(provRes).toEqual([]);

  // Coordinator can save assessment and update patient details
  await as('coord', `select save_patient_assessment($1::uuid, $2::jsonb)`, [cid, JSON.stringify({
    patient: { full_name: 'Test Patient Updated', age: 61, gender: 'M', mobile: '9820098200', address: 'New Addr', pincode: '400058', city: 'Mumbai' },
    diagnosis: { primary: 'Type 2 Diabetes', secondary: ['Neuropathy'], comorbidities: ['HTN'], notes: 'Initial clinical assessment' }
  })]);

  let ass = await as('coord', `select * from patient_assessments where case_id = $1::uuid`, [cid]);
  expect(ass.length).toBe(1);
  expect(ass[0].diagnosis.primary).toBe('Type 2 Diabetes');

  // Second save creates a second row (append-only)
  await as('coord', `select save_patient_assessment($1::uuid, $2::jsonb)`, [cid, JSON.stringify({
    diagnosis: { primary: 'Type 2 Diabetes Uncontrolled', secondary: ['Neuropathy', 'Retinopathy'], comorbidities: ['HTN'], notes: 'Follow-up assessment' }
  })]);

  ass = await as('coord', `select * from patient_assessments where case_id = $1::uuid order by created_at desc`, [cid]);
  expect(ass.length).toBe(2);

  // Audit log contains no patient names, phones or diagnosis text (DPDP)
  const audit = await db.query(`select changes from audit_log where record_id = $1::uuid and action = 'save_patient_assessment'`, [cid]);
  expect(audit.rows.length).toBeGreaterThan(0);
  for (const r of audit.rows) {
    const jsonStr = JSON.stringify(r.changes);
    expect(jsonStr).not.toContain('Type 2 Diabetes');
    expect(jsonStr).not.toContain('Test Patient');
    expect(jsonStr).not.toContain('9820098200');
  }

  // Complete review stores clinical notes on cases
  await as('coord', `select coordinator_complete_review($1::uuid, $2::jsonb)`, [cid, JSON.stringify({ note: 'Patient stable, proceed to pricing.' })]);

  const cRecRes = await db.query(`select clinical_notes, review_note, requirements_reviewed_at from cases where id = $1::uuid`, [cid]);
  const cRec = cRecRes.rows[0];
  expect(cRec.clinical_notes).toBe('Patient stable, proceed to pricing.');
  expect(cRec.review_note).toBe('Patient stable, proceed to pricing.');
  expect(cRec.requirements_reviewed_at).not.toBeNull();
});
