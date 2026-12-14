// Ship 3: the customer picks a fulfilment partner per line on the public quote page.
// The choice records partner_id / partner_offer_id but never changes the quoted total.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');
const PDF_B64 = Buffer.from('%PDF-1.4\n% terms\n%%EOF\n').toString('base64');
const newHash = () => createHash('sha256').update(randomBytes(32).toString('hex')).digest('hex');

test('customer picks a per-line partner; the quoted total is unchanged', { timeout: 180000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));

    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const uid = (n) => `82000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const users = { agent1: uid(1), coord1: uid(3), admin: uid(4) };
    await db.query(
      `insert into profiles (id, workspace_id, role, full_name, email, active) values
        ($1, $4, 'agent', 'Agent One', 'qv1@example.com', true),
        ($2, $4, 'coordinator', 'Coord One', 'qvc1@example.com', true),
        ($3, $4, 'admin', 'Platform Admin', 'qvad@example.com', true)`,
      [users.agent1, users.coord1, users.admin, ws]);

    const svc = (await db.query(`select id, unit from services where workspace_id = $1 and active and price > 0 order by code limit 1`, [ws])).rows[0];
    let provs = (await db.query(`select id, code from providers where workspace_id = $1 and active order by code limit 2`, [ws])).rows;
    if (provs.length < 2) {
      await db.query(`insert into providers (workspace_id, code, name, active) values ($1, 'QAV', 'QA Partner', true) on conflict (workspace_id, code) do nothing`, [ws]);
      provs = (await db.query(`select id, code from providers where workspace_id = $1 and active order by code limit 2`, [ws])).rows;
    }
    expect(provs.length).toBeGreaterThanOrEqual(2);
    const [provA, provB] = provs;
    const tplMail = (await db.query(`select id from templates where code = 'T-12' and workspace_id = $1`, [ws])).rows[0];

    async function as(who, sql, params = []) {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [users[who]]);
      await db.exec('set role caredesk_app');
      try { return await db.transaction(async (tx) => (await tx.query(sql, params)).rows); } finally { await db.exec('reset role'); }
    }
    async function system(sql, params = []) {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', '', false), set_config('request.jwt.claim.role', 'service_role', false)`);
      try { return await db.transaction(async (tx) => (await tx.query(sql, params)).rows); }
      finally { await db.query(`select set_config('request.jwt.claim.role', '', false)`); }
    }

    // Two active partner offers for the same service/unit (different providers).
    const istDate = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
    const mkOffer = (provId, price) => as('coord1', `select set_partner_offer($1::jsonb) as id`, [JSON.stringify({
      provider_id: provId, service_id: svc.id, unit: svc.unit, price, effective_from: istDate,
    })]).then((r) => r[0].id);
    const offerA = await mkOffer(provA.id, 1000);
    const offerB = await mkOffer(provB.id, 1500);
    expect(offerA).toBeTruthy();
    expect(offerB).toBeTruthy();

    // A quoted case in Pricing with a sent quote + terms.
    const [{ res: enq }] = await as('agent1', `select create_enquiry($1::jsonb) as res`, [JSON.stringify({
      patient: { full_name: 'Patient QV', mobile: '9820300009', address: '1 Test Road', pincode: '400050' },
      caller_name: 'Caller QV', caller_mobile: '9820300009', service_location: 'home', consent: true,
      service_ids: [svc.id], service_days: { [svc.id]: 5 },
    })]);
    const cid = enq.case_id;
    await as('coord1', `select coordinator_complete_review($1, $2::jsonb)`, [cid, JSON.stringify({ outcome: 'confirm_service' })]);
    await as('agent1', `select advance_case($1, null)`, [cid]);
    await db.query(`insert into case_referrals(workspace_id, case_id, provider_id, categories, status, auto, created_by) values ($1, $2, $3, '{"nursing"}', 'new', true, $4) on conflict (case_id, provider_id) do nothing`, [ws, cid, provA.id, users.agent1]);
    const itemId = (await db.query(`select id from case_items where case_id = $1 and not excluded order by created_at limit 1`, [cid])).rows[0].id;
    await as('agent1', `select choose_item_partner($1, $2)`, [itemId, offerA]);
    await as('admin', `select upload_terms_document('QV Terms', 'qv.pdf', $1)`, [PDF_B64]);

    const hash = newHash();
    await as('agent1', `select send_quote($1, $2), quote_terms_issue($1, $3, 'email')`, [cid, tplMail.id, hash]);
    const [before] = (await db.query(`select total, subtotal from cases where id = $1`, [cid])).rows;
    const [lineBefore] = (await db.query(`select line_total, partner_id from case_items where id = $1`, [itemId])).rows;
    expect(lineBefore.partner_id).toBe(provA.id);

    // Open: the line offers both partners.
    const [{ r: opened }] = await system(`select quote_terms_open($1) as r`, [hash]);
    const line = opened.items.find((it) => it.id === itemId);
    expect(line.options.length).toBeGreaterThanOrEqual(2);
    expect(line.options.some((o) => o.offer_id === offerB)).toBe(true);

    // Accept and pick partner B for the line.
    const [{ r: ok }] = await system(
      `select quote_terms_respond($1,'accepted','Ravi Kumar','Son',null,null,$2::jsonb) as r`,
      [hash, JSON.stringify([{ item_id: itemId, offer_id: offerB }])]);
    expect(ok).toMatchObject({ ok: true, status: 'accepted', needs_review: false });

    // The partner changed, the quoted money did not.
    const [lineAfter] = (await db.query(`select line_total, partner_id, partner_offer_id from case_items where id = $1`, [itemId])).rows;
    expect(lineAfter.partner_id).toBe(provB.id);
    expect(lineAfter.partner_offer_id).toBe(offerB);
    expect(lineAfter.line_total).toBe(lineBefore.line_total);
    const [after] = (await db.query(`select total, subtotal, stage from cases where id = $1`, [cid])).rows;
    expect(after.total).toBe(before.total);
    expect(after.subtotal).toBe(before.subtotal);
    expect(after.stage).toBe('booking');
  } finally {
    await db.close();
  }
});