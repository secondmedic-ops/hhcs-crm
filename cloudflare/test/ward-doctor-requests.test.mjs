// Test suite for hospital doctor requests from the ward (role ward_doctor)
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('ward doctor requests: intake, notifications, scoping, validations, note and move', async () => {
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;

  const doc1Id = '70000000-0000-4000-8000-000000000001';
  const doc2Id = '70000000-0000-4000-8000-000000000002';
  const agentId = '70000000-0000-4000-8000-000000000003';
  const coordId = '70000000-0000-4000-8000-000000000004';

  await db.query(
    `insert into profiles (id, workspace_id, full_name, email, role, phone, active) values
      ($1, $2, 'Dr. Anil Mehta', 'anil.mehta@hinduja.demo', 'ward_doctor', '+919820000031', true),
      ($3, $2, 'Dr. Priya Sharma', 'priya.sharma@hinduja.demo', 'ward_doctor', '+919820000032', true),
      ($4, $2, 'Sneha Agent', 'sneha.agent@demo.local', 'agent', '+919820000033', true),
      ($5, $2, 'Farhan Coord', 'farhan.coord@demo.local', 'coordinator', '+919820000034', true)`,
    [doc1Id, ws, doc2Id, agentId, coordId]
  );
  // Dr 1's own coordinator (alphabetically after Farhan, so only the reporting line can pick Zara)
  const coord2Id = '70000000-0000-4000-8000-000000000006';
  await db.query(
    `insert into profiles (id, workspace_id, full_name, email, role, phone, active)
     values ($1, $2, 'Zara Coord', 'zara.coord@demo.local', 'coordinator', '+919820000035', true)`,
    [coord2Id, ws]
  );
  await db.query(`insert into staff_reporting (workspace_id, staff_id, manager_id) values ($1, $2, $3)`, [ws, doc1Id, coord2Id]);

  async function asUser(userId, sql, params = []) {
    await db.exec('reset role');
    await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [userId]);
    await db.exec('set role caredesk_app');
    try {
      return await db.transaction(async (tx) => (await tx.query(sql, params)).rows);
    } finally {
      await db.exec('reset role');
    }
  }

  // Get active location and services
  const locRows = (await db.query(
    `select id, branch, building, floor, ward from hospital_locations
     where workspace_id = $1 and branch = 'Khar' and building = 'Building 1' and floor = '2nd floor' and ward = 'General Ward' and active limit 1`,
    [ws]
  )).rows;
  expect(locRows.length).toBe(1);
  const loc = locRows[0];

  const services = (await db.query(
    `select id, code, name, category, unit from services where workspace_id = $1 and active order by code limit 5`,
    [ws]
  )).rows;
  expect(services.length).toBeGreaterThanOrEqual(2);

  // Timed service (e.g. 12h or 24h nursing / elder care) and standard service
  const timedSvc = services.find((s) => s.unit === 'day' || s.unit === 'month' || s.unit === 'week') || services[0];
  const secondSvc = services.find((s) => s.id !== timedSvc.id) || services[1];

  // -------------------------------------------------------------------------
  // 1. Doctor raises Khar / Building 1 / 2nd floor / General Ward / bed 7
  // -------------------------------------------------------------------------
  const reqPayload = {
    location_id: loc.id,
    bed: '7',
    patient: {
      full_name: 'Ramesh Patel',
      mrn: 'HND-2026-9901',
      age: 68,
      gender: 'male',
    },
    decision_maker_name: 'Kiran Patel',
    decision_maker_relation: 'Son',
    decision_maker_mobile: '9820123456',
    family_agreed: true,
    service_ids: [timedSvc.id, secondSvc.id],
    service_days: { [timedSvc.id]: 15 },
    expected_discharge_on: '2026-11-05',
    requested_service_start_on: '2026-11-06',
    requested_service_end_on: '2026-11-20',
    priority: 'routine',
    clinical_notes: 'Post-op knee arthroplasty, needs mobility assistance and wound dressing',
  };

  const [res1] = await asUser(doc1Id, `select doctor_raise_requirement($1::jsonb) as res`, [JSON.stringify(reqPayload)]);
  const caseId = res1.res.case_id;
  const caseNo = res1.res.case_no;
  expect(caseId).toBeDefined();
  expect(caseNo).toMatch(/^HHC-\d{6}-\d{5}$/);

  const [p1] = (await db.query(`select gender from patients where mobile = '+919820123456'`)).rows;
  expect(p1.gender).toBe('M');

  // the same family mobile again while its case is open: refused (one open case per mobile number)
  await expect(asUser(doc1Id, `select doctor_raise_requirement($1::jsonb)`, [JSON.stringify({
    ...reqPayload, bed: '8', patient: { ...reqPayload.patient, mrn: 'HND-2026-9902' },
  })])).rejects.toThrow('This mobile number already has an open case: ' + caseNo);

  const reqPayload2 = {
    ...reqPayload,
    bed: '8',
    decision_maker_mobile: '9820123457',
    patient: {
      ...reqPayload.patient,
      mrn: 'HND-2026-9902',
      gender: 'Female',
    },
  };
  const [res2] = await asUser(doc1Id, `select doctor_raise_requirement($1::jsonb) as res`, [JSON.stringify(reqPayload2)]);
  expect(res2.res.case_id).toBeDefined();

  const [p2] = (await db.query(`select gender from patients where mobile = '+919820123457'`)).rows;
  expect(p2.gender).toBe('F');

  // Verify created case fields
  const [createdCase] = (await db.query(
    `select source_channel, referral_subtype, care_type, validation_status, created_by, owner_id, coordinator_id, referring_doctor_id,
            hospital_building, hospital_floor, hospital_ward, hospital_bed, branch, hospital_room,
            expected_discharge_on::text, requested_service_start_on::text, requested_service_end_on::text
     from cases where id = $1`,
    [caseId]
  )).rows;

  expect(createdCase.source_channel).toBe('referral');
  expect(createdCase.referral_subtype).toBe('Doctor');
  expect(createdCase.care_type).toBe('post_discharge');
  expect(createdCase.validation_status).toBe('pending');
  // Created by the doctor, but goes straight to the doctor's own coordinator as coordinator and owner
  expect(createdCase.created_by).toBe(doc1Id);
  expect(createdCase.coordinator_id).toBe(coord2Id);
  expect(createdCase.owner_id).toBe(coord2Id);
  expect(createdCase.referring_doctor_id).toBe(doc1Id);
  expect(createdCase.hospital_building).toBe('Building 1');
  expect(createdCase.hospital_floor).toBe('2nd floor');
  expect(createdCase.hospital_ward).toBe('General Ward');
  expect(createdCase.hospital_bed).toBe('7');
  expect(createdCase.branch).toBe('Khar');
  expect(createdCase.hospital_room).toBeNull();
  expect(createdCase.expected_discharge_on).toBe('2026-11-05');
  expect(createdCase.requested_service_start_on).toBe('2026-11-06');
  expect(createdCase.requested_service_end_on).toBe('2026-11-20');

  // coordinator sees the case in "My cases" view (owner_id = coordinator)
  const coordMyCases = await asUser(coord2Id, `select id, case_no, owner_id from v_cases where owner_id = $1`, [coord2Id]);
  expect(coordMyCases.map((c) => c.id)).toContain(caseId);

  // coordinator sees the case in dashboard_kpis
  const fromTime = new Date(Date.now() - 7 * 86400e3).toISOString();
  const toTime = new Date(Date.now() + 7 * 86400e3).toISOString();
  const [{ dashboard_kpis: kpiCoord }] = await asUser(coord2Id, `select dashboard_kpis($1::timestamptz, $2::timestamptz)`, [fromTime, toTime]);
  expect(Number(kpiCoord.funnel.enquiries)).toBeGreaterThanOrEqual(2);

  // Verify case_items created with period_days
  const items = (await db.query(
    `select service_id, period_days from case_items where case_id = $1 order by service_id`,
    [caseId]
  )).rows;
  expect(items.length).toBe(2);
  const timedItem = items.find((i) => i.service_id === timedSvc.id);
  expect(timedItem.period_days).toBe(15);

  // -------------------------------------------------------------------------
  // 2. One notification, to the assigned coordinator only, with NO patient name or phone
  // -------------------------------------------------------------------------
  const notifs = (await db.query(
    `select user_id, role, kind, title, body, link from notifications
     where workspace_id = $1 and link = $2`,
    [ws, '/cases/' + caseId]
  )).rows;
  expect(notifs.length).toBe(1);
  expect(notifs[0].user_id).toBe(coord2Id);
  expect(notifs[0].role).toBeNull();
  expect(notifs[0].kind).toBe('doctor_request');

  for (const n of notifs) {
    expect(n.title).toBe('New ward request · ' + caseNo);
    expect(n.body).toBe('Khar · General Ward · bed 7 · routine');
    // Ensure DPDP Act compliance: no patient name or mobile
    expect(n.title).not.toContain('Ramesh');
    expect(n.title).not.toContain('9820123456');
    expect(n.body).not.toContain('Ramesh');
    expect(n.body).not.toContain('9820123456');
    expect(n.body).not.toContain('Patel');
  }

  // -------------------------------------------------------------------------
  // 3. Visibility & Scoping:
  //    - Agent sees the case (unowned)
  //    - Doctor 2 gets nothing from my_ward_requests
  //    - Doctor 1 gets exactly their row with NO money fields
  // -------------------------------------------------------------------------
  const agentSeenCases = await asUser(agentId, `select id, case_no from v_cases where id = $1`, [caseId]);
  expect(agentSeenCases.length).toBe(1);

  const [doc2Requests] = await asUser(doc2Id, `select my_ward_requests() as rows`);
  expect(doc2Requests.rows).toEqual([]);

  const [doc1Requests] = await asUser(doc1Id, `select my_ward_requests() as rows`);
  expect(doc1Requests.rows.length).toBe(2);
  const myReq = doc1Requests.rows.find((r) => r.id === caseId);
  expect(myReq.id).toBe(caseId);
  expect(myReq.case_no).toBe(caseNo);
  expect(myReq.patient_name).toBe('Ramesh Patel');
  expect(myReq.mrn).toBe('HND-2026-9901');
  expect(myReq.branch).toBe('Khar');
  expect(myReq.hospital_building).toBe('Building 1');
  expect(myReq.hospital_floor).toBe('2nd floor');
  expect(myReq.hospital_ward).toBe('General Ward');
  expect(myReq.hospital_bed).toBe('7');
  expect(myReq.priority).toBe('urgent');
  expect(myReq.stage).toBe('enquiry');
  expect(myReq.validation_status).toBe('pending');
  // Check no price / cost / rate / total / subtotal columns leaked
  expect(myReq.price).toBeUndefined();
  expect(myReq.unit_price).toBeUndefined();
  expect(myReq.rate).toBeUndefined();
  expect(myReq.cost).toBeUndefined();
  expect(myReq.total).toBeUndefined();
  expect(myReq.subtotal).toBeUndefined();
  expect(myReq.discount_pct).toBeUndefined();
  expect(myReq.amount_collected).toBeUndefined();

  // -------------------------------------------------------------------------
  // 4. ward_doctor calling create_enquiry directly is refused
  //    app.doctor_intake set by a non-doctor does not bypass the check
  // -------------------------------------------------------------------------
  await expect(
    asUser(doc1Id, `select create_enquiry($1::jsonb)`, [JSON.stringify(reqPayload)])
  ).rejects.toThrow('Not allowed for your role');

  // Non-doctor (e.g. field_staff) setting app.doctor_intake cannot bypass check
  const nonDocId = '70000000-0000-4000-8000-000000000005';
  await db.query(
    `insert into profiles (id, workspace_id, full_name, role, active) values ($1, $2, 'Field Tech', 'field_staff', true)`,
    [nonDocId, ws]
  );
  await expect(
    asUser(nonDocId, `select set_config('app.doctor_intake', 'on', true), create_enquiry($1::jsonb)`, [JSON.stringify(reqPayload)])
  ).rejects.toThrow('Not allowed for your role');

  // -------------------------------------------------------------------------
  // 5. Direct table reads on cases, v_cases, patients, calls, v_calls, services return 0 rows
  // -------------------------------------------------------------------------
  const docCases = await asUser(doc1Id, `select * from cases`);
  expect(docCases).toEqual([]);

  const docVCases = await asUser(doc1Id, `select * from v_cases`);
  expect(docVCases).toEqual([]);

  const docPatients = await asUser(doc1Id, `select * from patients`);
  expect(docPatients).toEqual([]);

  const docCalls = await asUser(doc1Id, `select * from calls`);
  expect(docCalls).toEqual([]);

  const docVCalls = await asUser(doc1Id, `select * from v_calls`);
  expect(docVCalls).toEqual([]);

  const docServices = await asUser(doc1Id, `select * from services`);
  expect(docServices).toEqual([]);

  // -------------------------------------------------------------------------
  // 6. Validations
  // -------------------------------------------------------------------------
  const baseValid = {
    location_id: loc.id,
    bed: 'bed 12',
    patient: { full_name: 'Patient Test', mrn: 'MRN-VAL-01', age: 50, gender: 'female' },
    decision_maker_name: 'Contact Test',
    decision_maker_mobile: '9820999999',
    family_agreed: true,
    service_ids: [services[0].id],
    priority: 'routine',
  };

  // Missing location
  await expect(
    asUser(doc1Id, `select doctor_raise_requirement($1::jsonb)`, [JSON.stringify({ ...baseValid, location_id: null })])
  ).rejects.toThrow("Pick the patient's ward");

  // Inactive location
  const [inactiveLoc] = (await db.query(
    `insert into hospital_locations(workspace_id, branch, building, floor, ward, active)
     values ($1, 'Khar', 'Building X', '1st floor', 'Closed Ward', false) returning id`,
    [ws]
  )).rows;
  await expect(
    asUser(doc1Id, `select doctor_raise_requirement($1::jsonb)`, [JSON.stringify({ ...baseValid, location_id: inactiveLoc.id })])
  ).rejects.toThrow("Pick the patient's ward");

  // Missing bed
  await expect(
    asUser(doc1Id, `select doctor_raise_requirement($1::jsonb)`, [JSON.stringify({ ...baseValid, bed: '' })])
  ).rejects.toThrow('Enter the bed number');

  // Missing patient name
  await expect(
    asUser(doc1Id, `select doctor_raise_requirement($1::jsonb)`, [JSON.stringify({ ...baseValid, patient: { ...baseValid.patient, full_name: ' ' } })])
  ).rejects.toThrow("Enter the patient's full name");

  // Missing MRN
  await expect(
    asUser(doc1Id, `select doctor_raise_requirement($1::jsonb)`, [JSON.stringify({ ...baseValid, patient: { ...baseValid.patient, mrn: ' ' } })])
  ).rejects.toThrow("Enter the patient's MRN or IP number");

  // Bad mobile
  await expect(
    asUser(doc1Id, `select doctor_raise_requirement($1::jsonb)`, [JSON.stringify({ ...baseValid, decision_maker_mobile: '1234' })])
  ).rejects.toThrow('Enter a valid 10-digit family mobile');

  // Family not agreed
  await expect(
    asUser(doc1Id, `select doctor_raise_requirement($1::jsonb)`, [JSON.stringify({ ...baseValid, family_agreed: false })])
  ).rejects.toThrow('Confirm the family agrees to be called by HHCS');

  // No requirements
  await expect(
    asUser(doc1Id, `select doctor_raise_requirement($1::jsonb)`, [JSON.stringify({ ...baseValid, service_ids: [], requirements: '' })])
  ).rejects.toThrow('Add at least one requirement');

  // End before start
  await expect(
    asUser(doc1Id, `select doctor_raise_requirement($1::jsonb)`, [JSON.stringify({
      ...baseValid,
      requested_service_start_on: '2026-11-10',
      requested_service_end_on: '2026-11-05',
    })])
  ).rejects.toThrow('Requested service end date cannot be before start date');

  // Duplicate within 24h
  await expect(
    asUser(doc1Id, `select doctor_raise_requirement($1::jsonb)`, [JSON.stringify({
      ...baseValid,
      patient: { ...baseValid.patient, mrn: 'HND-2026-9901' }, // same MRN raised earlier by doc1Id
    })])
  ).rejects.toThrow('You already raised a request for this patient today');

  // -------------------------------------------------------------------------
  // 7. ward_request_move and ward_request_note
  // -------------------------------------------------------------------------
  // Doctor 1 adds note to own case -> succeeds
  await asUser(doc1Id, `select ward_request_note($1, $2)`, [caseId, 'Patient condition stable, discharge confirmed for 5 Nov.']);
  const noteInter = (await db.query(
    `select summary, body from interactions where case_id = $1 and channel = 'note' order by occurred_at desc limit 1`,
    [caseId]
  )).rows;
  expect(noteInter.length).toBe(1);
  expect(noteInter[0].summary).toContain('Dr. Anil Mehta');
  expect(noteInter[0].body).toBe('Patient condition stable, discharge confirmed for 5 Nov.');

  // Doctor 2 cannot add note to Doctor 1's case
  await expect(
    asUser(doc2Id, `select ward_request_note($1, $2)`, [caseId, 'Attempt note by doc 2'])
  ).rejects.toThrow('Case not found or not your request');

  // Doctor 1 moves patient to another bed
  await asUser(doc1Id, `select ward_request_move($1, $2, $3)`, [caseId, loc.id, 'bed 14A']);
  const [movedCase] = (await db.query(`select hospital_bed from cases where id = $1`, [caseId])).rows;
  expect(movedCase.hospital_bed).toBe('bed 14A');

  // Doctor 2 cannot move Doctor 1's case
  await expect(
    asUser(doc2Id, `select ward_request_move($1, $2, $3)`, [caseId, loc.id, 'bed 99'])
  ).rejects.toThrow('Case not found or not your request');

  // Closed / cancelled case check: cancel case
  await asUser(agentId, `select cancel_case($1, $2)`, [caseId, 'Doctor request cancelled']);
  await expect(
    asUser(doc1Id, `select ward_request_note($1, $2)`, [caseId, 'Note on closed'])
  ).rejects.toThrow('Cannot add note to a closed or cancelled request');
  await expect(
    asUser(doc1Id, `select ward_request_move($1, $2, $3)`, [caseId, loc.id, 'bed 15'])
  ).rejects.toThrow('Cannot update location on a closed or cancelled request');

  // -------------------------------------------------------------------------
  // 8. doctor_form_options returns NO price / rate / cost keys
  // -------------------------------------------------------------------------
  const [optsRes] = await asUser(doc1Id, `select doctor_form_options() as opts`);
  const opts = optsRes.opts;
  expect(opts.branches).toBeDefined();
  expect(Array.isArray(opts.branches)).toBe(true);
  expect(opts.locations.length).toBeGreaterThan(0);
  expect(opts.services.length).toBeGreaterThan(0);

  // Validate that services contain ONLY id, code, name, category, unit
  for (const s of opts.services) {
    expect(s.id).toBeDefined();
    expect(s.code).toBeDefined();
    expect(s.name).toBeDefined();
    expect(s.category).toBeDefined();
    expect(s.unit).toBeDefined();
    expect(s.price).toBeUndefined();
    expect(s.cost).toBeUndefined();
    expect(s.rate).toBeUndefined();
    expect(s.buying_price).toBeUndefined();
    expect(s.tax_basis).toBeUndefined();
  }

  // -------------------------------------------------------------------------
  // 9. Sign-in reads: own profile and workspace only, never other staff
  // -------------------------------------------------------------------------
  const docProfiles = await asUser(doc1Id, `select id from profiles`);
  expect(docProfiles.map((r) => r.id)).toEqual([doc1Id]);
  expect((await asUser(doc1Id, `select id from workspaces`)).map((r) => r.id)).toEqual([ws]);
  const agentSees = await asUser(agentId, `select id from profiles where id = any($1::uuid[])`, [[doc1Id, doc2Id, coordId]]);
  expect(agentSees.length).toBe(3);

  // -------------------------------------------------------------------------
  // 10. A doctor with no coordinator line: the least-loaded coordinator (Farhan, 0 open vs Zara's 2)
  // -------------------------------------------------------------------------
  const [res3] = await asUser(doc2Id, `select doctor_raise_requirement($1::jsonb) as res`, [JSON.stringify({
    ...reqPayload, bed: '9', decision_maker_mobile: '9820123458', patient: { ...reqPayload.patient, mrn: 'HND-2026-9903' },
  })]);
  const [case3] = (await db.query(`select coordinator_id, owner_id from cases where id = $1`, [res3.res.case_id])).rows;
  expect(case3.coordinator_id).toBe(coordId);
  expect(case3.owner_id).toBe(coordId);

  // -------------------------------------------------------------------------
  // 11. Backfill test: existing open case where owner_id was a ward_doctor
  // -------------------------------------------------------------------------
  const staleCaseId = '99990000-0000-4000-8000-000000000001';
  await db.query(`insert into cases (id, workspace_id, case_no, patient_id, referring_doctor_id, owner_id, coordinator_id, stage)
    values ($1, $2, 'HHC-999999-00001', (select patient_id from cases where id = $3), $4, $4, $5, 'enquiry')`,
    [staleCaseId, ws, caseId, doc1Id, coord2Id]
  );

  await db.query(`
    do $$
    declare r record;
    begin
      for r in
        select c.id, c.coordinator_id, p.full_name as coordinator_name
        from cases c
        join profiles doc on doc.id = c.owner_id and doc.role::text = 'ward_doctor'
        left join profiles p on p.id = c.coordinator_id
        where c.referring_doctor_id is not null
          and c.stage not in ('closed', 'cancelled')
        order by c.created_at
      loop
        if r.coordinator_id is not null then
          update cases set owner_id = r.coordinator_id where id = r.id;
          perform log_interaction(r.id, 'system', 'internal',
            'Ward request owner assigned to Care coordinator ' || coalesce(r.coordinator_name, ''),
            null, null,
            jsonb_build_object('owner_id', r.coordinator_id, 'coordinator_name', r.coordinator_name));
        else
          update cases set owner_id = null where id = r.id;
          perform assign_ward_coordinator(r.id);
        end if;
      end loop;
    end $$;
  `);

  const [fixedStaleCase] = (await db.query(`select owner_id, coordinator_id from cases where id = $1`, [staleCaseId])).rows;
  expect(fixedStaleCase.owner_id).toBe(coord2Id);
  expect(fixedStaleCase.coordinator_id).toBe(coord2Id);
}, 120000);
