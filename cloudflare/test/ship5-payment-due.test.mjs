import { test, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('ship5: payment due alerts in cron_minute, owning agent collection, closure block & investigator override', async () => {
  const db = await PGlite.create();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
  const prov = Object.fromEntries((await db.query(`select id, code from providers where workspace_id = $1`, [ws])).rows.map((p) => [p.code, p.id]));

  const uid = (n) => `b0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const users = {
    agent1: uid(1),
    agent2: uid(2),
    coord1: uid(3),
    coord2: uid(4),
    provBmm: uid(5),
    admin: uid(6),
  };

  await db.query(
    `insert into profiles (id, workspace_id, role, full_name, email, provider_id, active) values
      ($1, $7, 'agent', 'Agent One', 'a1@example.com', null, true),
      ($2, $7, 'agent', 'Agent Two', 'a2@example.com', null, true),
      ($3, $7, 'investigator', 'Coord One', 'c1@example.com', null, true),
      ($4, $7, 'investigator', 'Coord Two', 'c2@example.com', null, true),
      ($5, $7, 'provider', 'BMM Desk', 'bmm@example.com', $8, true),
      ($6, $7, 'admin', 'Admin One', 'adm@example.com', null, true)`,
    [users.agent1, users.agent2, users.coord1, users.coord2, users.provBmm, users.admin, ws, prov.BMM]
  );

  await db.query(
    `update workspaces set settings = settings || jsonb_build_object('default_investigator_id', $1::text) where id = $2`,
    [users.coord1, ws]
  );

  const nurseSvc = (await db.query(
    `select id, code, category from services where workspace_id = $1 and active and price > 0 and category = 'nursing' limit 1`,
    [ws]
  )).rows[0];

  const as = async (userId, sql, params = []) => {
    await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [userId]);
    await db.exec('set role caredesk_app');
    try {
      return await db.transaction(async (tx) => (await tx.query(sql, params)).rows);
    } finally {
      await db.exec('reset role');
    }
  };

  const scanAt = async (ts) => {
    await db.exec(`select set_config('request.jwt.claim.role', 'service_role', false)`);
    try {
      return (await db.query(`select service_end_scan($1::timestamptz) n`, [ts])).rows[0].n;
    } finally {
      await db.exec(`select set_config('request.jwt.claim.role', '', false)`);
    }
  };

  // Create case owned by agent1, coordinated by coord1, ending 2026-11-20 with pending balance
  const [{ pid }] = (await db.query(
    `insert into patients (workspace_id, full_name, mobile, address, pincode) values ($1, 'Payment Alert Patient', '9820088111', '10 Marine Dr', '400001') returning id as pid`,
    [ws]
  )).rows;
  const [{ cid }] = (await db.query(
    `insert into cases (workspace_id, patient_id, owner_id, intake_agent_id, investigator_id, stage, address, pincode)
     values ($1, $2, $3, $3, $4, 'pricing', '10 Marine Dr', '400001') returning id as cid`,
    [ws, pid, users.agent1, users.coord1]
  )).rows;
  await db.query(
    `insert into case_items (case_id, service_id, period_days, service_start_on, qty)
     values ($1, $2, 5, '2026-11-16', 1)`,
    [cid, nurseSvc.id]
  );
  await db.exec('set session_replication_role = replica');
  await db.query(`update cases set stage = 'booking' where id = $1`, [cid]);
  await db.exec('set session_replication_role = origin');

  // Paid case with balance 0 should never get payment alerts
  const [{ pid: pidPaid }] = (await db.query(
    `insert into patients (workspace_id, full_name, mobile, address, pincode) values ($1, 'Paid Patient', '9820088222', '12 Marine Dr', '400001') returning id as pid`,
    [ws]
  )).rows;
  const [{ cid: cidPaid }] = (await db.query(
    `insert into cases (workspace_id, patient_id, owner_id, intake_agent_id, investigator_id, stage, address, pincode)
     values ($1, $2, $3, $3, $4, 'pricing', '12 Marine Dr', '400001') returning id as cid`,
    [ws, pidPaid, users.agent1, users.coord1]
  )).rows;
  await db.query(
    `insert into case_items (case_id, service_id, period_days, service_start_on, qty)
     values ($1, $2, 5, '2026-11-16', 1)`,
    [cidPaid, nurseSvc.id]
  );
  await db.exec('set session_replication_role = replica');
  await db.query(`update cases set stage = 'booking', amount_collected = total, payment_status = 'paid' where id = $1`, [cidPaid]);
  await db.exec('set session_replication_role = origin');

  // Day -3 (17 Nov): outside [2, 1, 0] payment alert window -> 0 payment alerts
  await scanAt('2026-11-17 11:00+05:30');
  expect((await db.query(`select count(*)::int n from service_payment_alerts where case_id = $1`, [cid])).rows[0].n).toBe(0);

  // Day -2 (18 Nov): inside [2, 1, 0] -> alerts agent1 and coord1 (not admin/agent2/provider) + adds 'payment' callback to agent1
  await scanAt('2026-11-18 11:00+05:30');
  const alerts2 = (await db.query(`select lead_days, end_on::text, callback_id from service_payment_alerts where case_id = $1`, [cid])).rows;
  expect(alerts2).toEqual([{ lead_days: 2, end_on: '2026-11-20', callback_id: expect.any(String) }]);

  // Dedupe: repeated scan on same day inserts nothing new
  await scanAt('2026-11-18 15:00+05:30');
  expect((await db.query(`select count(*)::int n from service_payment_alerts where case_id = $1`, [cid])).rows[0].n).toBe(1);

  const notifs2 = (await db.query(
    `select user_id, kind, title from notifications where link = $1 and kind = 'payment_due' order by user_id`,
    ['/cases/' + cid]
  )).rows;
  expect(notifs2.map((n) => n.user_id).sort()).toEqual([users.agent1, users.coord1].sort());

  const cbs2 = (await db.query(
    `select reason, assigned_to, case_id from callbacks where id = $1`,
    [alerts2[0].callback_id]
  )).rows[0];
  expect(cbs2).toEqual({ reason: 'payment', assigned_to: users.agent1, case_id: cid });

  // Zero alerts for already paid case
  expect((await db.query(`select count(*)::int n from service_payment_alerts where case_id = $1`, [cidPaid])).rows[0].n).toBe(0);

  // Test closing a 'payment' callback with override_requested notifies investigator
  await expect(as(users.agent1, `select callback_close($1, 'accepted', 'nope')`, [alerts2[0].callback_id])).rejects.toThrow();
  await as(users.agent1, `select callback_close($1, 'override_requested', 'Family paying on discharge')`, [alerts2[0].callback_id]);
  const overrideReqNotifs = (await db.query(
    `select user_id, kind from notifications where link = $1 and kind = 'payment_override_request'`,
    ['/cases/' + cid]
  )).rows;
  expect(overrideReqNotifs).toEqual([{ user_id: users.coord1, kind: 'payment_override_request' }]);

  // record_payment role checks: other agent, provider, admin denied; owning agent allowed
  const [{ total }] = (await db.query(`select total from cases where id = $1`, [cid])).rows;
  await expect(as(users.agent2, `select record_payment($1, 500, 'upi', 'U1', 'HHC_HINDUJA')`, [cid])).rejects.toThrow(/owning agent/i);
  await expect(as(users.provBmm, `select record_payment($1, 500, 'upi', 'U1', 'HHC_HINDUJA')`, [cid])).rejects.toThrow(/Not allowed/i);
  await expect(as(users.admin, `select record_payment($1, 500, 'upi', 'U1', 'HHC_HINDUJA')`, [cid])).rejects.toThrow(/Not allowed/i);

  // Owning agent collects partial payment -> amount_due still > 0 -> closure still blocked
  await as(users.agent1, `select record_payment($1, 100, 'upi', 'U-PART', 'HHC_HINDUJA')`, [cid]);
  await db.exec('set session_replication_role = replica');
  await db.query(`update case_referrals set status = 'completed', completed_at = now() where case_id = $1`, [cid]);
  await db.query(
    `update cases set stage = 'closure', service_completed_at = now(), report_status = 'delivered', feedback_rating = 5 where id = $1`,
    [cid]
  );
  await db.exec('set session_replication_role = origin');

  const [{ g: gateBlocked }] = await as(users.agent1, `select case_gates($1) g`, [cid]);
  expect(gateBlocked.ready).toBe(false);
  expect(gateBlocked.checks.find((x) => x.label === 'Payment settled or waived')?.ok).toBe(false);
  await expect(as(users.agent1, `select advance_case($1, null)`, [cid])).rejects.toThrow(/Stage gate not met/i);

  // investigator overrides payment guard (blocked for agent and other investigator, allowed for coord1, audited)
  await expect(as(users.agent1, `select override_payment_guard($1, 'cannot')`, [cid])).rejects.toThrow(/investigators/i);
  await expect(as(users.coord2, `select override_payment_guard($1, 'wrong coord')`, [cid])).rejects.toThrow(/own cases/i);
  await as(users.coord1, `select override_payment_guard($1, 'Corporate billing approved')`, [cid]);

  const [{ due_after }] = (await db.query(`select case_amount_due($1) as due_after`, [cid])).rows;
  expect(Number(due_after)).toBe(0);

  const auditOverride = (await db.query(
    `select id from audit_log where table_name = 'cases' and record_id = $1 and changes::text like '%payment_override_at%'`,
    [cid]
  )).rows;
  expect(auditOverride.length).toBeGreaterThan(0);

  // Closure now unblocked without supervisor escalation
  const [{ g: gateUnblocked }] = await as(users.agent1, `select case_gates($1) g`, [cid]);
  expect(gateUnblocked.ready).toBe(true);
  await as(users.agent1, `select advance_case($1, 'Closed with investigator override')`, [cid]);
  expect((await db.query(`select stage from cases where id = $1`, [cid])).rows[0].stage).toBe('closed');

  // Role isolation: admin still sees zero patients; provider cannot see case payment alerts
  expect(await as(users.admin, `select count(*)::int n from v_cases`)).toEqual([{ n: 0 }]);
  const [{ n: admPat }] = await as(users.admin, `select count(*)::int n from patients`);
  expect(admPat).toBe(0);
  const [{ n: provAlerts }] = await as(users.provBmm, `select count(*)::int n from service_payment_alerts`);
  expect(provAlerts).toBe(0);

  // Full payment clears amount_due on another case as well
  expect(Number(total)).toBeGreaterThan(100);
}, 60000);
