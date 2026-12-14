// Business dashboard (20261130170000_business_dashboard.sql): who may open it, who may switch it on, and its numbers.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('business dashboard: admin switch, role gate, Hinduja share and totals', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));

    const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
    const u = {
      agent: 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1',
      sup: 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2',
      hinduja: 'b3b3b3b3-b3b3-4b3b-8b3b-b3b3b3b3b3b3',
      admin: 'b4b4b4b4-b4b4-4b4b-8b4b-b4b4b4b4b4b4',
      boss: 'b5b5b5b5-b5b5-4b5b-8b5b-b5b5b5b5b5b5',
      inv: 'b6b6b6b6-b6b6-4b6b-8b6b-b6b6b6b6b6b6',
    };
    await db.query(
      `insert into profiles(id, workspace_id, full_name, role, active) values
        ($1,$7,'Agent B','agent',true), ($2,$7,'Supervisor B','supervisor',true), ($3,$7,'Hinduja Manager B','client_manager',true),
        ($4,$7,'Platform Admin B','admin',true), ($5,$7,'Administrator B','administrator',true), ($6,$7,'Coordinator B','coordinator',true)`,
      [u.agent, u.sup, u.hinduja, u.admin, u.boss, u.inv, ws]);

    async function as(user, sql, params = []) {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [u[user]]);
      await db.exec('set role caredesk_app');
      try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
    }
    async function refused(user, sql, params, match) {
      let err = null;
      try { await as(user, sql, params); } catch (e) { err = e; }
      expect(err, `${user} should be refused`).toBeTruthy();
      expect(err.message).toMatch(match);
    }
    const dash = async (user) => (await as(user, `select business_dashboard(null, null, null) d`))[0].d;

    // Nobody but an administrator sees it before the admin switches it on.
    await refused('sup', `select business_dashboard()`, [], /not enabled/);
    await refused('hinduja', `select business_dashboard()`, [], /not enabled/);
    await refused('admin', `select business_dashboard()`, [], /not enabled/);
    expect(await dash('boss')).toBeTruthy();

    // A login cannot switch itself on; the platform admin can.
    await refused('sup', `update profiles set business_dashboard = true where id = $1`, [u.sup], /Only the platform admin/);
    await as('admin', `update profiles set business_dashboard = true where id = any($1::uuid[])`, [[u.sup, u.hinduja, u.agent, u.inv]]);
    expect(await dash('sup')).toBeTruthy();
    expect(await dash('hinduja')).toBeTruthy();
    // The switch never opens it to roles outside the senior list.
    await refused('agent', `select business_dashboard()`, [], /not enabled/);
    await refused('inv', `select business_dashboard()`, [], /not enabled/);

    // Hinduja share: admin only, 0..100.
    await refused('sup', `select set_business_dashboard_share(20)`, [], /Only the platform admin/);
    await refused('admin', `select set_business_dashboard_share(120)`, [], /between 0 and 100/);

    // Data: one booked case (two lines, BMM rate costs one, the other on the 30% default share), one declined quote,
    // one payment to Hinduja's account.
    const svc = (await db.query(`select id, code, name, category, unit from services where workspace_id = $1 and active and price > 0 order by code limit 2`, [ws])).rows;
    const bmm = (await db.query(`select id from providers where workspace_id = $1 and code = 'BMM'`, [ws])).rows[0].id;
    const pat = (await db.query(`insert into patients(workspace_id, full_name) values ($1, 'Dash Patient') returning id`, [ws])).rows[0].id;
    const mk = async (extra) => (await db.query(
      `insert into cases(workspace_id, patient_id, source_channel, branch, ${Object.keys(extra).join(', ')})
       values ($1, $2, 'phone', 'Khar', ${Object.keys(extra).map((_, i) => `$${i + 3}`).join(', ')}) returning id`,
      [ws, pat, ...Object.values(extra)])).rows[0].id;
    const booked = await mk({ stage: 'pricing' });
    await mk({ stage: 'pricing', quote_response: 'declined', quote_decline_reason: 'price' });
    await mk({ stage: 'enquiry' });

    // GST basis confirmed on both services so the line snapshots carry it (a margin needs equal bases).
    await db.query(`update services set tax_basis = 'incl_gst' where id = any($1::uuid[])`, [svc.map((x) => x.id)]);
    const line = async (s, qty) => (await db.query(
      `insert into case_items(case_id, service_id, service_code, service_name, category, unit_price, qty, line_total, unit, price_tax_basis, priced_at)
       values ($1, $2, $3, $4, $5, 0, $6::int, 0, $7, 'incl_gst', now()) returning id`,
      [booked, s.id, s.code, s.name, s.category, qty, s.unit])).rows[0].id;
    const l1 = await line(svc[0], 2);
    const l2 = await line(svc[1], 1);
    await db.query(`delete from case_item_costs where case_item_id = any($1::uuid[])`, [[l1, l2]]);
    await db.query(`insert into case_item_costs(case_item_id, case_id, workspace_id, provider_id, unit, buy_rate, tax_basis, source)
                    select i.id, i.case_id, $3, $4, i.unit, 600, i.price_tax_basis, 'selected' from case_items i where i.id = $1 and i.case_id = $2`,
                    [l1, booked, ws, bmm]);
    await db.exec(`set app.rpc = 'on'`); // test set-up writes workflow fields directly
    await db.query(`update cases set stage = 'deployment', booking_confirmed_at = now(), subtotal = 2500, discount_amount = 0, total = 2500 where id = $1`, [booked]);
    await db.query(`insert into payments(workspace_id, case_id, amount, mode, destination_account) values ($1, $2, 1000, 'upi', 'HHC_HINDUJA')`, [ws, booked]);
    await db.query(`update cases set amount_collected = (select sum(amount) from payments where case_id = $1) where id = $1`, [booked]);
    await db.exec(`reset app.rpc`);

    // Expected values from the stored lines (the rate-card trigger sets the selling price; the case discount is 0).
    const lines = (await db.query(`select i.id, i.qty, i.line_total::numeric lt from case_items i where i.case_id = $1`, [booked])).rows;
    const lt = (id) => Number(lines.find((x) => x.id === id).lt);
    const m1 = lt(l1) - 2 * 600;                       // BMM rate
    const m2 = Math.round(lt(l2) * 30) / 100;          // no partner: SecondMedic default share of 30%
    const r2 = (x) => Math.round(x * 100) / 100;

    let d = await dash('hinduja');
    expect(d.cases).toMatchObject({ total: 3, stopped: 1, declined: 1, ongoing: 2 });
    expect(d.stop_reasons[0]).toMatchObject({ reason: 'price', n: 1 });
    expect(Number(d.margin.b2c_net_selling)).toBe(r2(lt(l1) + lt(l2)));
    expect(Number(d.margin.margin)).toBe(r2(m1 + m2));
    expect(d.margin.hinduja_margin).toBeNull();
    expect(Number(d.margin.sm_margin)).toBe(r2(m1 + m2));
    expect(Number(d.partners.find((v) => v.code === 'BMM').margin)).toBe(r2(m1));
    expect(Number(d.partners.find((v) => v.partner === 'Partner not chosen').margin)).toBe(r2(m2));
    expect(Number(d.collection.amount)).toBe(1000);
    expect(Number(d.collection.to_hinduja)).toBe(1000);
    expect(Number(d.outstanding.amount)).toBe(1500);
    expect(d.outstanding.ageing[0]).toMatchObject({ label: '0-30 days', n: 1 });
    expect(d.top_services.length).toBe(2);

    // With a 20% Hinduja share, each partner's margin splits 20 / 80.
    await as('admin', `select set_business_dashboard_share(20)`);
    d = await dash('sup');
    const h = r2(r2(m1 * 0.2) + r2(m2 * 0.2));
    expect(Number(d.margin.hinduja_margin)).toBe(h);
    expect(Number(d.margin.sm_margin)).toBe(r2(m1 + m2 - h));

    // Branch filter.
    d = (await as('boss', `select business_dashboard(null, null, 'Mahim') d`))[0].d;
    expect(d.cases.total).toBe(0);

    // Switching it off closes it again.
    await as('boss', `update profiles set business_dashboard = false where id = $1`, [u.hinduja]);
    await refused('hinduja', `select business_dashboard()`, [], /not enabled/);
  } finally {
    await db.close();
  }
});

