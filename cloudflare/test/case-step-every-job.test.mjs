// A Manpower + Equipment case moves on only when EVERY job is done, not just the first one
// (migration 20261210090000_case_step_every_job): B2 until the nurse AND the equipment have a named job, B3 until both
// are confirmed, D2 (Dispatcher) until both are at the patient, D3 (agent) until both are confirmed with the family.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('a nurse + equipment case waits for every job at each step', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const agent = 'a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4';
    await db.query(`insert into profiles(id, workspace_id, full_name, role, active) values ($1, $2, 'Agent Jobs', 'agent', true)`, [agent, ws]);

    const svc = async (cat) => (await db.query(
      `select id from services where workspace_id = $1 and active and price > 0 and category = $2 order by code limit 1`, [ws, cat])).rows[0].id;
    const nursing = await svc('nursing');
    const equipment = await svc('equipment');

    await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [agent]);
    await db.exec('set role caredesk_app');
    const [{ create_enquiry: enq }] = (await db.query(`select create_enquiry($1::jsonb)`, [JSON.stringify({
      patient: { full_name: 'Jobs Patient', mobile: '9855500044' }, caller_name: 'Self', caller_relation: 'self', consent: true,
      service_ids: [nursing, equipment], service_location: 'home',
    })])).rows;
    await db.exec('reset role');
    const cid = enq.case_id;
    const lines = (await db.query(`select id, category from case_items where case_id = $1 and not excluded order by category`, [cid])).rows;
    const nurseLine = lines.find((l) => l.category === 'nursing').id;
    const kitLine = lines.find((l) => l.category === 'equipment').id;

    const bmm = (await db.query(`select id from providers where workspace_id = $1 and code = 'BMM'`, [ws])).rows[0].id;
    await db.query(`insert into case_referrals(workspace_id, case_id, provider_id, categories, status, auto, created_by)
      values ($1, $2, $3, '{"nursing","equipment"}', 'accepted', true, $4) on conflict (case_id, provider_id) do update set status = 'accepted'`,
      [ws, cid, bmm, agent]);
    const ref = (await db.query(`select id from case_referrals where case_id = $1 and provider_id = $2`, [cid, bmm])).rows[0].id;

    const toStage = async (stage) => {
      await db.exec('begin');
      await db.query(`select rpc_on()`);
      await db.query(`update cases set stage = $2 where id = $1`, [cid, stage]);
      await db.exec('commit');
    };
    const step = async () => {
      const [s] = (await db.query(`select step, holder from case_step_of($1)`, [cid])).rows;
      return `${s.step}/${s.holder}`;
    };
    const job = async (line, type, name) => (await db.query(
      `insert into partner_deployments(workspace_id, case_id, referral_id, case_item_id, resource_type, staff_name)
       values ($1, $2, $3, $4, $5, $6) returning id`, [ws, cid, ref, line, type, name])).rows[0].id;
    const set = (id, col) => db.query(`update partner_deployments set ${col} = now() where id = $1`, [id]);

    // Booking: the partner (Book My Medicare) has to assign both
    await toStage('booking');
    expect(await step()).toBe('B2/dispatcher');
    const nurse = await job(nurseLine, 'staff', 'Nurse Asha');
    expect(await step()).toBe('B2/dispatcher'); // equipment still not dispatched (was B3 before)
    const kit = await job(kitLine, 'equipment', 'Delivery Ravi');
    expect(await step()).toBe('B3/agent');
    await set(nurse, 'assigned_confirmed_at');
    expect(await step()).toBe('B3/agent'); // equipment not confirmed yet
    await set(kit, 'assigned_confirmed_at');
    expect(await step()).toBe('B3_done/agent');

    // Deployment: the Dispatcher until both are at the patient, then the agent until both are confirmed with the family
    await toStage('deployment');
    expect(await step()).toBe('D2/dispatcher');
    await set(nurse, 'reached_patient_at');
    expect(await step()).toBe('D2/dispatcher'); // equipment not delivered yet (was D2 for good before)
    await set(kit, 'reached_patient_at');
    expect(await step()).toBe('D3/agent');
    await set(nurse, 'reached_confirmed_at');
    expect(await step()).toBe('D3/agent'); // equipment handover not confirmed with the family yet
    await set(kit, 'reached_confirmed_at');
    expect(await step()).toBe('D3_done/agent');

    // a cancelled job never holds the case
    const extra = await job(nurseLine, 'staff', 'Nurse Cancelled');
    await db.query(`update partner_deployments set status = 'cancelled' where id = $1`, [extra]);
    expect(await step()).toBe('D3_done/agent');

    // the case row follows, so "pending with" is right on every screen. In production the zx_case_step trigger on
    // partner_deployments runs refresh_case_step on every job change; a database built from migrations lacks it.
    await db.query(`select refresh_case_step($1)`, [cid]);
    expect((await db.query(`select current_step, pending_with from cases where id = $1`, [cid])).rows[0])
      .toEqual({ current_step: 'D3_done', pending_with: 'agent' });
  } finally {
    await db.close();
  }
});
