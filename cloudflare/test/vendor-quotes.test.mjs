// Multi-vendor quotation flow tests (vendor_offers, selection, quote gating, routing)
import { test, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('multi-vendor quotation flow: Phase 2 vendor selling prices', { timeout: 30000 }, async () => {
  const problems = [];
  let checks = 0;
  const ok = () => { checks++; };
  const fail = (m) => problems.push(m);
  const check = (cond, name, extra) => (cond ? ok(name) : fail(name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')));

  const db = new PGlite();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
  const provRows = (await db.query(`select code, id from providers`)).rows;
  const prov = Object.fromEntries(provRows.map((r) => [r.code, r.id]));

  const users = {
    agent: 'd1111111-1111-4111-8111-111111111111',
    coord: 'd2222222-2222-4222-8222-222222222222',
    sup: 'd3333333-3333-4333-8333-333333333333',
    admin: 'd6666666-6666-4666-8666-666666666666',
    bmm: 'd8888888-8888-4888-8888-888888888888',
    client: 'd5555555-5555-4555-8555-555555555555',
  };

  const roles = {
    agent: 'agent',
    coord: 'coordinator',
    sup: 'supervisor',
    admin: 'admin',
    bmm: 'provider',
    client: 'client_manager',
  };

  for (const [k, id] of Object.entries(users)) {
    await db.query(
      `insert into profiles(id, workspace_id, full_name, role, provider_id) values ($1,$2,$3,$4,$5)`,
      [id, ws, k.toUpperCase() + ' user', roles[k], k === 'bmm' ? prov.BMM : null]
    );
  }

  async function as(user, sql, params = []) {
    await db.exec('reset role');
    await db.query(
      `select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`,
      [users[user]]
    );
    await db.exec('set role caredesk_app');
    try {
      return await db.transaction(async (tx) => (await tx.query(sql, params)).rows);
    } finally {
      await db.exec('reset role');
    }
  }

  async function expectError(user, sql, params, match) {
    try {
      await as(user, sql, params);
      fail('expected error: ' + match);
    } catch (e) {
      if (e.message.includes(match)) {
        ok();
      } else {
        fail('blocked: ' + match + ' / got: ' + e.message.slice(0, 120));
      }
    }
  }

  const owner = async (sql, params = []) => (await db.query(sql, params)).rows;
  const [{ d: today }] = await owner(`select ws_today($1)::text d`, [ws]);
  const svcs = Object.fromEntries((await owner(`select code, id from services where workspace_id = $1`, [ws])).map((r) => [r.code, r.id]));

  const nurseSvcId = svcs['NURSE-12H'] || svcs['NURS-HOME'];
  check(Boolean(nurseSvcId), 'nursing service exists');
  check(Boolean(prov.BMM && prov.SM), 'both BMM and SM providers exist');

  // 1. Coordinator or supervisor can set a vendor offer
  const offerBmm1400 = (await as('coord', `
    select set_vendor_offer(jsonb_build_object(
      'provider_id', $1::uuid,
      'service_id', $2::uuid,
      'unit', 'shift',
      'price', 1400,
      'tax_basis', 'incl_gst',
      'variant', 'Day shift',
      'effective_from', $3::date
    )) as id
  `, [prov.BMM, nurseSvcId, today]))[0].id;
  check(Boolean(offerBmm1400), 'set_vendor_offer created BMM 1400 offer');

  // Second offer: SM for same service at 1500
  const offerSm1500 = (await as('sup', `
    select set_vendor_offer(jsonb_build_object(
      'provider_id', $1::uuid,
      'service_id', $2::uuid,
      'unit', 'shift',
      'price', 1500,
      'tax_basis', 'incl_gst',
      'variant', 'Day shift',
      'effective_from', $3::date
    )) as id
  `, [prov.SM, nurseSvcId, today]))[0].id;
  check(Boolean(offerSm1500), 'set_vendor_offer created SM 1500 offer');

  // 2. Client manager or unpermitted role cannot set vendor offer
  await expectError('client', `
    select set_vendor_offer(jsonb_build_object(
      'provider_id', $1::uuid,
      'service_id', $2::uuid,
      'price', 1600,
      'effective_from', $3::date
    ))
  `, [prov.SM, nurseSvcId, today], 'Not allowed for your role');

  // 3. vendor_offers_for returns active offers sorted by price asc (BMM 1400 then SM 1500)
  const offersList = (await as('agent', `
    select vendor_offers_for($1::uuid) as r
  `, [nurseSvcId]))[0].r;

  check(Array.isArray(offersList) && offersList.length >= 2, 'vendor_offers_for returned offers array', offersList);
  check(Number(offersList[0].price) === 1400 && offersList[0].provider_code === 'BMM', 'cheapest offer first is BMM 1400');
  check(Number(offersList[1].price) === 1500 && offersList[1].provider_code === 'SM', 'second offer is SM 1500');

  // 4. Provider login sees only its own offer in vendor_offers_for
  const bmmOffers = (await as('bmm', `
    select vendor_offers_for($1::uuid) as r
  `, [nurseSvcId]))[0].r;
  check(bmmOffers.length === 1 && bmmOffers[0].provider_code === 'BMM', 'provider sees only own offer in vendor_offers_for');

  // 5. Provider login querying vendor_offers table via RLS sees only its own rows
  const bmmRows = await as('bmm', `select id, provider_id, price from vendor_offers`);
  check(bmmRows.length === 1 && bmmRows[0].provider_id === prov.BMM, 'provider RLS isolates vendor_offers to own provider');

  // 6. Overlap protection: cannot insert overlapping active offer for same provider/service/unit/variant
  await expectError('sup', `
    insert into vendor_offers(workspace_id, provider_id, service_id, unit, price, variant, effective_from, status)
    values ($1, $2, $3, 'shift', 1450, 'Day shift', $4, 'active')
  `, [ws, prov.BMM, nurseSvcId, today], 'Overlapping vendor offers');

  // 7. Versioning: set a new offer from today + 7 closes previous offer on today + 7
  const futureDate = new Date(Date.parse(today + 'T00:00:00Z') + 7 * 86400e3).toISOString().slice(0, 10);
  const offerBmm1450 = (await as('coord', `
    select set_vendor_offer(jsonb_build_object(
      'provider_id', $1::uuid,
      'service_id', $2::uuid,
      'unit', 'shift',
      'price', 1450,
      'variant', 'Day shift',
      'effective_from', $3::date
    )) as id
  `, [prov.BMM, nurseSvcId, futureDate]))[0].id;
  check(Boolean(offerBmm1450), 'new offer created from future date');

  const oldOffer = (await owner(`select to_char(effective_to, 'YYYY-MM-DD') as effective_to from vendor_offers where id = $1`, [offerBmm1400]))[0];
  check(oldOffer.effective_to === futureDate, 'previous offer closed on future date', oldOffer);

  if (problems.length) {
    throw new Error(`${problems.length} checks failed:\n` + problems.join('\n'));
  }
});
