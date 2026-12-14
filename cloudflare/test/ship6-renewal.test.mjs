import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('ship6: renew_service payment guard, partner pricing, lead continuity, renewal callback outcomes & role checks', async () => {
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
  const prov = Object.fromEntries((await db.query(`select id, code from providers where workspace_id = $1`, [ws])).rows.map((p) => [p.code, p.id]));

  const uid = (n) => `c0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const users = {
    agent1: uid(1),
    agent2: uid(2),
    coord1: uid(3),
    coord2: uid(4),
    provBmm: uid(5),
    provSm: uid(6),
    admin: uid(7),
    disp: uid(8),
  };

  await db.query(
    `insert into profiles (id, workspace_id, role, full_name, email, provider_id, active) values
      ($1, $8, 'agent', 'Agent One', 'a1@example.com', null, true),
      ($2, $8, 'agent', 'Agent Two', 'a2@example.com', null, true),
      ($3, $8, 'coordinator', 'Coord One', 'c1@example.com', null, true),
      ($4, $8, 'coordinator', 'Coord Two', 'c2@example.com', null, true),
      ($5, $8, 'provider', 'BMM Desk', 'bmm@example.com', $9, true),
      ($6, $8, 'provider', 'SM Desk', 'sm@example.com', $10, true),
      ($7, $8, 'admin', 'Admin One', 'adm@example.com', null, true),
      ($11, $8, 'dispatcher', 'Disp One', 'disp@example.com', null, true)`,
    [users.agent1, users.agent2, users.coord1, users.coord2, users.provBmm, users.provSm, users.admin, ws, prov.BMM, prov.SM, users.disp]
  );

  await db.query(
    `update workspaces set settings = settings || jsonb_build_object('default_coordinator_id', $1::text) where id = $2`,
    [users.coord1, ws]
  );

  const nurseSvc = (await db.query(
    `select id, code, category, unit, price from services
     where workspace_id = $1 and active and price > 0 and category = 'nursing'
       and lower(unit) in ('shift', 'day', '12 hours', '24 hours', 'per shift', 'per day')
     limit 1`,
    [ws]
  )).rows[0];
  const eqpSvc = (await db.query(
    `select id, code, category, unit, price from services where workspace_id = $1 and active and price > 0 and category = 'equipment' limit 1`,
    [ws]
  )).rows[0];

  const today = (await db.query(`select ws_today($1) as d`, [ws])).rows[0].d;

  // Create partner offer for BMM on NURSE-12H and initial B2B buying rate
  const [{ id: offerId }] = (await db.query(
    `insert into partner_offers (workspace_id, provider_id, service_id, unit, price, tax_basis, status, effective_from)
     values ($1, $2, $3, $4, 2100, 'no_gst', 'active', $5) returning id`,
    [ws, prov.BMM, nurseSvc.id, nurseSvc.unit, today]
  )).rows;
  await db.query(
    `insert into provider_rates (workspace_id, provider_id, service_id, unit, rate, tax_basis, effective_from)
     values ($1, $2, $3, $4, 1500, 'no_gst', $5)`,
    [ws, prov.BMM, nurseSvc.id, nurseSvc.unit, today]
  );

  const as = async (userId, sql, params = []) => {
    await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [userId]);
    await db.exec('set role caredesk_app');
    try {
      return await db.transaction(async (tx) => (await tx.query(sql, params)).rows);
    } finally {
      await db.exec('reset role');
    }
  };

  // Build enquiry -> coordinator review -> partner selection -> customer accept -> booking
  const [{ create_enquiry: enq }] = await as(users.agent1, `select create_enquiry($1::jsonb)`, [JSON.stringify({
    patient: { full_name: 'Renewal Flow Patient', mobile: '9820099111', address: '55 Pali Hill', pincode: '400050' },
    caller_name: 'Meera Nair',
    services_requested: 'Nursing 12h + Oxygen concentrator',
    consent: true,
    service_ids: [nurseSvc.id],
    service_days: { [nurseSvc.id]: 5 },
    requested_service_start_on: '2026-11-10',
  })]);
  const cid = enq.case_id;

  await db.query(`insert into calls (workspace_id, case_id, patient_id, agent_id, direction, status) values ($1, $2, $3, $4, 'outbound', 'answered')`,
    [ws, cid, enq.patient_id, users.coord1]);
  await as(users.coord1, `select coordinator_complete_review($1, $2::jsonb)`, [cid, JSON.stringify({ note: 'Verified', outcome: 'confirm_service' })]);

  // Add equipment rental line too and map zone/partners
  const [{ id: nurseItem }] = (await db.query(`select id from case_items where case_id = $1 and service_id = $2`, [cid, nurseSvc.id])).rows;
  const [{ id: eqpItem }] = (await db.query(
    `insert into case_items (case_id, service_id, period_days, service_start_on) values ($1, $2, 5, '2026-11-10') returning id`,
    [cid, eqpSvc.id]
  )).rows;

  // coordinator picks partner for nurse & equipment (BMM / SM)
  await as(users.disp, `select choose_item_partner($1, $2, 'Initial partner')`, [nurseItem, offerId]);
  const [{ id: smEqpOffer }] = (await db.query(
    `insert into partner_offers (workspace_id, provider_id, service_id, unit, price, tax_basis, status, effective_from)
     values ($1, $2, $3, $4, 3000, 'incl_gst', 'active', $5) returning id`,
    [ws, prov.SM, eqpSvc.id, eqpSvc.unit, today]
  )).rows;
  await as(users.disp, `select choose_item_partner($1, $2, 'SM equipment')`, [eqpItem, smEqpOffer]);

  // A separate partner equipment line exercises the managed pickup workflow.
  const [{ id: bmmEqpItem }] = (await db.query(
    `insert into case_items (case_id, service_id, period_days, service_start_on) values ($1, $2, 5, '2026-11-10') returning id`,
    [cid, eqpSvc.id]
  )).rows;
  const [{ id: bmmEqpOffer }] = (await db.query(
    `insert into partner_offers (workspace_id, provider_id, service_id, unit, price, tax_basis, status, effective_from)
     values ($1, $2, $3, $4, 2800, 'incl_gst', 'active', $5) returning id`,
    [ws, prov.BMM, eqpSvc.id, eqpSvc.unit, today]
  )).rows;
  await as(users.disp, `select choose_item_partner($1, $2, 'Partner equipment')`, [bmmEqpItem, bmmEqpOffer]);

  // Move Enquiry -> Pricing, then quote & accept -> Booking -> provider accepts referral
  await as(users.agent1, `select advance_case($1, 'Requirements reviewed')`, [cid]);
  await db.exec('set session_replication_role = replica');
  await db.query(`update cases set quote_status = 'sent' where id = $1`, [cid]);
  await db.exec('set session_replication_role = origin');
  await as(users.agent1, `select record_quote_response($1, 'accepted', null, 'Agreed')`, [cid]);

  const [bmmRefBefore] = (await db.query(`select id, status from case_referrals where case_id = $1 and provider_id = $2`, [cid, prov.BMM])).rows;
  expect(bmmRefBefore.status).toBe('new');
  await as(users.provBmm, `select accept_provider_lead($1, 'Accepted nurse lead')`, [bmmRefBefore.id]);

  // While amount_due > 0, renew_service must be blocked
  const [{ total: initialTotal }] = (await db.query(`select total from cases where id = $1`, [cid])).rows;
  expect(Number(initialTotal)).toBeGreaterThan(0);
  await expect(as(users.agent1, `select renew_service($1, $2::uuid[], 7)`, [cid, [nurseItem]])).rejects.toThrow(/Pending payment/i);

  // Role restrictions: agent2, coord2, provider, admin denied
  await expect(as(users.agent2, `select renew_service($1, $2::uuid[], 7)`, [cid, [nurseItem]])).rejects.toThrow(/owning agent/i);
  await expect(as(users.coord2, `select renew_service($1, $2::uuid[], 7)`, [cid, [nurseItem]])).rejects.toThrow(/owning agent/i);
  await expect(as(users.provBmm, `select renew_service($1, $2::uuid[], 7)`, [cid, [nurseItem]])).rejects.toThrow(/Not allowed/i);
  await expect(as(users.admin, `select renew_service($1, $2::uuid[], 7)`, [cid, [nurseItem]])).rejects.toThrow(/Not allowed/i);

  // Bump BMM's partner price & buying rate before renewal to verify today's price/cost snapshot
  await db.query(`update partner_offers set price = 2400 where id = $1`, [offerId]);
  await db.query(`update provider_rates set rate = 1700 where provider_id = $1 and service_id = $2`, [prov.BMM, nurseSvc.id]);

  // coordinator overrides payment guard -> unblocks renewal!
  await as(users.coord1, `select override_payment_guard($1, 'Approved credit renewal')`, [cid]);

  // Owning agent renews nurseItem for 7 days -> starts 2026-11-15 (day after 2026-11-14) at ₹2400
  const [{ r: renewRes }] = await as(users.agent1, `select renew_service($1, $2::uuid[], 7) r`, [cid, [nurseItem]]);
  expect(renewRes.days).toBe(7);
  expect(renewRes.created_ids).toHaveLength(1);
  expect(Number(renewRes.total)).toBeGreaterThan(Number(initialTotal));

  const [newLine] = (await db.query(
    `select service_start_on::text start_on, service_end_on::text end_on, period_days, unit_price, line_total, partner_id, partner_offer_id
     from case_items where id = $1`,
    [renewRes.created_ids[0]]
  )).rows;
  expect(newLine.start_on).toBe('2026-11-15');
  expect(newLine.end_on).toBe('2026-11-21');
  expect(newLine.period_days).toBe(7);
  expect(Number(newLine.unit_price)).toBe(2400);
  expect(Number(newLine.line_total)).toBe(2400 * 7);
  expect(newLine.partner_id).toBe(prov.BMM);

  // Buying rate snapshot captured for the renewed line
  const [newCost] = (await db.query(`select buy_rate, source from case_item_costs where case_item_id = $1`, [renewRes.created_ids[0]])).rows;
  expect(Number(newCost.buy_rate)).toBe(1700);
  expect(newCost.source).toBe('renewal');

  // Reapplying the source expansion preserves an already captured renewal cost.
  await db.exec(readFileSync(join(dir, '20261127110000_renewal_cost_source.sql'), 'utf8'));
  const [reappliedCost] = (await db.query(`select buy_rate, source from case_item_costs where case_item_id = $1`, [renewRes.created_ids[0]])).rows;
  expect(reappliedCost).toEqual(newCost);

  // Existing BMM lead carried on ('accepted', never reset to 'new')
  const [bmmRefAfter] = (await db.query(`select status from case_referrals where id = $1`, [bmmRefBefore.id])).rows;
  expect(bmmRefAfter.status).toBe('accepted');

  // Renewal callbacks: 'renewing' returns open_case_id & notifies owner; 'not_renewing' schedules equipment pickup via returns step
  const [{ id: cbRenew }] = (await db.query(
    `insert into callbacks (workspace_id, number, patient_id, case_id, reason, due_at, assigned_to)
     values ($1, '+919820099111', $2, $3, 'renewal', now(), $4) returning id`,
    [ws, enq.patient_id, cid, users.agent1]
  )).rows;
  const [{ r: closeRenew }] = await as(users.agent1, `select callback_close($1, 'renewing', 'Extending 7 days') r`, [cbRenew]);
  expect(closeRenew.open_case_id).toBe(cid);

  // Seed an active partner deployment, then request pickup through the renewal callback.
  const depEqp = uid(200);
  await db.transaction(async (tx) => {
    await tx.query(`select set_config('app.provider_job', $1, true)`, [depEqp]);
    await tx.query(
      `insert into partner_deployments (id, workspace_id, case_id, referral_id, case_item_id, resource_type, status, portal_managed, return_required, scheduled_at)
       values ($1, $2, $3, $4, $5, 'equipment', 'active', true, false, now())`,
      [depEqp, ws, cid, bmmRefBefore.id, bmmEqpItem]
    );
  });

  const [{ id: cbStop }] = (await db.query(
    `insert into callbacks (workspace_id, number, patient_id, case_id, reason, due_at, assigned_to)
     values ($1, '+919820099111', $2, $3, 'renewal', now(), $4) returning id`,
    [ws, enq.patient_id, cid, users.agent1]
  )).rows;
  const [{ r: closeStop }] = await as(users.agent1, `select callback_close($1, 'not_renewing', 'Schedule pickup tomorrow') r`, [cbStop]);
  expect(closeStop.pickup_scheduled).toBe(1);

  const [depAfter] = (await db.query(`select return_required, pickup_requested_at from partner_deployments where id = $1`, [depEqp])).rows;
  expect(depAfter.return_required).toBe(true);
  expect(depAfter.pickup_requested_at).not.toBeNull();

  // Provider can now complete the return through existing update_provider_job('returned')
  await as(users.provBmm, `select update_provider_job($1, gen_random_uuid(), 1, 'returned', $2::jsonb)`, [
    depEqp,
    JSON.stringify({ confirmed_by: 'Meera Nair', handover_confirmed: true, note: 'Picked up concentrator' }),
  ]);
  const [depReturned] = (await db.query(`select status from partner_deployments where id = $1`, [depEqp])).rows;
  expect(depReturned.status).toBe('returned');

  // Role isolation checks: admin sees no patients/cases; BMM provider cannot see SM referrals
  expect(await as(users.admin, `select count(*)::int n from v_cases`)).toEqual([{ n: 0 }]);
  expect(await as(users.provBmm, `select count(*)::int n from case_referrals where provider_id = $1`, [prov.SM])).toEqual([{ n: 0 }]);
}, 60000);
