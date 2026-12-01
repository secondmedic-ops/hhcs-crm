import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('ship2: customer quote response Yes/No, persuade callbacks, auto-cancel Lost and role checks', { timeout: 180000 }, async () => {
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
  const provRows = (await db.query(`select id, code from providers where workspace_id = $1`, [ws])).rows;
  const prov = Object.fromEntries(provRows.map((p) => [p.code, p.id]));

  const uid = (n) => `80000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const users = {
    agent1: uid(1),
    agent2: uid(2),
    coord1: uid(3),
    coord2: uid(4),
    provBmm: uid(5),
    provSm: uid(6),
    admin: uid(7),
  };

  await db.query(
    `insert into profiles (id, workspace_id, role, full_name, email, provider_id, active) values
      ($1, $8, 'agent', 'Agent One', 'a1@example.com', null, true),
      ($2, $8, 'agent', 'Agent Two', 'a2@example.com', null, true),
      ($3, $8, 'investigator', 'Coord One', 'c1@example.com', null, true),
      ($4, $8, 'investigator', 'Coord Two', 'c2@example.com', null, true),
      ($5, $8, 'provider', 'BMM Desk', 'bmm@example.com', $9, true),
      ($6, $8, 'provider', 'SM Desk', 'sm@example.com', $10, true),
      ($7, $8, 'admin', 'System Admin', 'adm@example.com', null, true)`,
    [users.agent1, users.agent2, users.coord1, users.coord2, users.provBmm, users.provSm, users.admin, ws, prov.BMM, prov.SM]
  );

  // Pin default_investigator_id to coord1 so enquiry consistently goes to coord1
  await db.query(
    `update workspaces set settings = settings || jsonb_build_object('default_investigator_id', $1::text, 'persuade_gap_hours', 12, 'persuade_attempts', 3) where id = $2`,
    [users.coord1, ws]
  );

  const pricedSvcs = (await db.query(`select code, id, category from services where workspace_id = $1 and active and price > 0 order by code`, [ws])).rows;
  const nurseSvc = pricedSvcs.find((s) => s.category === 'nursing' || s.category === 'icu') || pricedSvcs[0];
  const labSvc = pricedSvcs.find((s) => s.category === 'lab' || s.category === 'diagnostics') || pricedSvcs[1] || pricedSvcs[0];
  const tpl = (await db.query(`select id from templates where code = 'T-03' and status = 'approved' limit 1`)).rows[0].id;

  async function as(who, sql, params = []) {
    await db.exec('reset role');
    await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [users[who]]);
    await db.exec('set role caredesk_app');
    try {
      return await db.transaction(async (tx) => (await tx.query(sql, params)).rows);
    } finally {
      await db.exec('reset role');
    }
  }

  async function expectErr(who, sql, params, match) {
    try {
      await as(who, sql, params);
      throw new Error(`Expected ${who} query to fail matching ${match}`);
    } catch (e) {
      if (match instanceof RegExp) expect(e.message).toMatch(match);
      else expect(e.message).toContain(match);
    }
  }

  // Helper to take an enquiry from intake -> review -> pricing + quote sent
  async function createQuotedCase(mobile, svcId = nurseSvc.id, vendor = prov.BMM) {
    const [{ res: enq }] = await as('agent1', `select create_enquiry($1::jsonb) as res`, [JSON.stringify({
      patient: { full_name: 'Patient ' + mobile, mobile, address: '10 Hill Road', pincode: '400050' },
      caller_name: 'Caller ' + mobile,
      caller_mobile: mobile,
      service_location: 'home',
      consent: true,
      service_ids: [svcId],
      service_days: { [svcId]: 5 },
    })]);
    const cid = enq.case_id;
    await db.query(`insert into calls(workspace_id, direction, customer_number, status, case_id) values ($1,'inbound',$2,'completed',$3)`, [ws, '+91' + mobile, cid]);
    await as('coord1', `select investigator_complete_review($1, $2::jsonb)`, [cid, JSON.stringify({ outcome: 'confirm_service' })]);
    await as('agent1', `select advance_case($1, null)`, [cid]);
    // route_case skips enquiry/pricing stages; add manual referral so provider visibility works
    await db.query(`insert into case_referrals(workspace_id, case_id, provider_id, categories, status, auto, created_by) values ($1, $2, $3, '{"nursing"}', 'new', true, $4) on conflict (case_id, provider_id) do nothing`, [ws, cid, vendor, users.agent1]);
    const item = (await db.query(`select id from case_items where case_id = $1 limit 1`, [cid])).rows[0];
    await db.query(`update case_items set vendor_id = $1 where id = $2`, [vendor, item.id]);
    await as('agent1', `select send_quote($1, $2)`, [cid, tpl]);
    return cid;
  }

  // ---- Scenario A: Yes -> signoff + Booking + routing + role isolation ----
  const cYes = await createQuotedCase('9820100001', nurseSvc.id, prov.BMM);

  // Pricing gate blocks advance_case until customer accepts
  await expectErr('agent1', `select advance_case($1, null)`, [cYes], /Customer accepted/);

  // Role isolation checks before recording quote response
  await expectErr('agent2', `select record_quote_response($1, 'accepted', null, null)`, [cYes], /owning agent or case investigator/);
  await expectErr('coord2', `select record_quote_response($1, 'accepted', null, null)`, [cYes], /(Case not found|owning agent or case investigator)/);
  await expectErr('provBmm', `select record_quote_response($1, 'accepted', null, null)`, [cYes], /owning agent or case investigator/);
  await expectErr('admin', `select record_quote_response($1, 'accepted', null, null)`, [cYes], /owning agent or case investigator/);

  // Owning agent records Yes -> generalises signoff, moves to booking, routes to BMM
  const [{ res: yesRes }] = await as('agent1', `select record_quote_response($1, 'accepted', null, 'Confirmed on call') as res`, [cYes]);
  expect(yesRes.quote_response).toBe('accepted');
  expect(yesRes.stage).toBe('booking');

  const [cYesRow] = (await db.query(`select stage, quote_response, quote_response_by, signoff_at, care_type from cases where id = $1`, [cYes])).rows;
  expect(cYesRow.care_type).toBe('standard');
  expect(cYesRow.stage).toBe('booking');
  expect(cYesRow.quote_response).toBe('accepted');
  expect(cYesRow.quote_response_by).toBe(users.agent1);
  expect(cYesRow.signoff_at).not.toBeNull();

  // Routed only to BMM; SM sees nothing, admin sees 0 patient rows, BMM sees zero calls/recordings
  const bmmLeads = await as('provBmm', `select case_id, provider_id from case_referrals where case_id = $1`, [cYes]);
  const smLeads = await as('provSm', `select case_id from case_referrals where case_id = $1`, [cYes]);
  const adminPatients = await as('admin', `select id from v_patients`);
  const bmmCalls = await as('provBmm', `select id from v_calls`);
  expect(bmmLeads.length).toBe(1);
  expect(smLeads.length).toBe(0);
  expect(adminPatients.length).toBe(0);
  expect(bmmCalls.length).toBe(0);

  // ---- Scenario B: No -> persuade callbacks + Still declined -> auto-cancel Lost ----
  const cNo = await createQuotedCase('9820100002', nurseSvc.id, prov.BMM);

  // Invalid reason rejected
  await expectErr('agent1', `select record_quote_response($1, 'declined', 'bad_reason', null)`, [cNo], /valid decline reason/);

  // Decline 1 -> persuade callback #1 to owning agent after 12h
  const [{ res: dec1 }] = await as('agent1', `select record_quote_response($1, 'declined', 'price', 'Too costly') as res`, [cNo]);
  expect(dec1.persuade_count).toBe(1);
  expect(dec1.stage).toBe('pricing');
  expect(dec1.callback_id).toBeTruthy();

  const [cb1] = (await db.query(`select reason, status, assigned_to, case_id, extract(epoch from (eligible_at - created_at))/3600 as gap_h from callbacks where id = $1`, [dec1.callback_id])).rows;
  expect(cb1.reason).toBe('persuade');
  expect(cb1.status).toBe('pending');
  expect(cb1.assigned_to).toBe(users.agent1);
  expect(cb1.case_id).toBe(cNo);
  expect(Math.round(Number(cb1.gap_h))).toBe(12);

  // Closing persuade callback only accepts accepted / still_declined
  await expectErr('agent1', `select callback_close($1, 'resolved', null)`, [dec1.callback_id], /accepted or still_declined/);

  // Close persuade #1 as still_declined -> count 2, callback #2 scheduled
  const [{ res: close1 }] = await as('agent1', `select callback_close($1, 'still_declined', 'Still thinking') as res`, [dec1.callback_id]);
  expect(close1.outcome).toBe('still_declined');
  expect(close1.quote_result.persuade_count).toBe(2);
  expect(close1.quote_result.stage).toBe('pricing');
  const cb2Id = close1.quote_result.callback_id;
  expect(cb2Id).toBeTruthy();

  // Close persuade #2 as still_declined -> count 3 >= persuade_attempts(3) -> cancelled as "Lost: price"
  const [{ res: close2 }] = await as('agent1', `select callback_close($1, 'still_declined', 'Confirmed went elsewhere') as res`, [cb2Id]);
  expect(close2.quote_result.persuade_count).toBe(3);
  expect(close2.quote_result.stage).toBe('cancelled');
  expect(close2.quote_result.cancel_reason).toBe('Lost: price');

  const [cNoRow] = (await db.query(`select stage, cancel_reason, persuade_count from cases where id = $1`, [cNo])).rows;
  expect(cNoRow.stage).toBe('cancelled');
  expect(cNoRow.cancel_reason).toBe('Lost: price');
  expect(cNoRow.persuade_count).toBe(3);

  // ---- Scenario C: Closing persuade callback with accepted moves case to Booking ----
  const cPersuadeYes = await createQuotedCase('9820100003', labSvc.id, prov.SM);
  const [{ res: pDecl }] = await as('coord1', `select record_quote_response($1, 'declined', 'timing', 'Call tomorrow') as res`, [cPersuadeYes]);
  const [{ res: pAcc }] = await as('agent1', `select callback_close($1, 'accepted', 'Agreed on morning slot') as res`, [pDecl.callback_id]);
  expect(pAcc.outcome).toBe('accepted');
  expect(pAcc.quote_result.stage).toBe('booking');
  const smLeadsC = await as('provSm', `select case_id from case_referrals where case_id = $1`, [cPersuadeYes]);
  expect(smLeadsC.length).toBe(1);
}, 60000);
