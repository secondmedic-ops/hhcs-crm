// Closure of a partner-served case (migration 20261212110000_closure_leads_report_feedback; HHC-261209-00003 sat in
// Closure with "Report delivered" and "Zero pending referrals" unmet and no feedback e-mail):
// - a nursing line priced in shifts (qty 7) is delivered by one nurse, so the lead can be completed;
// - once the service is completed, finished leads close themselves and an unused lead is cancelled, which starts the
//   service feedback request (the minute cron e-mails it);
// - a lead still waiting for a return stays open and the case is the Dispatcher's (Z1) until it closes;
// - a case without a lab / ECG / X-ray line has no report to deliver.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('a finished partner case closes its leads, asks for feedback and needs no report', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const agent = 'a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7';
    await db.query(`insert into profiles(id, workspace_id, full_name, role, active) values ($1, $2, 'Agent Close', 'agent', true)`, [agent, ws]);
    const svc = async (cat) => (await db.query(
      `select id from services where workspace_id = $1 and active and price > 0 and category = $2 order by code limit 1`, [ws, cat])).rows[0].id;
    const nursing = await svc('nursing');
    const equipment = await svc('equipment');

    await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [agent]);
    await db.exec('set role caredesk_app');
    const [{ create_enquiry: enq }] = (await db.query(`select create_enquiry($1::jsonb)`, [JSON.stringify({
      patient: { full_name: 'Close Patient', mobile: '9855500099', email: 'close.patient@example.com' }, caller_name: 'Self',
      caller_relation: 'self', consent: true, service_ids: [nursing, equipment], service_location: 'home',
    })])).rows;
    await db.exec('reset role');
    const cid = enq.case_id;
    await db.query(`update patients set email = 'close.patient@example.com' where id = (select patient_id from cases where id = $1)`, [cid]);
    // a nursing line priced in 12-hour shifts for 7 days: qty 7, one nurse
    await db.query(`update case_items set qty = 7 where case_id = $1 and category = 'nursing'`, [cid]);
    const lines = (await db.query(`select id, category from case_items where case_id = $1 and not excluded`, [cid])).rows;
    const nurseLine = lines.find((l) => l.category === 'nursing').id;
    const kitLine = lines.find((l) => l.category === 'equipment').id;

    const sys = async (sql, params) => {
      await db.exec('begin');
      await db.query(`select rpc_on()`);
      await db.query(sql, params);
      await db.exec('commit');
    };
    const bmm = (await db.query(`select id from providers where workspace_id = $1 and code = 'BMM'`, [ws])).rows[0].id;
    const other = (await db.query(`select id from providers where workspace_id = $1 and code not in ('BMM', 'SM') order by code limit 1`, [ws])).rows[0]?.id;
    await db.query(`insert into case_referrals(workspace_id, case_id, provider_id, categories, status, auto, created_by, fulfilment_managed)
      values ($1, $2, $3, '{"nursing","equipment"}', 'in_progress', true, $4, true) on conflict (case_id, provider_id) do update set status = 'in_progress', fulfilment_managed = true`,
      [ws, cid, bmm, agent]);
    const ref = (await db.query(`select id from case_referrals where case_id = $1 and provider_id = $2`, [cid, bmm])).rows[0].id;
    let unused = null;
    if (other) {
      // a second lead the Dispatcher opened and never used
      await db.query(`insert into case_referrals(workspace_id, case_id, provider_id, categories, status, auto, created_by, fulfilment_managed)
        values ($1, $2, $3, '{}', 'accepted', false, $4, true) on conflict (case_id, provider_id) do update set status = 'accepted', fulfilment_managed = true`,
        [ws, cid, other, agent]);
      unused = (await db.query(`select id from case_referrals where case_id = $1 and provider_id = $2`, [cid, other])).rows[0].id;
    }
    // managed work orders change only through the fulfilment workflow, which names the job it works on
    const asJob = (id) => db.query(`select set_config('app.provider_job', $1, false)`, [id]);
    const job = async (line, type, name, extra = {}) => {
      const id = (await db.query(`select gen_random_uuid()::text id`)).rows[0].id;
      await asJob(id);
      await db.query(
        `insert into partner_deployments(id, workspace_id, case_id, referral_id, case_item_id, resource_type, staff_name, portal_managed, return_required, status)
         values ($1, $2, $3, $4, $5, $6, $7, true, $8, 'active')`, [id, ws, cid, ref, line, type, name, !!extra.returnRequired]);
      return id;
    };
    const setJob = async (id, sets) => { await asJob(id); await db.query(`update partner_deployments set ${sets} where id = $1`, [id]); };
    const nurse = await job(nurseLine, 'staff', 'Nurse Asha');
    const kit = await job(kitLine, 'equipment', 'Air mattress', { returnRequired: true });

    const ready = async () => (await db.query(`select provider_fulfilment_ready($1, true) r`, [ref])).rows[0].r;
    const refStatus = async (id) => (await db.query(`select status from case_referrals where id = $1`, [id])).rows[0].status;
    const feedback = async () => (await db.query(`select count(*)::int n from feedback_requests where case_id = $1 and experience = 'service'`, [cid])).rows[0].n;

    expect(await ready()).toBe(false); // both jobs running
    await setJob(nurse, `status = 'completed', completed_at = now()`);
    await setJob(kit, `status = 'completed', completed_at = now()`);
    expect(await ready()).toBe(false); // the air mattress has to come back first
    await setJob(kit, `status = 'returned'`);
    expect(await ready()).toBe(true); // one nurse delivers the 7 shifts (was: 7 work orders needed)

    // service completed in Closure: finished lead completed, unused lead cancelled, feedback requested
    await setJob(kit, `status = 'active', completed_at = null`);
    await sys(`update cases set stage = 'closure', owner_id = $2 where id = $1`, [cid, agent]);
    await sys(`update cases set service_completed_at = now() where id = $1`, [cid]);
    expect(await refStatus(ref)).toBe('in_progress'); // the mattress is still out: stays open
    if (unused) expect(await refStatus(unused)).toBe('cancelled');
    expect(await feedback()).toBe(0);
    let s = (await db.query(`select step, holder from case_step_of($1)`, [cid])).rows[0];
    expect(`${s.step}/${s.holder}`).toBe('Z1/dispatcher'); // the Dispatcher closes the open lead

    // the mattress comes back: the lead completes by itself and the feedback request starts
    await setJob(kit, `status = 'returned'`);
    expect(await refStatus(ref)).toBe('completed');
    expect(await feedback()).toBe(1);
    expect((await db.query(`select stage from cases where id = $1`, [cid])).rows[0].stage).toBe('closure'); // not closed behind the gate
    s = (await db.query(`select step from case_step_of($1)`, [cid])).rows[0];
    expect(s.step).not.toBe('Z1');

    // Closure gate: no lab / ECG / X-ray line, so no report to deliver; no pending leads
    const g = (await db.query(`select case_gates($1) g`, [cid])).rows[0].g;
    const ok = Object.fromEntries(g.checks.map((x) => [x.label, x.ok]));
    expect(ok['Report delivered']).toBe(true);
    expect(ok['Zero pending referrals']).toBe(true);

    // waiting in the state the minute cron e-mails (feedback_email_claim: pending, no link yet, not yet sent)
    expect((await db.query(`select status, token_hash is null as no_link, delivery_status, expires_at > now() as open
      from feedback_requests where case_id = $1 and experience = 'service'`, [cid])).rows[0])
      .toEqual({ status: 'pending', no_link: true, delivery_status: 'unconfigured', open: true });
  } finally {
    await db.close();
  }
});
