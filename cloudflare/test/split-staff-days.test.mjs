// A nurse line split by days between two people (migration 20261212170000_split_staff_days_deployment): the later
// person's job, dated after today, does not hold Deployment (step D2 / the Deployment gate) while the first person is
// there; the first job of a line always counts, and Completion still waits for every job.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('a later part of a staff split waits for its day', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const agent = 'a6a6a6a6-a6a6-4a6a-8a6a-a6a6a6a6a6a6';
    await db.query(`insert into profiles(id, workspace_id, full_name, role, active) values ($1, $2, 'Agent Split', 'agent', true)`, [agent, ws]);
    const nursing = (await db.query(
      `select id from services where workspace_id = $1 and active and price > 0 and category = 'nursing' order by code limit 1`, [ws])).rows[0].id;

    const asAgent = async (sql, params) => {
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [agent]);
      await db.exec('set role caredesk_app');
      try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
    };
    const [{ create_enquiry: enq }] = await asAgent(`select create_enquiry($1::jsonb)`, [JSON.stringify({
      patient: { full_name: 'Split Patient', mobile: '9855500088' }, caller_name: 'Self', caller_relation: 'self', consent: true,
      service_ids: [nursing], service_location: 'home',
    })]);
    const cid = enq.case_id;
    const line = (await db.query(`select id from case_items where case_id = $1 and category = 'nursing' and not excluded`, [cid])).rows[0].id;

    const bmm = (await db.query(`select id from providers where workspace_id = $1 and code = 'BMM'`, [ws])).rows[0].id;
    await db.query(`insert into case_referrals(workspace_id, case_id, provider_id, categories, status, auto, created_by)
      values ($1, $2, $3, '{"nursing"}', 'accepted', true, $4) on conflict (case_id, provider_id) do update set status = 'accepted'`,
      [ws, cid, bmm, agent]);
    const ref = (await db.query(`select id from case_referrals where case_id = $1 and provider_id = $2`, [cid, bmm])).rows[0].id;
    // Nurse A from today (at the patient), Nurse B from five days on (not there yet)
    const job = async (name, startsIn, reached) => (await db.query(
      `insert into partner_deployments(workspace_id, case_id, referral_id, case_item_id, resource_type, staff_name,
         assigned_confirmed_at, scheduled_at, scheduled_end, reached_patient_at)
       values ($1, $2, $3, $4, 'staff', $5, now(), now() + make_interval(days => $6), now() + make_interval(days => $6 + 4), case when $7 then now() end)
       returning id`, [ws, cid, ref, line, name, startsIn, reached])).rows[0].id;
    const nurseA = await job('Nurse Asha', 0, true);
    const nurseB = await job('Nurse Bina', 5, false);

    await db.exec('begin');
    await db.query(`select rpc_on()`);
    await db.query(`update cases set stage = 'deployment', owner_id = $2 where id = $1`, [cid, agent]);
    await db.exec('commit');

    const step = async () => (await db.query(`select step from case_step_of($1)`, [cid])).rows[0].step;
    const gates = async () => (await db.query(`select case_gates($1) g`, [cid])).rows[0].g;
    const firstGate = async () => (await gates()).checks[0];

    // Nurse B's days have not started: the agent confirms Nurse A (was D2 with the Dispatcher until day 6)
    expect(await step()).toBe('D3');
    expect((await firstGate()).ok).toBe(false);
    await db.query(`update partner_deployments set reached_confirmed_at = now() where id = $1`, [nurseA]);
    expect(await step()).toBe('D3_done');
    expect((await firstGate()).ok).toBe(true);

    // once Nurse B's first day has come she counts again (Dispatcher marks reached)
    await db.query(`update partner_deployments set scheduled_at = now() - interval '1 hour' where id = $1`, [nurseB]);
    expect(await step()).toBe('D2');
    expect((await firstGate()).ok).toBe(false);

    // the first job of a line always counts, even when dated after today
    await db.query(`update partner_deployments set scheduled_at = now() + interval '5 days' where id = $1`, [nurseB]);
    await db.query(`update partner_deployments set status = 'cancelled' where id = $1`, [nurseA]);
    expect(await step()).toBe('D2');

    // Completion still waits for every job
    await db.query(`update partner_deployments set status = 'scheduled' where id = $1`, [nurseA]);
    await db.exec('begin');
    await db.query(`select rpc_on()`);
    await db.query(`update cases set stage = 'completion' where id = $1`, [cid]);
    await db.exec('commit');
    const done = (await gates()).checks.find((x) => x.label === 'Every provider job completed or returned');
    expect(done.ok).toBe(false);
  } finally {
    await db.close();
  }
});
