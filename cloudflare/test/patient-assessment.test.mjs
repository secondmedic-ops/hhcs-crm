import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('patient assessment, exam ranges, observations append-only, and security', { timeout: 60000 }, async () => {
  const db = await createTestDb();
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
    ($4::uuid, $3::uuid, $5::text, 'investigator'::app_role, true)`,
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

  // Claim case as investigator
  await as('coord', `select claim_case_investigator($1::uuid)`, [cid]);
  await db.query(`insert into calls(workspace_id, case_id, patient_id, direction, status, customer_number) values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::text)`, [ws, cid, pid, 'inbound', 'completed', '9820098200']);

  // 1. Exam range errors
  await expect(as('coord', `select save_patient_assessment($1::uuid, $2::jsonb)`, [cid, JSON.stringify({
    exam: { spo2: 150 } // invalid SpO2 > 100
  })])).rejects.toThrow();

  await expect(as('coord', `select save_patient_assessment($1::uuid, $2::jsonb)`, [cid, JSON.stringify({
    exam: { pulse: 10 } // invalid pulse < 20
  })])).rejects.toThrow();

  await expect(as('coord', `select save_patient_assessment($1::uuid, $2::jsonb)`, [cid, JSON.stringify({
    exam: { temp_f: 85 } // invalid temp < 90
  })])).rejects.toThrow();

  // 2. Valid exam, relation, and observation save
  await as('coord', `select save_patient_assessment($1::uuid, $2::jsonb)`, [cid, JSON.stringify({
    exam: { spo2: 98, pulse: 75, bp_sys: 120, bp_dia: 80, temp_f: 98.6, resp_rate: 18, consciousness: 'alert', mobility: 'independent', pressure_sores: 'none', lines: ['iv_line'] },
    relation: { caller_relation: 'Son', decision_maker_relation: 'Spouse' },
    observation: { note: 'Patient is stable and comfortable.' }
  })]);

  // Verify observations append-only & stored
  const obs = await as('coord', `select * from patient_observations where case_id = $1::uuid`, [cid]);
  expect(obs.length).toBe(1);
  expect(obs[0].note).toBe('Patient is stable and comfortable.');

  // Second observation note appends
  await as('coord', `select save_patient_assessment($1::uuid, $2::jsonb)`, [cid, JSON.stringify({
    observation: { note: 'Follow up vitals checked.' }
  })]);
  const obs2 = await as('coord', `select * from patient_observations where case_id = $1::uuid order by created_at desc`, [cid]);
  expect(obs2.length).toBe(2);

  // 3. Agent cannot write patient_assessments or patient_observations
  await expect(as('agent', `select save_patient_assessment($1::uuid, $2::jsonb)`, [cid, JSON.stringify({ diagnosis: { primary: 'Test' } })])).rejects.toThrow();

  // 4. Provider cannot read either table (RLS returns empty)
  const provAss = await as('prov', `select * from patient_assessments where case_id = $1::uuid`, [cid]);
  expect(provAss).toEqual([]);
  const provObs = await as('prov', `select * from patient_observations where case_id = $1::uuid`, [cid]);
  expect(provObs).toEqual([]);

  // 5. Audit rows hold no exam values or PHI
  const audit = await db.query(`select changes from audit_log where record_id = $1::uuid and action = 'save_patient_assessment'`, [cid]);
  expect(audit.rows.length).toBeGreaterThan(0);
  for (const r of audit.rows) {
    const jsonStr = JSON.stringify(r.changes);
    expect(jsonStr).not.toContain('spo2');
    expect(jsonStr).not.toContain('Patient is stable');
  }
});
