import { test, expect } from 'vitest';
import { createTestDb, migrationTexts } from './pglite.mjs';

// HHC-261207-00002 (7 Dec 2026): the customer accepted, the case went to the Dispatcher (Booking), then asked for
// another service. Services are locked after Pricing and nothing moved the case back, so the agent was stuck.
test('take back from Booking to add services: roles, reset of the old acceptance, back to the Dispatcher on re-acceptance', { timeout: 180000 }, async () => {
  const db = await createTestDb();
  for (const sql of migrationTexts()) await db.exec(sql);

  const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
  const bmm = (await db.query(`select id from providers where workspace_id = $1 and code = 'BMM'`, [ws])).rows[0].id;
  const uid = (n) => `81000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const users = { agent1: uid(1), agent2: uid(2), coord1: uid(3), disp: uid(4), sup: uid(5) };
  await db.query(
    `insert into profiles (id, workspace_id, role, full_name, email, active) values
      ($1, $6, 'agent', 'Agent One', 'tb-a1@example.com', true),
      ($2, $6, 'agent', 'Agent Two', 'tb-a2@example.com', true),
      ($3, $6, 'coordinator', 'Coord One', 'tb-c1@example.com', true),
      ($4, $6, 'dispatcher', 'Disp One', 'tb-d1@example.com', true),
      ($5, $6, 'supervisor', 'Sup One', 'tb-s1@example.com', true)`,
    [users.agent1, users.agent2, users.coord1, users.disp, users.sup, ws]
  );
  await db.query(`update workspaces set settings = settings || jsonb_build_object('default_coordinator_id', $1::text) where id = $2`, [users.coord1, ws]);

  const svcs = (await db.query(`select id, category from services where workspace_id = $1 and active and price > 0 order by code`, [ws])).rows;
  const nurse = svcs.find((s) => s.category === 'nursing') || svcs[0];
  const extra = svcs.find((s) => s.id !== nurse.id && s.category !== 'equipment' && s.category !== 'beds') || svcs[1];
  const tpl = (await db.query(`select id from templates where code = 'T-03' and status = 'approved' limit 1`)).rows[0].id;

  async function as(who, sql, params = []) {
    await db.exec('reset role');
    await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [users[who]]);
    await db.exec('set role caredesk_app');
    try { return await db.transaction(async (tx) => (await tx.query(sql, params)).rows); }
    catch (e) { e.message = `${e.message} [${who}: ${sql.slice(0, 60)}]`; throw e; }
    finally { await db.exec('reset role'); }
  }
  async function expectErr(who, sql, params, match) {
    let err = null;
    try { await as(who, sql, params); } catch (e) { err = e; }
    expect(err, `${who} should fail: ${match}`).not.toBeNull();
    expect(err.message).toMatch(match);
  }

  // Enquiry -> review -> Pricing -> quote sent -> customer accepted -> Booking (with the Dispatcher / BMM)
  const [{ res: enq }] = await as('agent1', `select create_enquiry($1::jsonb) as res`, [JSON.stringify({
    patient: { full_name: 'Take Back Patient', mobile: '9820199001', address: '10 Hill Road', pincode: '400050' },
    caller_name: 'Caller TB', caller_mobile: '9820199001', service_location: 'home', consent: true,
    service_ids: [nurse.id], service_days: { [nurse.id]: 5 },
  })]);
  const cid = enq.case_id;
  await db.query(`insert into calls(workspace_id, direction, customer_number, status, case_id) values ($1,'inbound','+919820199001','completed',$2)`, [ws, cid]);
  await as('coord1', `select coordinator_complete_review($1, $2::jsonb)`, [cid, JSON.stringify({ outcome: 'confirm_service' })]);
  await as('agent1', `select advance_case($1, null)`, [cid]);
  await db.query(`update case_items set partner_id = $1 where case_id = $2`, [bmm, cid]);
  await as('agent1', `select send_quote($1, $2)`, [cid, tpl]);
  await as('agent1', `select record_quote_response($1, 'accepted', null, 'Confirmed on call')`, [cid]);
  const caseRow = async () => (await db.query(`select stage, owner_id, quote_status, quote_response, signoff_at, total from cases where id = $1`, [cid])).rows[0];
  expect((await caseRow()).stage).toBe('booking');

  // Locked in Booking: that is why the agent was stuck
  await expectErr('agent1', `insert into case_items (case_id, service_id, qty) values ($1, $2, 1)`, [cid, extra.id], /Enquiry or Pricing/);

  // Who may take it back
  await expectErr('coord1', `select take_back_for_service_change($1, 'add physio')`, [cid], /agent, a supervisor or a dispatcher/);
  await expectErr('agent2', `select take_back_for_service_change($1, 'add physio')`, [cid], /(agent who owns|Case not found)/);
  await expectErr('agent1', `select take_back_for_service_change($1, '  ')`, [cid], /Reason is required/);

  // The dispatcher sends it back to the agent; the old acceptance is cleared
  const [{ r: tb }] = await as('disp', `select take_back_for_service_change($1, 'Customer wants a physiotherapy session too') as r`, [cid]);
  expect(tb).toMatchObject({ ok: true, from_stage: 'booking', stage: 'pricing', agent: users.agent1 });
  const back = await caseRow();
  expect(back).toMatchObject({ stage: 'pricing', owner_id: users.agent1, quote_status: 'approved', quote_response: null, signoff_at: null });
  const [handoff] = (await db.query(`select kind, to_user, note from case_handoffs where case_id = $1 and kind = 'taken_back'`, [cid])).rows;
  expect(handoff).toMatchObject({ kind: 'taken_back', to_user: users.agent1, note: 'Customer wants a physiotherapy session too' });
  await expectErr('agent1', `select take_back_for_service_change($1, 'again')`, [cid], /left Pricing/);

  // The agent adds the service; the coordinator must confirm the changed requirement before it can be submitted
  const before = Number(back.total);
  await as('agent1', `insert into case_items (case_id, service_id, qty, partner_id) values ($1, $2, 1, $3)`, [cid, extra.id, bmm]);
  expect(Number((await caseRow()).total)).toBeGreaterThan(before);
  await expectErr('agent1', `select send_quote($1, $2)`, [cid, tpl], /coordinator to confirm/);
  await expectErr('agent1', `select record_quote_response($1, 'accepted', null, null)`, [cid], /coordinator to confirm/);
  await expectErr('agent1', `select confirm_service_change($1, null)`, [cid], /case coordinator or a supervisor/);
  await as('coord1', `select confirm_service_change($1, 'Physio needed, agreed')`, [cid]);
  await expectErr('coord1', `select confirm_service_change($1, null)`, [cid], /already confirmed/);

  // A further change after the confirmation needs a new one
  await as('agent1', `update case_items set qty = 2 where case_id = $1 and service_id = $2`, [cid, extra.id]);
  await expectErr('agent1', `select send_quote($1, $2)`, [cid, tpl], /coordinator to confirm/);
  await as('sup', `select confirm_service_change($1, null)`, [cid]);

  // Revised quotation sent and accepted: back with the Dispatcher in Booking, change closed
  await as('agent1', `select send_quote($1, $2)`, [cid, tpl]);
  await as('agent1', `select record_quote_response($1, 'accepted', null, 'Accepted the revised quotation')`, [cid]);
  const done = await caseRow();
  expect(done.stage).toBe('booking');
  expect(done.quote_response).toBe('accepted');
  expect(done.signoff_at).not.toBeNull();
  expect((await db.query(`select service_change_open from cases where id = $1`, [cid])).rows[0].service_change_open).toBe(false);
  const kinds = (await db.query(`select kind from case_handoffs where case_id = $1 order by at`, [cid])).rows.map((r) => r.kind);
  expect(kinds.filter((k) => k === 'change_confirmed').length).toBe(2);

  // The owning agent and a supervisor may take it back too
  await as('agent1', `select take_back_for_service_change($1, 'One more change')`, [cid]);
  expect((await caseRow()).stage).toBe('pricing');
});
