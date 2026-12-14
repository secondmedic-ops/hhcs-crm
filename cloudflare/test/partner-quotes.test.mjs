// Multi-partner quotation flow tests (partner_offers, selection, quote gating, routing)
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('multi-partner quotation flow: Phase 2 partner selling prices', { timeout: 120_000 }, async () => {
  const problems = [];
  let checks = 0;
  const ok = () => { checks++; };
  const fail = (m) => problems.push(m);
  const check = (cond, name, extra) => (cond ? ok(name) : fail(name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')));

  const db = await createTestDb();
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
    bmm: 'field_staff',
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

  // 1. coordinator or supervisor can set a partner offer
  const offerBmm1400 = (await as('coord', `
    select set_partner_offer(jsonb_build_object(
      'provider_id', $1::uuid,
      'service_id', $2::uuid,
      'unit', 'shift',
      'price', 1400,
      'tax_basis', 'incl_gst',
      'variant', 'Day shift',
      'effective_from', $3::date
    )) as id
  `, [prov.BMM, nurseSvcId, today]))[0].id;
  check(Boolean(offerBmm1400), 'set_partner_offer created BMM 1400 offer');

  // Second offer: SM for same service at 1500
  const offerSm1500 = (await as('sup', `
    select set_partner_offer(jsonb_build_object(
      'provider_id', $1::uuid,
      'service_id', $2::uuid,
      'unit', 'shift',
      'price', 1500,
      'tax_basis', 'incl_gst',
      'variant', 'Day shift',
      'effective_from', $3::date
    )) as id
  `, [prov.SM, nurseSvcId, today]))[0].id;
  check(Boolean(offerSm1500), 'set_partner_offer created SM 1500 offer');

  // 2. Client manager or unpermitted role cannot set partner offer
  await expectError('client', `
    select set_partner_offer(jsonb_build_object(
      'provider_id', $1::uuid,
      'service_id', $2::uuid,
      'price', 1600,
      'effective_from', $3::date
    ))
  `, [prov.SM, nurseSvcId, today], 'Not allowed for your role');

  // 3. partner_offers_for returns active offers sorted by price asc (BMM 1400 then SM 1500)
  const offersList = (await as('agent', `
    select partner_offers_for($1::uuid) as r
  `, [nurseSvcId]))[0].r;

  check(Array.isArray(offersList) && offersList.length >= 2, 'partner_offers_for returned offers array', offersList);
  check(Number(offersList[0].price) === 1400 && offersList[0].provider_code === 'BMM', 'cheapest offer first is BMM 1400');
  check(Number(offersList[1].price) === 1500 && offersList[1].provider_code === 'SM', 'second offer is SM 1500');

  // 4. Provider login sees only its own offer in partner_offers_for
  const bmmOffers = (await as('bmm', `
    select partner_offers_for($1::uuid) as r
  `, [nurseSvcId]))[0].r;
  check(bmmOffers.length === 1 && bmmOffers[0].provider_code === 'BMM', 'provider sees only own offer in partner_offers_for');

  // 5. Provider login querying partner_offers table via RLS sees only its own rows
  const bmmRows = await as('bmm', `select id, provider_id, price from partner_offers`);
  check(bmmRows.length === 1 && bmmRows[0].provider_id === prov.BMM, 'provider RLS isolates partner_offers to own provider');

  // 6. Overlap protection: cannot insert overlapping active offer for same provider/service/unit/variant
  await expectError('sup', `
    insert into partner_offers(workspace_id, provider_id, service_id, unit, price, variant, effective_from, status)
    values ($1, $2, $3, 'shift', 1450, 'Day shift', $4, 'active')
  `, [ws, prov.BMM, nurseSvcId, today], 'Overlapping partner offers');

  // 7. Versioning: set a new offer from today + 7 closes previous offer on today + 7
  const futureDate = new Date(Date.parse(today + 'T00:00:00Z') + 7 * 86400e3).toISOString().slice(0, 10);
  const offerBmm1450 = (await as('coord', `
    select set_partner_offer(jsonb_build_object(
      'provider_id', $1::uuid,
      'service_id', $2::uuid,
      'unit', 'shift',
      'price', 1450,
      'variant', 'Day shift',
      'effective_from', $3::date
    )) as id
  `, [prov.BMM, nurseSvcId, futureDate]))[0].id;
  check(Boolean(offerBmm1450), 'new offer created from future date');

  const oldOffer = (await owner(`select to_char(effective_to, 'YYYY-MM-DD') as effective_to from partner_offers where id = $1`, [offerBmm1400]))[0];
  check(oldOffer.effective_to === futureDate, 'previous offer closed on future date', oldOffer);

  if (problems.length) {
    throw new Error(`${problems.length} checks failed:\n` + problems.join('\n'));
  }
});

test('multi-partner quotation flow: Phase 3 partner selection & quote gate', { timeout: 120_000 }, async () => {
  const problems = [];
  let checks = 0;
  const ok = () => { checks++; };
  const fail = (m) => problems.push(m);
  const check = (cond, name, extra) => (cond ? ok(name) : fail(name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')));

  const db = await createTestDb();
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
    disp: 'd7777777-7777-4777-8777-777777777777',
  };

  const roles = {
    agent: 'agent',
    coord: 'coordinator',
    sup: 'supervisor',
    admin: 'admin',
    bmm: 'field_staff',
    disp: 'dispatcher',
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
  const svcs = Object.fromEntries((await owner(`select code, id, price, unit from services where workspace_id = $1`, [ws])).map((r) => [r.code, r]));

  const nurseSvc = svcs['NURSE-12H'] || svcs['NURS-HOME'];
  const bedSvc = svcs['BED-HOSP'] || svcs['BED-ICU'] || svcs['BED-MANUAL'];
  check(Boolean(nurseSvc && bedSvc), 'nurse and bed services exist');

  // Create partner offers for BMM and SM
  const offerBmmNurse = (await as('coord', `
    select set_partner_offer(jsonb_build_object(
      'provider_id', $1::uuid,
      'service_id', $2::uuid,
      'unit', $3::text,
      'price', 1400,
      'effective_from', $4::date
    )) as id
  `, [prov.BMM, nurseSvc.id, nurseSvc.unit || 'day', today]))[0].id;

  const offerSmNurse = (await as('coord', `
    select set_partner_offer(jsonb_build_object(
      'provider_id', $1::uuid,
      'service_id', $2::uuid,
      'unit', $3::text,
      'price', 1500,
      'effective_from', $4::date
    )) as id
  `, [prov.SM, nurseSvc.id, nurseSvc.unit || 'day', today]))[0].id;

  const offerBmmBed = (await as('coord', `
    select set_partner_offer(jsonb_build_object(
      'provider_id', $1::uuid,
      'service_id', $2::uuid,
      'unit', $3::text,
      'price', 400,
      'effective_from', $4::date
    )) as id
  `, [prov.BMM, bedSvc.id, bedSvc.unit || 'day', today]))[0].id;

  const offerSmBed = (await as('coord', `
    select set_partner_offer(jsonb_build_object(
      'provider_id', $1::uuid,
      'service_id', $2::uuid,
      'unit', $3::text,
      'price', 450,
      'effective_from', $4::date
    )) as id
  `, [prov.SM, bedSvc.id, bedSvc.unit || 'day', today]))[0].id;

  // Create an enquiry case with both items
  const caseRes = (await as('agent', `
    select create_enquiry(jsonb_build_object(
      'patient', jsonb_build_object('full_name', 'Ramesh Patel', 'mobile', '9876543210', 'gender', 'male', 'age', 65, 'address', 'Test Address', 'pincode', '400058'),
      'expected_discharge_on', '2026-12-31',
      'items', jsonb_build_array(
        jsonb_build_object('service_id', $1::uuid, 'qty', 10),
        jsonb_build_object('service_id', $2::uuid, 'qty', 10)
      )
    )) as r
  `, [nurseSvc.id, bedSvc.id]))[0].r;

  const caseId = caseRes.case_id;
  check(Boolean(caseId), 'case created');

  const itemsBefore = await as('agent', `select id, service_id, unit_price, line_total, partner_id from case_items where case_id = $1 order by created_at`, [caseId]);
  check(itemsBefore.length === 2, '2 case items created');
  check(itemsBefore[0].partner_id == null && itemsBefore[1].partner_id == null, 'items start with no partner');

  // Advance case to pricing stage using rpc_on and set coordinator_id
  await owner(`
    do $$ begin
      perform rpc_on();
      update cases set stage = 'pricing', quote_status = 'approved', coordinator_id = '${users.coord}' where id = '${caseId}';
    end $$;
  `);

  // Fetch approved template
  const tplId = (await owner(`select id from templates where kind = 'whatsapp' and status = 'approved' limit 1`))[0]?.id;
  check(Boolean(tplId), 'quote template found');

  // 1. send_quote blocked because items have no partner
  await expectError('agent', `
    select send_quote($1::uuid, $2::uuid)
  `, [caseId, tplId], 'Choose a partner for every service before sending the quotation');

  // 2. case_partner_matrix inspection
  const matrix = (await as('agent', `select case_partner_matrix($1::uuid) as r`, [caseId]))[0].r;
  check(matrix.all_chosen === false, 'matrix shows all_chosen false');
  check(matrix.lines.length === 2, 'matrix lists 2 lines');
  check(matrix.partner_packages.length === 2, 'matrix lists both BMM and SM packages');
  check(matrix.cheapest_total > 0, 'cheapest_total is computed', matrix.cheapest_total);

  // 3. Choose partner for line 1 (nurse: BMM @ 1400): the Dispatcher allocates, the agent may not (20261214130000)
  const item1Id = itemsBefore[0].id;
  await expectError('agent', `select choose_item_partner($1::uuid, $2::uuid)`, [item1Id, offerBmmNurse], 'Only the Dispatcher or a supervisor');
  await as('disp', `select choose_item_partner($1::uuid, $2::uuid)`, [item1Id, offerBmmNurse]);

  const item1After = (await as('agent', `select unit_price, partner_price, partner_id, line_total from case_items where id = $1`, [item1Id]))[0];
  check(Number(item1After.partner_price) === 1400, 'item 1 partner_price set to 1400');
  check(Number(item1After.unit_price) === 1400, 'item 1 unit_price re-priced to 1400');
  check(item1After.partner_id === prov.BMM, 'item 1 partner_id set to BMM');

  // send_quote still blocked because line 2 has no partner
  await expectError('agent', `
    select send_quote($1::uuid, $2::uuid)
  `, [caseId, tplId], 'Choose a partner for every service before sending the quotation');

  // 4. Choose partner for line 2 (bed: SM @ 450)
  const item2Id = itemsBefore[1].id;
  await as('disp', `select choose_item_partner($1::uuid, $2::uuid)`, [item2Id, offerSmBed]);

  const matrixAfter = (await as('agent', `select case_partner_matrix($1::uuid) as r`, [caseId]))[0].r;
  check(matrixAfter.all_chosen === true, 'matrix shows all_chosen true once all lines have partners');

  // 5. send_quote now succeeds!
  const quoteResult = (await as('agent', `select send_quote($1::uuid, $2::uuid) as r`, [caseId, tplId]))[0].r;
  check(Boolean(quoteResult?.text), 'send_quote succeeded and generated text');

  const caseAfterSend = (await owner(`select quote_status from cases where id = $1`, [caseId]))[0];
  check(caseAfterSend.quote_status === 'sent', 'case quote_status set to sent');

  // 6. Stage gate: once agreed / booked, changing partner requires supervisor with a reason
  await owner(`
    do $$ begin
      perform rpc_on();
      update cases set stage = 'booking' where id = '${caseId}';
    end $$;
  `);

  await expectError('disp', `
    select choose_item_partner($1::uuid, $2::uuid)
  `, [item1Id, offerSmNurse], 'Prices on this booking are agreed: only a supervisor can amend the partner');

  await expectError('agent', `
    select choose_item_partner($1::uuid, $2::uuid)
  `, [item1Id, offerSmNurse], 'Only the Dispatcher or a supervisor');

  await expectError('sup', `
    select choose_item_partner($1::uuid, $2::uuid, 'bad')
  `, [item1Id, offerSmNurse], 'Give a reason for amending the partner');

  await as('sup', `
    select choose_item_partner($1::uuid, $2::uuid, 'Switched to SecondMedic nurse on patient request')
  `, [item1Id, offerSmNurse]);

  const item1Switched = (await as('agent', `select partner_id, partner_price from case_items where id = $1`, [item1Id]))[0];
  check(item1Switched.partner_id === prov.SM && Number(item1Switched.partner_price) === 1500, 'supervisor amendment switched partner to SM 1500');

  // 7. Clear partner restores rate card price
  await as('sup', `select clear_item_partner($1::uuid, 'Cleared partner on supervisor order')`, [item1Id]);
  const item1Cleared = (await as('agent', `select partner_id, partner_price, unit_price from case_items where id = $1`, [item1Id]))[0];
  check(item1Cleared.partner_id == null && item1Cleared.partner_price == null, 'partner cleared');
  check(Number(item1Cleared.unit_price) === Number(nurseSvc.price), 'unit_price restored to service rate card price');

  if (problems.length) {
    throw new Error(`${problems.length} checks failed:\n` + problems.join('\n'));
  }
});

test('multi-partner quotation flow: Phase 4 raise to chosen partners and provider RLS', { timeout: 120_000 }, async () => {
  const problems = [];
  let checks = 0;
  const ok = () => { checks++; };
  const fail = (m) => problems.push(m);
  const check = (cond, name, extra) => (cond ? ok(name) : fail(name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')));

  const db = await createTestDb();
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
    bmm: 'd8888888-8888-4888-8888-888888888888',
    sm_prov: 'd9999999-9999-4999-8999-999999999999',
    disp: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  };

  const roles = {
    agent: 'agent',
    coord: 'coordinator',
    sup: 'supervisor',
    bmm: 'field_staff',
    sm_prov: 'field_staff',
    disp: 'dispatcher',
  };

  for (const [k, id] of Object.entries(users)) {
    await db.query(
      `insert into profiles(id, workspace_id, full_name, role, provider_id) values ($1,$2,$3,$4,$5)`,
      [id, ws, k.toUpperCase() + ' user', roles[k], k === 'bmm' ? prov.BMM : k === 'sm_prov' ? prov.SM : null]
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

  const owner = async (sql, params = []) => (await db.query(sql, params)).rows;
  const [{ d: today }] = await owner(`select ws_today($1)::text d`, [ws]);
  const svcs = Object.fromEntries((await owner(`select code, id, price, unit, category from services where workspace_id = $1`, [ws])).map((r) => [r.code, r]));

  const nurseSvc = svcs['NURSE-12H'] || svcs['NURS-HOME'];
  const bedSvc = svcs['BED-HOSP'] || svcs['BED-ICU'] || svcs['BED-MANUAL'];
  check(Boolean(nurseSvc && bedSvc), 'nurse and bed services exist');

  // Partner offers: BMM for nurse, SM for bed
  const offerBmmNurse = (await as('coord', `
    select set_partner_offer(jsonb_build_object(
      'provider_id', $1::uuid,
      'service_id', $2::uuid,
      'unit', $3::text,
      'price', 1400,
      'effective_from', $4::date
    )) as id
  `, [prov.BMM, nurseSvc.id, nurseSvc.unit || 'day', today]))[0].id;

  const offerSmBed = (await as('coord', `
    select set_partner_offer(jsonb_build_object(
      'provider_id', $1::uuid,
      'service_id', $2::uuid,
      'unit', $3::text,
      'price', 450,
      'effective_from', $4::date
    )) as id
  `, [prov.SM, bedSvc.id, bedSvc.unit || 'day', today]))[0].id;

  // 1. Create an enquiry case with both items
  const caseRes = (await as('agent', `
    select create_enquiry(jsonb_build_object(
      'patient', jsonb_build_object('full_name', 'Sunil Sharma', 'mobile', '9811122233', 'gender', 'male', 'age', 55),
      'expected_discharge_on', '2026-12-31',
      'items', jsonb_build_array(
        jsonb_build_object('service_id', $1::uuid, 'qty', 7),
        jsonb_build_object('service_id', $2::uuid, 'qty', 7)
      )
    )) as r
  `, [nurseSvc.id, bedSvc.id]))[0].r;

  const caseId = caseRes.case_id;
  check(Boolean(caseId), 'case created');

  const items = await as('agent', `select id, service_id, category from case_items where case_id = $1 order by created_at`, [caseId]);
  check(items.length === 2, '2 case items created');
  const nurseItem = items.find((i) => i.service_id === nurseSvc.id);
  const bedItem = items.find((i) => i.service_id === bedSvc.id);

  // 2. Choose partners: nurse -> BMM, bed -> SM
  await as('disp', `select choose_item_partner($1::uuid, $2::uuid)`, [nurseItem.id, offerBmmNurse]);
  await as('disp', `select choose_item_partner($1::uuid, $2::uuid)`, [bedItem.id, offerSmBed]);

  // 3. Move case to booking -> routes case to each partner
  await owner(`
    do $$ begin
      perform rpc_on();
      update cases set stage = 'booking', coordinator_id = '${users.coord}' where id = '${caseId}';
    end $$;
  `);

  // Explicitly call route_case or let trigger handle it
  await owner(`select route_case($1::uuid)`, [caseId]);

  // 4. Verify 2 distinct referrals created: 1 for BMM (nursing), 1 for SM (beds)
  const allRefs = await owner(`
    select cr.id, cr.provider_id, p.code as provider_code, cr.status, cr.categories
    from case_referrals cr
    join providers p on p.id = cr.provider_id
    where cr.case_id = $1 and cr.status <> 'cancelled'
    order by p.code
  `, [caseId]);

  check(allRefs.length === 2, 'exactly two active referrals created', allRefs.length);
  const bmmRef = allRefs.find((r) => r.provider_code === 'BMM');
  const smRef = allRefs.find((r) => r.provider_code === 'SM');
  check(Boolean(bmmRef), 'referral created for BMM');
  check(Boolean(smRef), 'referral created for SM');
  check(bmmRef?.categories?.includes(nurseItem.category) && !bmmRef?.categories?.includes(bedItem.category),
    'BMM referral has nursing category only', bmmRef?.categories);
  check(smRef?.categories?.includes(bedItem.category) && !smRef?.categories?.includes(nurseItem.category),
    'SM referral has beds category only', smRef?.categories);

  // 5. Test Provider RLS Visibility:
  // Login as BMM: can see only nurseItem, NOT bedItem
  const bmmItems = await as('bmm', `select id, service_name, unit_price, line_total, partner_id from case_items where case_id = $1`, [caseId]);
  check(bmmItems.length === 1, 'BMM provider sees exactly 1 item', bmmItems.length);
  check(bmmItems[0]?.id === nurseItem.id, 'BMM sees nurse item only');
  check(Number(bmmItems[0]?.unit_price) === 1400, 'BMM sees its own selling price 1400');

  const bmmPortal = await as('bmm', `select provider_portal() as r`);
  check(bmmPortal[0].r.leads.length === 1 && bmmPortal[0].r.leads[0].provider_id === prov.BMM, 'BMM sees only its own referral row');

  // Login as SM provider: can see only bedItem, NOT nurseItem
  const smItems = await as('sm_prov', `select id, service_name, unit_price, line_total, partner_id from case_items where case_id = $1`, [caseId]);
  check(smItems.length === 1, 'SM provider sees exactly 1 item', smItems.length);
  check(smItems[0]?.id === bedItem.id, 'SM sees bed item only');
  check(Number(smItems[0]?.unit_price) === 450, 'SM sees its own selling price 450');

  const smSeesRefs = await as('sm_prov', `select id, provider_id from case_referrals where case_id = $1 and provider_id = $2`, [caseId, prov.SM]);
  check(smSeesRefs.length === 1 && smSeesRefs[0].provider_id === prov.SM, 'SM sees only its own referral row');

  // 6. Supervisor amendment: reassign nurse from BMM to SM
  const offerSmNurse = (await as('coord', `
    select set_partner_offer(jsonb_build_object(
      'provider_id', $1::uuid,
      'service_id', $2::uuid,
      'unit', $3::text,
      'price', 1500,
      'effective_from', $4::date
    )) as id
  `, [prov.SM, nurseSvc.id, nurseSvc.unit || 'day', today]))[0].id;

  await as('sup', `
    select choose_item_partner($1::uuid, $2::uuid, 'Reassigned nurse to SM on patient request')
  `, [nurseItem.id, offerSmNurse]);

  // Check referrals after amendment:
  // BMM referral should now be cancelled because BMM has no lines left
  const bmmRefAfter = (await owner(`select status, last_note from case_referrals where id = $1`, [bmmRef.id]))[0];
  check(bmmRefAfter.status === 'cancelled', 'BMM referral cancelled after line reassigned', bmmRefAfter);

  // SM referral should now include both categories
  const smRefAfter = (await owner(`select categories from case_referrals where id = $1`, [smRef.id]))[0];
  check(smRefAfter.categories.includes(nurseItem.category) && smRefAfter.categories.includes(bedItem.category),
    'SM referral updated to include both nursing and beds categories', smRefAfter.categories);

  // BMM now sees 0 items on this case
  const bmmItemsAfter = await as('bmm', `select id from case_items where case_id = $1`, [caseId]);
  check(bmmItemsAfter.length === 0, 'BMM sees 0 items after amendment');

  // SM now sees both items on this case
  const smItemsAfter = await as('sm_prov', `select id from case_items where case_id = $1`, [caseId]);
  check(smItemsAfter.length === 2, 'SM sees both items after amendment');

  // 7. The dispatcher can select/clear/custom-assign partners on enquiry without overlap failures; the agent cannot
  const case2Res = (await as('agent', `select create_enquiry($1::jsonb) as r`, [JSON.stringify({
    patient: { full_name: 'Agent Select Test', mobile: '9820055444', address: '12 Main St', pincode: '400058' },
    caller_name: 'Agent Caller', consent: true, services_requested: 'Nursing'
  })]))[0].r;
  const itemA = (await as('agent', `insert into case_items(case_id, service_id, qty) values ($1, $2, 1) returning id`, [case2Res.case_id, nurseSvc.id]))[0];
  const agentPick = await as('agent', `select choose_custom_partner($1::uuid, $2::uuid, 1450, 'Standard')`, [itemA.id, prov.BMM]).then(() => 'allowed', (e) => e.message);
  check(/Not allowed/.test(agentPick), 'agent cannot put a partner on a service', agentPick);
  await as('disp', `select choose_custom_partner($1::uuid, $2::uuid, 1450, 'Standard')`, [itemA.id, prov.BMM]);
  // Updating the custom price on the same provider/service/variant/day replaces instead of raising overlap
  await as('disp', `select choose_custom_partner($1::uuid, $2::uuid, 1550, 'Standard')`, [itemA.id, prov.BMM]);
  await as('disp', `select clear_item_partner($1::uuid, null)`, [itemA.id]);
  await as('disp', `select choose_item_partner($1::uuid, $2::uuid, null)`, [itemA.id, offerSmNurse]);
  const itemAAfter = (await as('agent', `select partner_id, partner_price from case_items where id = $1`, [itemA.id]))[0];
  check(itemAAfter.partner_id === prov.SM && Number(itemAAfter.partner_price) === 1500, 'dispatcher assigned SM after clear', itemAAfter);

  if (problems.length) {
    throw new Error(`${problems.length} checks failed:\n` + problems.join('\n'));
  }
});
