// Test suite for hospital cases, branch addresses, pincode backfill, and set_case_requirements
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('hospital cases get branch address/pincode and allow updating pincode in set_case_requirements', { timeout: 120_000 }, async () => {
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
  const agentId = '70000000-0000-4000-8000-000000000020';

  await db.query(
    `insert into profiles (id, workspace_id, full_name, email, role, phone, active) values
      ($1, $2, 'Agent Hospital', 'agent.hosp@demo.local', 'agent', '+919820000050', true)`,
    [agentId, ws]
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

  // 1. Create a hospital case in Mahim branch
  const [res] = await asUser(agentId, `select create_enquiry($1::jsonb) as res`, [
    JSON.stringify({
      service_location: 'hospital',
      branch: 'Mahim',
      patient: {
        full_name: 'Hosp Patient Test',
        mobile: '9820555555',
      },
      caller_name: 'Caller',
      caller_relation: 'self',
      hospital_ward: 'Ward 3A',
      hospital_bed: '301',
      consent: true,
    }),
  ]);
  const caseId = res.res.case_id;

  const caseDb = (await db.query(`select service_location, branch, address, pincode from cases where id = $1`, [caseId])).rows[0];
  expect(caseDb.service_location).toBe('hospital');
  expect(caseDb.branch).toBe('Mahim');
  expect(caseDb.address).toBeTruthy();
  expect(caseDb.pincode).toBe('400016'); // Mahim branch pincode from seeded branch_addresses

  // 2. Test updating pincode/address on hospital case via set_case_requirements without changing service_location
  await asUser(agentId, `select set_case_requirements($1::uuid, $2::jsonb)`, [
    caseId,
    JSON.stringify({
      service_location: 'hospital',
      branch: 'Mahim',
      address: 'P. D. Hinduja Hospital, Mahim, Mumbai (Updated)',
      pincode: '400016',
    }),
  ]);

  const updatedDb = (await db.query(`select service_location, address, pincode from cases where id = $1`, [caseId])).rows[0];
  expect(updatedDb.service_location).toBe('hospital');
  expect(updatedDb.address).toBe('P. D. Hinduja Hospital, Mahim, Mumbai (Updated)');
  expect(updatedDb.pincode).toBe('400016');
});

test('hospital location is typed free text: no location id, branch still required', { timeout: 120_000 }, async () => {
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
  const agentId = '70000000-0000-4000-8000-000000000021';
  await db.query(
    `insert into profiles (id, workspace_id, full_name, email, role, phone, active) values
      ($1, $2, 'Agent Free Text', 'agent.freetext@demo.local', 'agent', '+919820000051', true)`,
    [agentId, ws]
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

  // 1. A typed building / floor / ward with no hospital_location_id saves as typed text
  const [res] = await asUser(agentId, `select create_enquiry($1::jsonb) as res`, [
    JSON.stringify({
      service_location: 'hospital',
      branch: 'Khar',
      patient: { full_name: 'Typed Location Patient', mobile: '9820555566' },
      caller_name: 'Caller', caller_relation: 'self',
      hospital_building: 'New building', hospital_floor: '9th floor',
      hospital_ward: 'Ward 9C', hospital_room: '912', hospital_bed: 'B-4',
      hospital_location_id: null,
      consent: true,
    }),
  ]);
  const caseId = res.res.case_id;
  const created = (await db.query(
    `select service_location, branch, hospital_location_id, hospital_building, hospital_floor, hospital_ward, hospital_room, hospital_bed
       from cases where id = $1`, [caseId]
  )).rows[0];
  expect(created.service_location).toBe('hospital');
  expect(created.branch).toBe('Khar');
  expect(created.hospital_location_id).toBeNull();
  expect(created.hospital_building).toBe('New building');
  expect(created.hospital_floor).toBe('9th floor');
  expect(created.hospital_ward).toBe('Ward 9C');
  expect(created.hospital_room).toBe('912');
  expect(created.hospital_bed).toBe('B-4');

  // 2. Editing the typed values through set_case_requirements keeps them and the branch
  await asUser(agentId, `select set_case_requirements($1::uuid, $2::jsonb)`, [
    caseId,
    JSON.stringify({
      service_location: 'hospital', branch: 'Khar',
      hospital_building: 'Old building', hospital_floor: '2nd floor',
      hospital_ward: 'Ward 2A', hospital_room: '204', hospital_bed: 'B-1',
      hospital_location_id: null,
    }),
  ]);
  const edited = (await db.query(
    `select branch, hospital_location_id, hospital_building, hospital_floor, hospital_ward, hospital_room, hospital_bed
       from cases where id = $1`, [caseId]
  )).rows[0];
  expect(edited.branch).toBe('Khar');
  expect(edited.hospital_location_id).toBeNull();
  expect(edited.hospital_building).toBe('Old building');
  expect(edited.hospital_floor).toBe('2nd floor');
  expect(edited.hospital_ward).toBe('Ward 2A');
  expect(edited.hospital_room).toBe('204');
  expect(edited.hospital_bed).toBe('B-1');

  // 3. The branch is still required for a hospital case
  await expect(asUser(agentId, `select set_case_requirements($1::uuid, $2::jsonb)`, [
    caseId, JSON.stringify({ service_location: 'hospital', branch: null }),
  ])).rejects.toThrow(/Pick the hospital branch/i);
});
