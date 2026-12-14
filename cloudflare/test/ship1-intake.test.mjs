// Ship 1 intake/coordinator workflow tests.
// Tests role checks, coordinator routing priority, review & hand-back, claim,
// stage gates, discount approval, payment override, and notification rerouting on real migrations.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('ship1: intake coordinator workflow, routing priority, review hand-back, and role checks', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await db.exec(readFileSync(join(dir, f), 'utf8'));
    }

    const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
    const users = {
      agent: 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
      agent2: 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2',
      coord: 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1',
      coord2: 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2',
      admin: 'adadadad-adad-4dad-8dad-adadadadadad',
      prov1: 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1',
      prov2: 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2',
      disp: 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1',
    };

    const smProv = (await db.query(`select id from providers where workspace_id=$1 and code='SM'`, [ws])).rows[0].id;
    const bmmProv = (await db.query(`select id from providers where workspace_id=$1 and code='BMM'`, [ws])).rows[0].id;

    await db.query(
      `insert into profiles(id, workspace_id, full_name, role, active) values
        ($1,$6,'Agent One','agent',true),
        ($2,$6,'Agent Two','agent',true),
        ($3,$6,'coordinator One','coordinator',true),
        ($4,$6,'coordinator Two','coordinator',true),
        ($5,$6,'Admin User','admin',true),
        ($7,$6,'Dispatcher User','dispatcher',true)`,
      [users.agent, users.agent2, users.coord, users.coord2, users.admin, ws, users.disp]
    );
    await db.query(
      `insert into profiles(id, workspace_id, full_name, role, active, provider_id) values
        ($1,$3,'BMM Provider','provider',true,$4),
        ($2,$3,'SM Provider','provider',true,$5)`,
      [users.prov1, users.prov2, ws, bmmProv, smProv]
    );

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
      let threw = false;
      try {
        await as(user, sql, params);
      } catch (e) {
        threw = true;
        expect(e.message).toMatch(match);
      }
      expect(threw).toBe(true);
    }

    const svc = Object.fromEntries((await db.query(`select code, id from services`)).rows.map((r) => [r.code, r.id]));

    // 1. Agent creates home enquiry WITHOUT home address; forwarded to coordinator
    const [{ create_enquiry: enq1 }] = await as('agent', `select create_enquiry($1::jsonb)`, [
      JSON.stringify({
        patient: { full_name: 'No Address Patient', age: 65, gender: 'F', mobile: '9800100001' },
        caller_name: 'Family',
        caller_relation: 'daughter',
        caller_mobile: '9800100001',
        services_requested: 'Blood test',
        consent: true,
        service_location: 'home',
      }),
    ]);
    expect(enq1.case_id).toBeTruthy();
    expect(enq1.coordinator_id).toBeTruthy();
    expect(enq1.no_coordinator).toBe(false);
    const cid1 = enq1.case_id;

    // Provider and Admin cannot create enquiries
    await expectError('prov1', `select create_enquiry($1::jsonb)`, [
      JSON.stringify({ patient: { full_name: 'P', mobile: '9800100002' }, caller_name: 'P', caller_relation: 'self', consent: true, services_requested: 'Visit' }),
    ], /Not allowed/);
    await expectError('admin', `select create_enquiry($1::jsonb)`, [
      JSON.stringify({ patient: { full_name: 'A', mobile: '9800100003' }, caller_name: 'A', caller_relation: 'self', consent: true, services_requested: 'Visit' }),
    ], /Not allowed/);

    // Admin sees NO patient data
    const [{ n: adminPatCount }] = await as('admin', `select count(*)::int n from patients`);
    expect(adminPatCount).toBe(0);
    const [{ n: adminCaseCount }] = await as('admin', `select count(*)::int n from v_cases`);
    expect(adminCaseCount).toBe(0);

    // 2. Verify coordinator_id, owner_id, intake_agent_id, single notification, and agent read access
    const [caseRow1] = await as('coord', `select coordinator_id, intake_agent_id, owner_id from cases where id=$1`, [cid1]);
    expect(caseRow1.coordinator_id).toBeTruthy();
    expect(caseRow1.owner_id).toBe(caseRow1.coordinator_id);
    expect(caseRow1.intake_agent_id).toBe(users.agent);

    // Agent keeps read access while case is owned by coordinator
    const [agentView] = await as('agent', `select id, intake_agent_id, coordinator_id from v_cases where id=$1`, [cid1]);
    expect(agentView.id).toBe(cid1);
    expect(agentView.intake_agent_id).toBe(users.agent);

    // Only chosen coordinator notified once for the new case
    await db.exec('reset role');
    const notifs1 = (await db.query(`select user_id, role, link, title from notifications where link=$1`, ['/cases/' + cid1])).rows;
    expect(notifs1).toHaveLength(1);
    expect(notifs1[0].user_id).toBe(caseRow1.coordinator_id);
    expect(notifs1[0].title).toContain('forwarded for review');

    // 3. coordinator routing priority: branch_coordinators -> default_coordinator_id -> fewest open cases.
    // (A hospital_locations master-row link is no longer required: hospital location is typed free text. The case
    // keeps a location id only when no building / floor / ward / room / bed was typed - hospital-case-pincode.test.mjs.)
    const [{ id: locId }] = (
      await db.query(
        `insert into hospital_locations(workspace_id, branch, building, floor, ward, coordinator_id) values ($1,'Khar','Main','2nd','ICU',$2) returning id`,
        [ws, users.coord2]
      )
    ).rows;
    await db.query(
      `update workspaces set settings = settings || jsonb_build_object('branch_coordinators', jsonb_build_object('Mahim', $1::text), 'default_coordinator_id', $2::text) where id = $3`,
      [users.coord2, users.coord, ws]
    );

    const [{ create_enquiry: enqLoc }] = await as('agent', `select create_enquiry($1::jsonb)`, [
      JSON.stringify({
        patient: { full_name: 'Loc Priority', mobile: '9800100010' },
        caller_name: 'C',
        caller_relation: 'son',
        consent: true,
        service_location: 'hospital',
        branch: 'Khar',
        hospital_location_id: locId,
        services_requested: 'Nursing',
      }),
    ]);
    expect(enqLoc.coordinator_id).toBe(users.coord2);

    const [{ create_enquiry: enqBranch }] = await as('agent', `select create_enquiry($1::jsonb)`, [
      JSON.stringify({
        patient: { full_name: 'Branch Priority', mobile: '9800100011' },
        caller_name: 'C',
        caller_relation: 'son',
        consent: true,
        service_location: 'hospital',
        branch: 'Mahim',
        services_requested: 'Nursing',
      }),
    ]);
    expect(enqBranch.coordinator_id).toBe(users.coord2);

    const [{ create_enquiry: enqDefault }] = await as('agent', `select create_enquiry($1::jsonb)`, [
      JSON.stringify({
        patient: { full_name: 'Default Priority', mobile: '9800100012' },
        caller_name: 'C',
        caller_relation: 'son',
        consent: true,
        service_location: 'home',
        services_requested: 'Visit',
      }),
    ]);
    expect(enqDefault.coordinator_id).toBe(users.coord);

    // 4. coordinator review requires call or visited assessment; hands back to intake_agent_id
    const v_coord_id = caseRow1.coordinator_id;
    const coordKey = v_coord_id === users.coord ? 'coord' : 'coord2';
    const wrongCoordKey = coordKey === 'coord' ? 'coord2' : 'coord';

    // Coordinator review no longer requires a call or on-site assessment before completing;
    // clicking "Complete review" moves the case to the next bucket.
    await db.exec('reset role');
    await db.query(
      `insert into calls(workspace_id, direction, customer_number, status, case_id) values ($1,'inbound','+919800100001','completed',$2)`,
      [ws, cid1]
    );

    // Agent cannot complete review; wrong coordinator cannot complete review
    await expectError('agent', `select coordinator_complete_review($1::uuid, $2::jsonb)`, [cid1, JSON.stringify({ outcome: 'confirm_service' })], /Only coordinators/);
    await expectError(wrongCoordKey, `select coordinator_complete_review($1::uuid, $2::jsonb)`, [cid1, JSON.stringify({ outcome: 'confirm_service' })], /not the coordinator/);

    // Enquiry stage gate blocks advancing before coordinator review
    await expectError('agent', `select advance_case($1, null)`, [cid1], /Requirements reviewed by coordinator/);

    const [{ coordinator_complete_review: rev1 }] = await as(
      coordKey,
      `select coordinator_complete_review($1::uuid, $2::jsonb)`,
      [cid1, JSON.stringify({ note: 'All requirements reviewed', outcome: 'confirm_service' })]
    );
    expect(rev1.ok).toBe(true);
    expect(rev1.owner_id).toBe(users.agent);

    const [afterRev] = await as(coordKey, `select owner_id, coordinator_id, requirements_reviewed_at, review_note from v_cases where id=$1`, [cid1]);
    expect(afterRev.owner_id).toBe(users.agent);
    expect(afterRev.coordinator_id).toBe(v_coord_id);
    expect(afterRev.requirements_reviewed_at).toBeTruthy();
    expect(afterRev.review_note).toBe('All requirements reviewed');

    // 5. Stage gates & send_quote address enforcement
    if (svc['VISIT-STD']) {
      await as('agent', `insert into case_items(case_id, service_id) values ($1, $2)`, [cid1, svc['VISIT-STD']]);
    }
    // Enquiry -> Pricing succeeds WITHOUT address!
    const [{ advance_case: gPricing }] = await as('agent', `select advance_case($1, null)`, [cid1]);
    expect(gPricing.stage).toBe('pricing');

    const tpl = (await db.query(`select id from templates where code='T-03'`)).rows[0].id;
    // send_quote refuses without address/pincode
    await expectError('agent', `select send_quote($1, $2)`, [cid1, tpl], /Address and pincode/);

    // Add address & pincode via set_case_requirements
    await as('agent', `select set_case_requirements($1, $2::jsonb)`, [
      cid1,
      JSON.stringify({ service_location: 'home', address: '12 Test Rd', pincode: '400058' }),
    ]);

    // Discount above band notifies coordinator and coordinator approves (never self-approval)
    const [{ set_discount: dRes }] = await as('agent', `select set_discount($1, 15, 'Senior')`, [cid1]);
    expect(dRes.status).toBe('pending_approval');

    const discApprId = (await db.query(`select id from approvals where case_id=$1 and kind='discount' and status='pending'`, [cid1])).rows[0].id;
    await expectError('agent', `select decide_approval($1, true, 'x')`, [discApprId], /coordinator or client approver/);
    await expectError(wrongCoordKey, `select decide_approval($1, true, 'x')`, [discApprId], /case coordinator/);
    await as(coordKey, `select decide_approval($1, true, 'OK by coordinator')`, [discApprId]);

    // Self-approval blocked even for coordinator
    const [{ set_discount: dSelf }] = await as(coordKey, `select set_discount($1, 16, 'Self test')`, [cid1]);
    await expectError(coordKey, `select decide_approval($1, true, 'Self approve')`, [dSelf.approval_id], /own request/);
    // Another approval path: reset discount back within band
    await as('agent', `select set_discount($1, 5, 'Within band')`, [cid1]);

    // 6. No active coordinator -> stays with agent, needs_coordinator=true, coordinator claims when active
    await db.exec('reset role');
    await db.query(`update profiles set active = false where id in ($1, $2)`, [users.coord, users.coord2]);
    const [{ create_enquiry: enqNoCoord }] = await as('agent', `select create_enquiry($1::jsonb)`, [
      JSON.stringify({
        patient: { full_name: 'No Coord Patient', mobile: '9800100088' },
        caller_name: 'F',
        caller_relation: 'self',
        consent: true,
        service_location: 'home',
        services_requested: 'Lab',
      }),
    ]);
    expect(enqNoCoord.no_coordinator).toBe(true);
    expect(enqNoCoord.coordinator_id).toBeNull();
    const [ncView] = await as('agent', `select owner_id, coordinator_id, needs_coordinator from v_cases where id=$1`, [enqNoCoord.case_id]);
    expect(ncView.owner_id).toBe(users.agent);
    expect(ncView.needs_coordinator).toBe(true);

    // Re-activate coord and claim
    await db.exec('reset role');
    await db.query(`update profiles set active = true where id in ($1, $2)`, [users.coord, users.coord2]);
    await expectError('agent', `select claim_case_coordinator($1)`, [enqNoCoord.case_id], /Only coordinators/);
    const [{ claim_case_coordinator: claimed }] = await as('coord', `select claim_case_coordinator($1)`, [enqNoCoord.case_id]);
    expect(claimed.coordinator_id).toBe(users.coord);
    expect(claimed.owner_id).toBe(users.coord);

    // 7. Provider isolation: provider never sees calls or another provider's lines
    await db.exec('reset role');
    const [{ create_enquiry: enqBmmOnly }] = await as('agent', `select create_enquiry($1::jsonb)`, [
      JSON.stringify({
        patient: { full_name: 'BMM Only Patient', mobile: '9800100077' },
        caller_name: 'F',
        caller_relation: 'self',
        consent: true,
        service_location: 'home',
        service_ids: [svc['NURSE-12H'] || svc['NURS-HOME']],
      }),
    ]);
    const cidBmm = enqBmmOnly.case_id;
    // The Dispatcher assigns the line to BMM (partners see only lines assigned to them, 20261203020000; only the
    // Dispatcher or a supervisor chooses, 20261214130000)
    const [bmmLine] = (await db.query(`select i.id, i.service_id, i.unit, ws_today(c.workspace_id)::text as today from case_items i join cases c on c.id = i.case_id where i.case_id=$1`, [cidBmm])).rows;
    const [{ id: bmmOffer }] = await as('coord', `select set_partner_offer(jsonb_build_object('provider_id', $1::uuid, 'service_id', $2::uuid, 'unit', $3::text, 'price', 1400, 'effective_from', $4::date)) as id`, [bmmProv, bmmLine.service_id, bmmLine.unit, bmmLine.today]);
    await as('disp', `select choose_item_partner($1::uuid, $2::uuid)`, [bmmLine.id, bmmOffer]);
    // Give prov1 visibility via referral (route_case skips enquiry stage)
    await db.exec('reset role');
    await db.query(`select set_config('request.jwt.claim.role', 'service_role', true), set_config('request.jwt.claim.sub', '', true)`);
    await db.query(
      `insert into case_referrals(workspace_id, case_id, provider_id, categories, status, auto, created_by) values ($1, $2, $3, '{"nursing"}', 'new', true, $4) on conflict (case_id, provider_id) do nothing`,
      [ws, cidBmm, bmmProv, users.agent]
    );
    // Providers only see a case once it reaches the Assigned-person / Partner stage (booking+), 20261202220000
    await db.query(`do $$ begin perform rpc_on(); update cases set stage = 'booking' where id = '${cidBmm}'; end $$`);
    await db.exec('reset role');
    const prov1Items = await as('prov1', `select service_code from case_items where case_id=$1`, [cidBmm]);
    expect(prov1Items.some((r) => r.service_code === 'NURSE-12H' || r.service_code === 'NURS-HOME')).toBe(true);
    const prov1Calls = await as('prov1', `select id from v_calls`);
    expect(prov1Calls).toHaveLength(0);
    const prov2Cases = await as('prov2', `select id from v_cases where id=$1`, [cidBmm]);
    expect(prov2Cases).toHaveLength(0);
  } finally {
    await db.close();
  }
}, 60000);