test('business dashboard: completed / pending refunds, branch filter and record_refund guards', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));

    const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
    const u = {
      agent: 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1',
      sup: 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2',
      hinduja: 'b3b3b3b3-b3b3-4b3b-8b3b-b3b3b3b3b3b3',
      admin: 'b4b4b4b4-b4b4-4b4b-8b4b-b4b4b4b4b4b4',
      boss: 'b5b5b5b5-b5b5-4b5b-8b5b-b5b5b5b5b5b5',
      inv: 'b6b6b6b6-b6b6-4b6b-8b6b-b6b6b6b6b6b6',
    };
    await db.query(
      `insert into profiles(id, workspace_id, full_name, role, active) values
        ($1,$7,'Agent B','agent',true), ($2,$7,'Supervisor B','supervisor',true), ($3,$7,'Hinduja Manager B','client_manager',true),
        ($4,$7,'Platform Admin B','admin',true), ($5,$7,'Administrator B','administrator',true), ($6,$7,'Coordinator B','coordinator',true)`,
      [u.agent, u.sup, u.hinduja, u.admin, u.boss, u.inv, ws]);
    await as('admin', `update profiles set business_dashboard = true where id = $1`, [u.sup]);

    async function as(user, sql, params = []) {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [u[user]]);
      await db.exec('set role caredesk_app');
      try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
    }
    async function refused(user, sql, params, match) {
      let err = null;
      try { await as(user, sql, params); } catch (e) { err = e; }
      expect(err, `${user} should be refused`).toBeTruthy();
      expect(err.message).toMatch(match);
    }
    const dash = async (user) => (await as(user, `select business_dashboard(null, null, null) d`))[0].d;

    await db.exec(`set app.rpc = 'on'`); // test set-up writes workflow fields directly
    const pat = (await db.query(`insert into patients(workspace_id, full_name) values ($1, 'Refund Patient') returning id`, [ws])).rows[0].id;
    const mk = async (extra) => (await db.query(
      `insert into cases(workspace_id, patient_id, source_channel, branch, ${Object.keys(extra).join(', ')})
       values ($1, $2, 'phone', 'Khar', ${Object.keys(extra).map((_, i) => `$${i + 3}`).join(', ')}) returning id`,
      [ws, pat, ...Object.values(extra)])).rows[0].id;
    const collect = async (c, amount) => {
      await db.query(`insert into payments(workspace_id, case_id, amount, mode, destination_account) values ($1, $2, $3, 'upi', 'HHC_HINDUJA')`, [ws, c, amount]);
      await db.query(`update cases set amount_collected = (select sum(amount) from payments where case_id = $1) where id = $1`, [c]);
    };

    // 1. Cancelled, fully paid case (branch Mahim) → pending refund = full net collected
    const cancelled = await mk({ stage: 'payment', total: 2000, booking_confirmed_at: new Date() });
    await collect(cancelled, 2000);
    await db.query(`update cases set stage = 'cancelled', cancel_reason = 'Family changed their mind', branch = 'Mahim' where id = $1`, [cancelled]);

    // 2. Refund recorded in the period → completed refund
    const inPeriod = await mk({ stage: 'payment', total: 2000, booking_confirmed_at: new Date() });
    await collect(inPeriod, 2000);
    await as('agent', `select record_refund($1, 500, 'Patient downgraded the package', 'UPI-123')`, [inPeriod]);

    // 3. Refund recorded outside the period → not counted as completed
    const outPeriod = await mk({ stage: 'payment', total: 2000, booking_confirmed_at: new Date() });
    await collect(outPeriod, 2000);
    await db.query(`insert into payments(workspace_id, case_id, amount, mode, txn_ref, destination_account, collected_at) values ($1, $2, -300, 'refund', 'RFND-old', 'HHC_HINDUJA', now() - interval '40 days')`, [ws, outPeriod]);
    await db.query(`update cases set amount_collected = (select sum(amount) from payments where case_id = $1) where id = $1`, [outPeriod]);

    // 4. Overpaid case (not cancelled): net collected 1500 vs total 1000 → pending = 500 only
    const overpaid = await mk({ stage: 'payment', total: 1000, booking_confirmed_at: new Date() });
    await collect(overpaid, 1500);

    await db.exec(`reset app.rpc`);

    let d = await dash('sup');
    expect(Number(d.refunds.completed.cases)).toBe(1);
    expect(Number(d.refunds.completed.amount)).toBe(500);
    expect(Number(d.refunds.completed.list[0].amount)).toBe(500);
    expect(Number(d.refunds.pending.cases)).toBe(2);
    expect(Number(d.refunds.pending.amount)).toBe(2500);
    expect(Number(d.refunds.pending.list[0].due)).toBeGreaterThanOrEqual(Number(d.refunds.pending.list[1].due));

    // Branch filter: Mahim → only the cancelled case is pending; nothing completed
    d = (await as('boss', `select business_dashboard(null, null, 'Mahim') d`))[0].d;
    expect(Number(d.refunds.pending.cases)).toBe(1);
    expect(Number(d.refunds.pending.amount)).toBe(2000);
    expect(Number(d.refunds.completed.cases)).toBe(0);

    // record_refund guards: non-ops roles refused (client manager and platform admin; an administrator
    // passes is_ops just like for record_payment, so it is not refused here)
    await refused('hinduja', `select record_refund($1, 100, 'reason', null)`, [inPeriod], /Not allowed/);
    await refused('admin', `select record_refund($1, 100, 'reason', null)`, [inPeriod], /Not allowed/);
    // over-refund and zero refused
    await refused('agent', `select record_refund($1, 1600, 'reason', null)`, [inPeriod], /exceeds/);
    await refused('agent', `select record_refund($1, 0, 'reason', null)`, [inPeriod], /greater than zero/);
    // valid refund by an ops role works and raises the completed total
    const r = await as('agent', `select record_refund($1, 300, 'Second installment dropped', 'UPI-456')`, [inPeriod]);
    expect(r[0].record_refund).not.toBeNull();
    d = await dash('sup');
    expect(Number(d.refunds.completed.amount)).toBe(800);
    expect(Number(d.refunds.completed.cases)).toBe(1);

  } finally {
    await db.close();
  }
});
