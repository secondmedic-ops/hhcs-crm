// A case served by provider jobs (a partner's nurse, bed, equipment) can leave Deployment and Completion
// (migration 20261212090000_vendor_jobs_clear_stage_gates; HHC-261209-00003 sat at D3_done with "Geo-tagged check-in at
// address" unmet for good). The gates count the jobs instead of a SecondMedic field check-in, a field assignment made
// for a case with no visit / sample line no longer holds it, and a job already ended needs no arrival confirmation.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('provider jobs clear the Deployment and Completion gates', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const agent = 'a5a5a5a5-a5a5-4a5a-8a5a-a5a5a5a5a5a5';
    const field = 'f5f5f5f5-f5f5-4f5f-8f5f-f5f5f5f5f5f5';
    await db.query(`insert into profiles(id, workspace_id, full_name, role, active) values ($1, $2, 'Agent Gates', 'agent', true)`, [agent, ws]);
    await db.query(`insert into profiles(id, workspace_id, full_name, role, active) values ($1, $2, 'Field Gates', 'field_staff', true)`, [field, ws]);

    const svc = async (cat) => (await db.query(
      `select id from services where workspace_id = $1 and active and price > 0 and category = $2 order by code limit 1`, [ws, cat])).rows[0].id;
    const nursing = await svc('nursing');
    const equipment = await svc('equipment');

    const asAgent = async (sql, params) => {
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [agent]);
      await db.exec('set role caredesk_app');
      try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
    };
    const [{ create_enquiry: enq }] = await asAgent(`select create_enquiry($1::jsonb)`, [JSON.stringify({
      patient: { full_name: 'Gates Patient', mobile: '9855500077' }, caller_name: 'Self', caller_relation: 'self', consent: true,
      service_ids: [nursing, equipment], service_location: 'home',
    })]);
    const cid = enq.case_id;
    const lines = (await db.query(`select id, category from case_items where case_id = $1 and not excluded`, [cid])).rows;
    const nurseLine = lines.find((l) => l.category === 'nursing').id;
    const kitLine = lines.find((l) => l.category === 'equipment').id;

    const bmm = (await db.query(`select id from providers where workspace_id = $1 and code = 'BMM'`, [ws])).rows[0].id;
    await db.query(`insert into case_referrals(workspace_id, case_id, provider_id, categories, status, auto, created_by)
      values ($1, $2, $3, '{"nursing","equipment"}', 'accepted', true, $4) on conflict (case_id, provider_id) do update set status = 'accepted'`,
      [ws, cid, bmm, agent]);
    const ref = (await db.query(`select id from case_referrals where case_id = $1 and provider_id = $2`, [cid, bmm])).rows[0].id;
    const job = async (line, type, name) => (await db.query(
      `insert into partner_deployments(workspace_id, case_id, referral_id, case_item_id, resource_type, staff_name,
         assigned_confirmed_at, reached_patient_at) values ($1, $2, $3, $4, $5, $6, now(), now()) returning id`,
      [ws, cid, ref, line, type, name])).rows[0].id;
    const nurse = await job(nurseLine, 'staff', 'Nurse Asha');
    const kit = await job(kitLine, 'equipment', 'Delivery Ravi');

    await db.exec('begin');
    await db.query(`select rpc_on()`);
    await db.query(`update cases set stage = 'deployment', owner_id = $2 where id = $1`, [cid, agent]);
    await db.exec('commit');
    // a field assignment that was never used (the case has no visit / sample line): it must not hold the case
    await db.query(`insert into assignments(workspace_id, case_id, staff_id, task, status) values ($1, $2, $3, 'visit', 'assigned')`,
      [ws, cid, field]);

    const gates = async () => (await db.query(`select case_gates($1) g`, [cid])).rows[0].g;
    const labels = (g) => g.checks.map((x) => `${x.label}:${x.ok}`);
    const step = async () => (await db.query(`select step from case_step_of($1)`, [cid])).rows[0].step;

    // Deployment: both jobs at the patient, none confirmed with the family yet
    let g = await gates();
    expect(labels(g)).toEqual(['Every provider job at the patient, arrival confirmed with family:false']);
    expect(await step()).toBe('D3');

    // the equipment job ends before anyone confirms it: it needs no confirmation (step and gate)
    await db.query(`update partner_deployments set status = 'returned', completed_at = now() where id = $1`, [kit]);
    expect(await step()).toBe('D3'); // the nurse still needs it
    await db.query(`update partner_deployments set reached_confirmed_at = now() where id = $1`, [nurse]);
    expect(await step()).toBe('D3_done');
    g = await gates();
    expect(g.ready).toBe(true);

    // the agent moves the case on (was "Stage gate not met: Geo-tagged check-in at address")
    await asAgent(`select advance_case($1, 'to completion')`, [cid]);
    expect((await db.query(`select stage from cases where id = $1`, [cid])).rows[0].stage).toBe('completion');

    // Completion: waits for the running nurse job, not for field visits
    g = await gates();
    expect(labels(g)).toEqual(['Every provider job completed or returned:false', 'Samples barcoded / ECG / X-ray captured:true']);
    await db.query(`update partner_deployments set status = 'completed', completed_at = now() where id = $1`, [nurse]);
    expect((await gates()).ready).toBe(true);

    // a case with SecondMedic's own visit keeps the field-visit check beside the jobs
    const visit = (await db.query(`select id from services where workspace_id = $1 and active and category = 'visit' limit 1`, [ws])).rows[0];
    if (visit) {
      // services are locked after Pricing: add the line with the guards off
      await db.exec(`set session_replication_role = replica`);
      await db.query(`insert into case_items(case_id, service_id, service_name, category, unit_price, qty)
        select $1, s.id, s.name, s.category, s.price, 1 from services s where s.id = $2`, [cid, visit.id]);
      await db.exec(`set session_replication_role = origin`);
      g = await gates();
      expect(labels(g)).toContain('All visits completed with patient sign-off:false');
      expect(g.ready).toBe(false);
    }
  } finally {
    await db.close();
  }
});
