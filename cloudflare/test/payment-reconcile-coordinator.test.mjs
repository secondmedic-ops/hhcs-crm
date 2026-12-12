// A collected payment waiting for reconciliation is the case coordinator's (migration
// 20261212100000_payment_reconcile_to_coordinator): HHC-261209-00003 showed "pending with agent" (Y1_done) while the
// Closure gate waited for "Reconciled against gateway / bank", which only a coordinator or supervisor can do.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('Payment: collected but not reconciled -> Y3 with the case coordinator, reconciled -> Y1_done with the agent', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const agent = 'a6a6a6a6-a6a6-4a6a-8a6a-a6a6a6a6a6a6';
    const coord = 'c6c6c6c6-c6c6-4c6c-8c6c-c6c6c6c6c6c6';
    await db.query(`insert into profiles(id, workspace_id, full_name, role, active) values ($1, $2, 'Agent Pay', 'agent', true)`, [agent, ws]);
    await db.query(`insert into profiles(id, workspace_id, full_name, role, active) values ($1, $2, 'Coord Pay', 'coordinator', true)`, [coord, ws]);
    const nursing = (await db.query(
      `select id from services where workspace_id = $1 and active and price > 0 and category = 'nursing' order by code limit 1`, [ws])).rows[0].id;

    const as = async (uid, sql, params) => {
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [uid]);
      await db.exec('set role caredesk_app');
      try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
    };
    const [{ create_enquiry: enq }] = await as(agent, `select create_enquiry($1::jsonb)`, [JSON.stringify({
      patient: { full_name: 'Pay Patient', mobile: '9855500088' }, caller_name: 'Self', caller_relation: 'self', consent: true,
      service_ids: [nursing], service_location: 'home',
    })]);
    const cid = enq.case_id;
    // workflow fields change only inside an action (rpc_on), as the case functions do
    const sys = async (sql, params) => {
      await db.exec('begin');
      await db.query(`select rpc_on()`);
      await db.query(sql, params);
      await db.exec('commit');
    };
    await sys(`update cases set stage = 'payment', owner_id = $2, coordinator_id = $3, total = 1000 where id = $1`, [cid, agent, coord]);

    const step = async () => {
      const [s] = (await db.query(`select step, holder, holder_user from case_step_of($1)`, [cid])).rows;
      return `${s.step}/${s.holder}/${s.holder_user === coord ? 'coord' : s.holder_user === agent ? 'agent' : s.holder_user}`;
    };

    expect(await step()).toBe('Y1/agent/agent'); // nothing collected yet

    // the full amount is collected (as the field staff app or the agent records it): still to reconcile
    await db.query(`insert into payments(workspace_id, case_id, amount, mode, txn_ref, receipt_no, collected_at)
      values ($1, $2, 1000, 'upi', 'UPI-1', 'RCPT-TEST-1', now())`, [ws, cid]);
    await sys(`update cases set amount_collected = 1000, payment_status = 'paid' where id = $1`, [cid]);
    expect(await step()).toBe('Y3/coordinator/coord'); // was Y1_done with the agent, who cannot reconcile

    // the case row follows, so the coordinator's bucket shows it
    await db.query(`select refresh_case_step($1)`, [cid]);
    expect((await db.query(`select current_step, pending_with from cases where id = $1`, [cid])).rows[0])
      .toEqual({ current_step: 'Y3', pending_with: 'coordinator' });

    // the coordinator reconciles: back to the agent, and the Closure gate is met
    const pay = (await db.query(`select id from payments where case_id = $1`, [cid])).rows[0].id;
    await as(coord, `select reconcile_payment($1, true, null)`, [pay]);
    expect(await step()).toBe('Y1_done/agent/agent');
    const g = (await db.query(`select case_gates($1) g`, [cid])).rows[0].g;
    expect(g.ready).toBe(true);

    // a corporate-billed case with no payment at all is not sent to the coordinator to reconcile
    await db.query(`delete from payments where case_id = $1`, [cid]);
    await sys(`update cases set amount_collected = 0, payment_status = 'unpaid', billing_type = 'corporate' where id = $1`, [cid]);
    expect(await step()).toBe('Y1_done/agent/agent');
  } finally {
    await db.close();
  }
});
