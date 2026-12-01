// Test suite for: Console case submission fixes
// 1. Server-side consent enforcement
// 2. Known patient address resolution from patients record
// 3. Double-submission / concurrent idempotency guard
// 4. Multi-item payload without duplicate case_items
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('console case submission: consent, address resolution, idempotency, items', { timeout: 120_000 }, async () => {
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0];
  const wsId = ws.id;

  const agentId = '80000000-0000-4000-8000-000000000001';
  const docId = '80000000-0000-4000-8000-000000000003';

  await db.query(
    `insert into profiles (id, workspace_id, full_name, email, role, phone, active) values
      ($1, $2, 'Agent Test', 'agent.test@test.local', 'agent', '+919820000071', true),
      ($3, $2, 'Dr. Ward', 'doc.ward@test.local', 'ward_doctor', '+919820000072', true)`,
    [agentId, wsId, docId]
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

  // 1. Consent enforcement: consent: false throws exception
  await expect(asUser(agentId, `select create_enquiry($1::jsonb) as res;`, [JSON.stringify({
    service_location: 'home',
    patient: { full_name: 'No Consent Patient', mobile: '+919820000073', address: '10 Marine Lines', pincode: '400020' },
    caller_name: 'Caller',
    caller_relation: 'self',
    consent: false,
  })])).rejects.toThrow('Caller verbal consent is required to create an enquiry');

  // 2. Known patient address resolution: patient with address on file
  const patRows = await db.query(
    `insert into patients (workspace_id, full_name, mobile, address, pincode, created_by)
     values ($1, 'Known File Patient', '+919820000074', 'Flat 4B, Worli Sea Face', '400018', $2)
     returning id`,
    [wsId, agentId]
  );
  const knownPatId = patRows.rows[0].id;

  // Passing patient_id without address in payload resolves the address from patients table
  const outKnown = await asUser(agentId, `select create_enquiry($1::jsonb) as res;`, [JSON.stringify({
    service_location: 'home',
    patient: { patient_id: knownPatId, address: '', pincode: '' },
    caller_name: 'Known Relative',
    caller_relation: 'daughter',
    consent: true,
  })]);
  const knownCaseId = outKnown[0].res.case_id;
  const knownCase = (await db.query(`select address, pincode, patient_id from cases where id = $1`, [knownCaseId])).rows[0];
  expect(knownCase.patient_id).toBe(knownPatId);
  expect(knownCase.address).toBe('Flat 4B, Worli Sea Face');
  expect(knownCase.pincode).toBe('400018');

  // 3. Idempotency & double-submission deduplication within 5-second window
  const outDup = await asUser(agentId, `select create_enquiry($1::jsonb) as res;`, [JSON.stringify({
    service_location: 'home',
    patient: { patient_id: knownPatId, address: '' },
    caller_name: 'Known Relative',
    caller_relation: 'daughter',
    consent: true,
  })]);
  expect(outDup[0].res.duplicate).toBe(true);
  expect(outDup[0].res.case_id).toBe(knownCaseId);

  // 4. Linked call idempotency
  const callRow = (await db.query(
    `insert into calls (workspace_id, direction, customer_number, status)
     values ($1, 'inbound', '+919820000075', 'answered') returning id`,
    [wsId]
  )).rows[0];
  const callId = callRow.id;

  const outCall1 = await asUser(agentId, `select create_enquiry($1::jsonb) as res;`, [JSON.stringify({
    service_location: 'home',
    call_id: callId,
    patient: { full_name: 'Call Patient', mobile: '+919820000075', address: '22 Bandra West', pincode: '400050' },
    caller_name: 'Call Patient',
    caller_relation: 'self',
    consent: true,
  })]);
  const callCaseId = outCall1[0].res.case_id;

  // Second call with same call_id returns existing case
  const outCall2 = await asUser(agentId, `select create_enquiry($1::jsonb) as res;`, [JSON.stringify({
    service_location: 'home',
    call_id: callId,
    patient: { full_name: 'Call Patient', mobile: '+919820000075', address: '22 Bandra West', pincode: '400050' },
    caller_name: 'Call Patient',
    caller_relation: 'self',
    consent: true,
  })]);
  expect(outCall2[0].res.duplicate).toBe(true);
  expect(outCall2[0].res.case_id).toBe(callCaseId);

  // 5. Multi-item payload does not duplicate when both items and service_ids are passed
  const nonTimedSvc = (await db.query(`select id from services where unit not in ('day','month','week','shift') and active = true limit 1`)).rows[0].id;
  const timedSvc = (await db.query(`select id from services where unit in ('day','month','week','shift') and active = true limit 1`)).rows[0].id;

  const outItems = await asUser(agentId, `select create_enquiry($1::jsonb) as res;`, [JSON.stringify({
    service_location: 'home',
    patient: { full_name: 'Items Patient', mobile: '+919820000076', address: '55 Dadar East', pincode: '400014' },
    caller_name: 'Items Patient',
    caller_relation: 'self',
    consent: true,
    service_ids: [nonTimedSvc, timedSvc],
    items: [
      { service_id: nonTimedSvc, qty: 1, period_days: null },
      { service_id: timedSvc, qty: 1, period_days: 15 }
    ]
  })]);
  const itemsCaseId = outItems[0].res.case_id;
  const itemsCount = (await db.query(`select count(*)::int as cnt from case_items where case_id = $1`, [itemsCaseId])).rows[0].cnt;
  expect(itemsCount).toBe(2);

  // 6. Ward doctor direct call refused
  await expect(asUser(docId, `select create_enquiry($1::jsonb);`, [JSON.stringify({
    service_location: 'hospital',
    branch: 'Mahim',
    patient: { full_name: 'Ward Doc Patient', mobile: '+919820000077' },
    caller_name: 'Dr. Ward',
    caller_relation: 'doctor',
    consent: true,
  })])).rejects.toThrow('Not allowed for your role');
});
