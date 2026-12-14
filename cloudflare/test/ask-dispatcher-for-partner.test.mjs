// No fixed partner on the case screen: the agent sends the case to the Dispatcher (a service no partner offers, or to
// change one); only the Dispatcher allocates, and Submit to agent hands the case back (20261214130000).
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('a service without a partner offer sends the case to the Dispatcher', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const agent = 'a5a5a5a5-a5a5-4a5a-8a5a-a5a5a5a5a5a5', disp = 'd5d5d5d5-d5d5-4d5d-8d5d-d5d5d5d5d5d5';
    await db.query(`insert into profiles(id, workspace_id, full_name, role, active) values
      ($1, $3, 'Agent Partner', 'agent', true), ($2, $3, 'Dispatcher Partner', 'dispatcher', true)`, [agent, disp, ws]);
    const users = { agent, disp };
    async function as(user, sql, params = []) {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [users[user]]);
      await db.exec('set role caredesk_app');
      try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
    }

    const svc = (await db.query(`select id, name from services where workspace_id = $1 and active and price > 0 order by code limit 1`, [ws])).rows[0];
    const [{ create_enquiry: enq }] = await as('agent', `select create_enquiry($1::jsonb)`, [JSON.stringify({
      patient: { full_name: 'Partner Patient', mobile: '9855500022' }, caller_name: 'Self', caller_relation: 'self', consent: true,
      service_ids: [svc.id], service_location: 'home',
    })]);
    const cid = enq.case_id;
    const items = (await db.query(`select service_id, service_name, unit from case_items where case_id = $1 and not excluded`, [cid])).rows;
    await db.query(`update case_items set partner_offer_id = null, partner_id = null where case_id = $1`, [cid]);
    await db.query(`delete from partner_offers where service_id = any($1::uuid[])`, [items.map((i) => i.service_id)]);

    // a dispatcher does not send cases to themself; an agent does, and every dispatcher is told
    await expect(as('disp', `select ask_dispatcher_for_partner($1, null)`, [cid])).rejects.toThrow(/Not allowed/);
    const [{ ask_dispatcher_for_partner: r }] = await as('agent', `select ask_dispatcher_for_partner($1, 'Patient needs it tomorrow')`, [cid]);
    expect(r.missing).toContain(items[0].service_name);
    const [kase] = (await db.query(`select pending_with, pending_manual from cases where id = $1`, [cid])).rows;
    expect(kase).toEqual({ pending_with: 'dispatcher', pending_manual: true });
    // the case is held by the Dispatcher (the one active Dispatcher), not by the agent who sent it
    const disps = (await db.query(`select id from profiles where workspace_id = $1 and role = 'dispatcher' and active`, [ws])).rows;
    const [{ pending_with_user: holder }] = (await db.query(`select pending_with_user from cases where id = $1`, [cid])).rows;
    expect(holder).toBe(disps.length === 1 ? disp : null);
    const notes = (await db.query(`select role::text as role, user_id, title, body from notifications where kind = 'partner_needed'`)).rows;
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ role: 'dispatcher', user_id: null });
    expect(notes[0].body).toContain(items[0].service_name);
    expect(notes[0].body).toContain('Patient needs it tomorrow');

    // once a partner offers every service, the agent still cannot choose one: only the Dispatcher (or a supervisor)
    // allocates (20261214130000); the agent may ask the Dispatcher to check / change the partners
    const prov = (await db.query(`select id from providers where workspace_id = $1 and active order by code limit 1`, [ws])).rows[0].id;
    for (const i of items) {
      await db.query(`insert into partner_offers(workspace_id, provider_id, service_id, unit, price, effective_from, status)
        values ($1, $2, $3, $4, 500, current_date - 1, 'active')`, [ws, prov, i.service_id, i.unit]);
    }
    const lineIds = (await db.query(`select id from case_items where case_id = $1 and not excluded`, [cid])).rows.map((x) => x.id);
    await expect(as('agent', `select choose_custom_partner($1, $2, 650, 'Standard')`, [lineIds[0], prov])).rejects.toThrow(/Not allowed|Only the Dispatcher/);
    const [{ ask_dispatcher_for_partner: again }] = await as('agent', `select ask_dispatcher_for_partner($1, 'Family asked for another partner')`, [cid]);
    expect(again.missing).toContain(items[0].service_name); // an offer is not a chosen partner

    // nothing to submit while a service has no partner
    await expect(as('disp', `select dispatcher_submit_partners($1, null)`, [cid])).rejects.toThrow(/partner for every service/);
    await expect(as('agent', `select dispatcher_submit_partners($1, null)`, [cid])).rejects.toThrow(/Only the Dispatcher/);

    // the Dispatcher chooses a partner for every service: the case stays with the Dispatcher until Submit to agent
    for (const id of lineIds) await as('disp', `select choose_custom_partner($1, $2, 650, 'Standard')`, [id, prov]);
    const [still] = (await db.query(`select pending_with, pending_manual from cases where id = $1`, [cid])).rows;
    expect(still).toEqual({ pending_with: 'dispatcher', pending_manual: true });

    // Submit to agent: back to the step holder, the agent is told, the Dispatcher's notices are cleared
    const [{ dispatcher_submit_partners: sub }] = await as('disp', `select dispatcher_submit_partners($1, 'Partner confirmed by phone')`, [cid]);
    expect(sub.ok).toBe(true);
    const [back] = (await db.query(`select pending_with, pending_manual from cases where id = $1`, [cid])).rows;
    expect(back.pending_with).not.toBe('dispatcher');
    expect(back.pending_manual).toBe(false);
    const open = (await db.query(`select count(*)::int as n from notifications where kind = 'partner_needed' and read_at is null`)).rows[0].n;
    expect(open).toBe(0);
    const log = (await db.query(`select note from case_handoffs where case_id = $1 and note like 'Partners allocated%'`, [cid])).rows;
    expect(log).toHaveLength(1);
    expect(log[0].note).toContain('Partner confirmed by phone');
    const told = (await db.query(`select title from notifications where user_id = $1 and title like 'Partners allocated%'`, [agent])).rows;
    expect(told).toHaveLength(1);
  } finally {
    await db.close();
  }
});
