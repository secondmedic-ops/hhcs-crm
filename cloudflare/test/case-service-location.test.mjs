// Test suite for service location (home vs hospital)
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('case service location: home vs hospital validation, branch nulling, branch address fallback, and ward doctor', { timeout: 120_000 }, async () => {
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;

  // Set branch addresses in workspace settings
  await db.query(
    `update workspaces set settings = jsonb_set(
       settings,
       '{branch_addresses}',
       '{"Mahim": {"address": "Veer Savarkar Marg, Mahim, Mumbai", "pincode": "400016"}, "Khar": {"address": "11th Road, Khar West, Mumbai", "pincode": "400052"}}'::jsonb
     ) where id = $1`,
    [ws]
  );

  const agentId = '70000000-0000-4000-8000-000000000010';
  const docId = '70000000-0000-4000-8000-000000000011';
  const coordId = '70000000-0000-4000-8000-000000000012';

  await db.query(
    `insert into profiles (id, workspace_id, full_name, email, role, phone, active) values
      ($1, $2, 'Agent Sita', 'agent.sita@demo.local', 'agent', '+919820000041', true),
      ($3, $2, 'Dr. Ramesh Ward', 'dr.ramesh@demo.local', 'ward_doctor', '+919820000042', true),
      ($4, $2, 'Coord Maya', 'coord.maya@demo.local', 'investigator', '+919820000043', true)`,
    [agentId, ws, docId, coordId]
  );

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

  // 1. create_enquiry for home without branch succeeds with branch = null
  const [homeCase] = await asUser(agentId, `select create_enquiry($1::jsonb) as res`, [
    JSON.stringify({
      service_location: 'home',
      patient: {
        full_name: 'Home Patient',
        mobile: '9820111111',
        address: 'B-101 Sea View, Bandra West',
        pincode: '400050',
      },
      caller_name: 'Home Caller',
      caller_relation: 'son',
      services_requested: 'General nursing',
      consent: true,
    }),
  ]);
  expect(homeCase.res.case_id).toBeDefined();

  const homeDb = (await db.query(
    `select service_location, branch, address, pincode from cases where id = $1`,
    [homeCase.res.case_id]
  )).rows[0];
  expect(homeDb.service_location).toBe('home');
  expect(homeDb.branch).toBeNull();
  expect(homeDb.address).toBe('B-101 Sea View, Bandra West');
  expect(homeDb.pincode).toBe('400050');

  // Also confirm that even if a branch is sent with home, branch is null
  const [homeWithBranch] = await asUser(agentId, `select create_enquiry($1::jsonb) as res`, [
    JSON.stringify({
      service_location: 'home',
      branch: 'Mahim',
      patient: {
        full_name: 'Home Patient Two',
        mobile: '9820111112',
        address: 'Flat 4, Juhu Scheme',
        pincode: '400049',
      },
      caller_name: 'Home Caller Two',
      caller_relation: 'daughter',
      services_requested: 'Physiotherapy',
      consent: true,
    }),
  ]);
  const homeWithBranchDb = (await db.query(
    `select service_location, branch from cases where id = $1`,
    [homeWithBranch.res.case_id]
  )).rows[0];
  expect(homeWithBranchDb.service_location).toBe('home');
  expect(homeWithBranchDb.branch).toBeNull();

  // Home without address succeeds on first call (Ship 1: address required later before quote)
  const [homeNoAddr] = await asUser(agentId, `select create_enquiry($1::jsonb) as res`, [
    JSON.stringify({
      service_location: 'home',
      patient: {
        full_name: 'Home Patient No Addr',
        mobile: '9820111113',
      },
      caller_name: 'Home Caller Three',
      caller_relation: 'self',
      consent: true,
    }),
  ]);
  expect(homeNoAddr.res.case_id).toBeDefined();

  // 2. hospital without branch fails
  await expect(
    asUser(agentId, `select create_enquiry($1::jsonb) as res`, [
      JSON.stringify({
        service_location: 'hospital',
        patient: {
          full_name: 'Hospital Patient Without Branch',
          mobile: '9820222222',
        },
        caller_name: 'Hospital Caller',
        caller_relation: 'spouse',
        services_requested: 'ICU setup',
        consent: true,
      }),
    ])
  ).rejects.toThrow(/Pick the hospital branch/i);

  // 3. hospital sets address from the branch
  const [hospCase] = await asUser(agentId, `select create_enquiry($1::jsonb) as res`, [
    JSON.stringify({
      service_location: 'hospital',
      branch: 'Mahim',
      patient: {
        full_name: 'Hospital Patient Mahim',
        mobile: '9820333333',
        address: 'Patient Home Addr Kept For Discharge',
        pincode: '400050',
      },
      caller_name: 'Hospital Caller Mahim',
      caller_relation: 'brother',
      services_requested: 'Attendant at hospital',
      hospital_building: 'Main OPD',
      hospital_floor: '4th Floor',
      hospital_ward: 'Ward 4B',
      hospital_bed: '412',
      consent: true,
    }),
  ]);
  expect(hospCase.res.case_id).toBeDefined();

  const hospDb = (await db.query(
    `select service_location, branch, address, pincode, hospital_building, hospital_ward, hospital_bed from cases where id = $1`,
    [hospCase.res.case_id]
  )).rows[0];
  expect(hospDb.service_location).toBe('hospital');
  expect(hospDb.branch).toBe('Mahim');
  expect(hospDb.address).toBe('Veer Savarkar Marg, Mahim, Mumbai');
  expect(hospDb.pincode).toBe('400016');
  expect(hospDb.hospital_ward).toBe('Ward 4B');
  expect(hospDb.hospital_bed).toBe('412');

  // Verify patient's home address was preserved on patients table
  const patDb = (await db.query(
    `select address, pincode from patients where id = $1`,
    [hospCase.res.patient_id]
  )).rows[0];
  expect(patDb.address).toBe('Patient Home Addr Kept For Discharge');
  expect(patDb.pincode).toBe('400050');

  // 4. ward_doctor request has service_location = 'hospital'
  const services = (await db.query(
    `select id from services where workspace_id = $1 and active order by code limit 2`,
    [ws]
  )).rows;

  const locRows = (await db.query(
    `select id, branch, building, floor, ward from hospital_locations
     where workspace_id = $1 and branch = 'Khar' and active limit 1`,
    [ws]
  )).rows;
  const hospLoc = locRows[0];

  const [wardRes] = await asUser(docId, `select doctor_raise_requirement($1::jsonb) as res`, [
    JSON.stringify({
      location_id: hospLoc.id,
      bed: '12',
      patient: {
        full_name: 'Ward Patient',
        mrn: 'HND-2026-8801',
        age: 55,
        gender: 'female',
      },
      decision_maker_name: 'Ward Decision Maker',
      decision_maker_relation: 'Sister',
      decision_maker_mobile: '9820444444',
      family_agreed: true,
      service_ids: [services[0].id],
      expected_discharge_on: '2026-11-10',
      requested_service_start_on: '2026-11-11',
      requested_service_end_on: '2026-11-18',
      priority: 'routine',
      clinical_notes: 'Post-op observation',
    }),
  ]);

  const wardCaseDb = (await db.query(
    `select service_location, branch, hospital_ward, hospital_bed from cases where id = $1`,
    [wardRes.res.case_id]
  )).rows[0];
  expect(wardCaseDb.service_location).toBe('hospital');
  expect(wardCaseDb.branch).toBe('Khar');
  expect(wardCaseDb.hospital_ward).toBe(hospLoc.ward);
  expect(wardCaseDb.hospital_bed).toBe('12');

  // 5. set_case_requirements updates service_location and applies validations
  // Switching home case to hospital without branch fails
  await expect(
    asUser(agentId, `select set_case_requirements($1, $2::jsonb)`, [
      homeCase.res.case_id,
      JSON.stringify({ service_location: 'hospital' }),
    ])
  ).rejects.toThrow(/Pick the hospital branch/i);

  // Switching home case to hospital with branch succeeds and updates address from branch
  await asUser(agentId, `select set_case_requirements($1, $2::jsonb)`, [
    homeCase.res.case_id,
    JSON.stringify({
      service_location: 'hospital',
      branch: 'Khar',
      hospital_building: 'Wing B',
      hospital_ward: 'Deluxe Ward',
      hospital_bed: '201',
    }),
  ]);

  const updatedToHosp = (await db.query(
    `select service_location, branch, address, pincode, hospital_ward, hospital_bed from cases where id = $1`,
    [homeCase.res.case_id]
  )).rows[0];
  expect(updatedToHosp.service_location).toBe('hospital');
  expect(updatedToHosp.branch).toBe('Khar');
  expect(updatedToHosp.address).toBe('11th Road, Khar West, Mumbai');
  expect(updatedToHosp.pincode).toBe('400052');
  expect(updatedToHosp.hospital_ward).toBe('Deluxe Ward');
  expect(updatedToHosp.hospital_bed).toBe('201');

  // Switching hospital case back to home clears branch and restores patient address
  await asUser(agentId, `select set_case_requirements($1, $2::jsonb)`, [
    homeCase.res.case_id,
    JSON.stringify({ service_location: 'home' }),
  ]);

  const updatedBackToHome = (await db.query(
    `select service_location, branch, address, pincode, hospital_ward, hospital_bed from cases where id = $1`,
    [homeCase.res.case_id]
  )).rows[0];
  expect(updatedBackToHome.service_location).toBe('home');
  expect(updatedBackToHome.branch).toBeNull();
  expect(updatedBackToHome.address).toBe('B-101 Sea View, Bandra West');
  expect(updatedBackToHome.pincode).toBe('400050');
  expect(updatedBackToHome.hospital_ward).toBeNull();
  expect(updatedBackToHome.hospital_bed).toBeNull();
});
