// Every partner with a buying rate for a service is in the partner comparison, quoted at the Hinduja rate-card price (the
// buying rate stays SecondMedic's cost); the coordinator can choose it, so the case does not need the Dispatcher.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('partners with a buying rate are listed at the rate-card price and the coordinator chooses one', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const agent = 'a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7', coord = 'c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7', tele = 'e7e7e7e7-e7e7-4e7e-8e7e-e7e7e7e7e7e7', disp = 'd7d7d7d7-d7d7-4d7d-8d7d-d7d7d7d7d7d7';
    await db.query(`update profiles set active = false where workspace_id = $1 and role = 'coordinator'`, [ws]);
    await db.query(`insert into profiles(id, workspace_id, full_name, role, active) values
      ($1, $4, 'Agent Rate', 'agent', true), ($2, $4, 'Coord Rate', 'coordinator', true), ($3, $4, 'Tele Rate', 'telecaller', true), ($5, $4, 'Disp Rate', 'dispatcher', true)`, [agent, coord, tele, ws, disp]);
    const users = { agent, coord, tele, disp };
    async function as(user, sql, params = []) {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [users[user]]);
      await db.exec('set role caredesk_app');
      try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
    }

    const svc = (await db.query(`select id, unit, price from services where workspace_id = $1 and active and price > 0
      and category in ('eldercare','nursing') order by code limit 1`, [ws])).rows[0];
    const [nishant, sagar] = (await db.query(`insert into providers(workspace_id, code, name, active) values
      ($1, 'NISHANT', 'Nishant Care', true), ($1, 'SAGAR', 'Sagar Enterprise', true) returning id`, [ws])).rows.map((r) => r.id);
    await db.query(`delete from partner_offers where service_id = $1`, [svc.id]);
    await db.query(`delete from provider_rates where service_id = $1`, [svc.id]);
    await db.query(`insert into provider_rates(workspace_id, provider_id, service_id, unit, rate, tax_basis, effective_from, status) values
      ($1, $2, $4, $5, 790, 'incl_gst', ws_today($1) - 1, 'valid'), ($1, $3, $4, $5, 810, 'incl_gst', ws_today($1) - 1, 'valid')`,
      [ws, nishant, sagar, svc.id, svc.unit]);

    const [{ create_enquiry: enq }] = await as('agent', `select create_enquiry($1::jsonb)`, [JSON.stringify({
      patient: { full_name: 'Rate Patient', mobile: '9855500044' }, caller_name: 'Self', caller_relation: 'self', consent: true,
      service_ids: [svc.id], service_location: 'home',
    })]);
    const cid = enq.case_id;
    await db.query(`update cases set coordinator_id = $2 where id = $1`, [cid, coord]);

    // both partners listed, at the rate-card price; their buying rates are not in the answer
    const [{ case_partner_matrix: m }] = await as('coord', `select case_partner_matrix($1)`, [cid]);
    const offers = m.lines[0].offers;
    expect(offers.map((o) => o.provider_code).sort()).toEqual(['NISHANT', 'SAGAR']);
    for (const o of offers) expect(o).toMatchObject({ rate_card: true, offer_id: null, price: Number(svc.price), serves_area: true });
    // random ids can contain those digits: look at everything else
    expect(JSON.stringify(m).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '')).not.toMatch(/790|810/);

    // only the Dispatcher (or a supervisor) chooses (20261214130000): not a telecaller, coordinator or agent
    const item = m.lines[0].item_id;
    await expect(as('tele', `select choose_item_rate_partner($1, $2)`, [item, nishant])).rejects.toThrow(/Only the Dispatcher or a supervisor/);
    await expect(as('coord', `select choose_item_rate_partner($1, $2)`, [item, nishant])).rejects.toThrow(/Only the Dispatcher or a supervisor/);
    await as('disp', `select choose_item_rate_partner($1, $2)`, [item, nishant]);
    const [line] = (await db.query(`select partner_id, unit_price, partner_offer_id from case_items where id = $1`, [item])).rows;
    expect(line.partner_id).toBe(nishant);
    expect(Number(line.unit_price)).toBe(Number(svc.price));
    const [offer] = (await db.query(`select price, provider_id from partner_offers where id = $1`, [line.partner_offer_id])).rows;
    expect(offer).toMatchObject({ provider_id: nishant });
    expect(Number(offer.price)).toBe(Number(svc.price));
    // the buying rate is the booking cost (margin = rate-card price - 790)
    const [cost] = (await db.query(`select buy_rate from case_item_costs where case_item_id = $1`, [item])).rows;
    expect(Number(cost.buy_rate)).toBe(790);

    // the matrix now shows Nishant as a chosen offer, Sagar still at the rate-card price; switching again works
    const [{ case_partner_matrix: m2 }] = await as('coord', `select case_partner_matrix($1)`, [cid]);
    expect(m2.lines[0].offers.find((o) => o.provider_code === 'NISHANT')).toMatchObject({ is_chosen: true, rate_card: false });
    await as('disp', `select choose_item_rate_partner($1, $2)`, [item, sagar]);
    expect((await db.query(`select partner_id from case_items where id = $1`, [item])).rows[0].partner_id).toBe(sagar);
  } finally {
    await db.close();
  }
});
