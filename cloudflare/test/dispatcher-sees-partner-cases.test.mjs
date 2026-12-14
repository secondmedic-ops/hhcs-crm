// A case served by a partner other than SecondMedic (Book My Medicare ...) reaches the Dispatcher: the Dispatcher sees
// the case and its lead, and when the customer's acceptance puts it in Booking, pending with the Dispatcher (B2), every
// Dispatcher is told once (migration 20261209140000_dispatcher_sees_vendor_cases).
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('the Dispatcher sees partner-served cases and is told when one is passed to them', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const users = {
      agent: 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3',
      disp: 'd3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3',
    };
    await db.query(`insert into profiles(id, workspace_id, full_name, role, active) values
      ($1, $3, 'Agent Partner', 'agent', true), ($2, $3, 'Dispatcher Partner', 'dispatcher', true)`, [users.agent, users.disp, ws]);

    async function as(user, sql, params = []) {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [users[user]]);
      await db.exec('set role caredesk_app');
      try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
    }

    const svc = (await db.query(`select id from services where workspace_id = $1 and active and price > 0 limit 1`, [ws])).rows[0].id;
    const [{ create_enquiry: enq }] = await as('agent', `select create_enquiry($1::jsonb)`, [JSON.stringify({
      patient: { full_name: 'Partner Patient', mobile: '9855500022' }, caller_name: 'Self', caller_relation: 'self', consent: true,
      service_ids: [svc], service_location: 'home',
    })]);
    const cid = enq.case_id;
    const [{ case_no: caseNo }] = (await db.query(`select case_no from cases where id = $1`, [cid])).rows;
    const bmm = (await db.query(`select id from providers where workspace_id = $1 and code = 'BMM'`, [ws])).rows[0].id;
    await db.query(`insert into case_referrals(workspace_id, case_id, provider_id, categories, status, auto, created_by)
      values ($1, $2, $3, '{"nursing"}', 'new', true, $4) on conflict (case_id, provider_id) do nothing`, [ws, cid, bmm, users.agent]);

    // the Dispatcher sees the Book My Medicare case and its lead
    expect((await as('disp', `select can_see_case($1) ok`, [cid]))[0].ok).toBe(true);
    expect((await as('disp', `select status from v_referrals where case_id = $1`, [cid])).map((r) => r.status)).toEqual(['new']);

    // the customer accepts (system): Booking, pending with the Dispatcher at B2, every Dispatcher told once
    await db.exec(`delete from notifications`);
    await db.query(`select set_config('request.jwt.claim.sub', '', false)`); // the public quote page runs with no user
    await db.exec('begin');
    await db.query(`select rpc_on()`);
    await db.query(`update cases set stage = 'booking', quote_response = 'accepted' where id = $1`, [cid]);
    await db.exec('commit');
    expect((await db.query(`select pending_with from cases where id = $1`, [cid])).rows[0].pending_with).toBe('dispatcher');
    const notices = async () => (await db.query(`select user_id, role::text as role, title, link from notifications where kind = 'case_handoff' order by created_at`)).rows;
    expect(await notices()).toEqual([{ user_id: null, role: 'dispatcher', title: 'Partner work waiting · ' + caseNo, link: '/cases/' + cid }]);
    // ... and the Dispatcher can read that notice
    expect((await as('disp', `select count(*)::int n from notifications where kind = 'case_handoff' and link = $1`, ['/cases/' + cid]))[0].n).toBe(1);

    // still with the Dispatcher: no second notice
    await db.query(`select refresh_case_step($1)`, [cid]);
    expect((await notices()).length).toBe(1);

    // the Dispatcher accepts the Book My Medicare lead
    const [{ id: refId }] = await as('disp', `select id from v_referrals where case_id = $1`, [cid]);
    await as('disp', `select accept_provider_lead($1)`, [refId]);
    expect((await db.query(`select status from case_referrals where id = $1`, [refId])).rows[0].status).toBe('accepted');
  } finally {
    await db.close();
  }
});
