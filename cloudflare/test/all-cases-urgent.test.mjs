// Test suite for: all new cases are urgent, priority selection removed, and SLA rows created
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('all new cases are urgent: create_enquiry, triggers, SLA arrival_urgent timer, and open cases check', { timeout: 120_000 }, async () => {
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id, settings from workspaces where code = 'HHC'`)).rows[0];
  const wsId = ws.id;

  // Verify workspaces settings stored open_routine_cases_count
  const countRecorded = ws.settings?.open_routine_cases_count;
  expect(countRecorded).toBeDefined();
  expect(typeof countRecorded).toBe('number');

  const agentId = '80000000-0000-4000-8000-000000000001';
  const staffId = '80000000-0000-4000-8000-000000000002';

  await db.query(
    `insert into profiles (id, workspace_id, full_name, email, role, phone, active) values
      ($1, $2, 'Agent Sita', 'agent.sita@test.local', 'agent', '+919820000051', true),
      ($3, $2, 'Nurse Gita', 'nurse.gita@test.local', 'nurse', '+919820000052', true)`,
    [agentId, wsId, staffId]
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

  // 1. create_enquiry with explicit priority = 'routine' in payload is saved as 'urgent'
  const out1 = await asUser(agentId, `
    select create_enquiry($1::jsonb) as res;
  `, [JSON.stringify({
    service_location: 'home',
    patient: { full_name: 'Patient Urgent Test 1', mobile: '+919820000053', address: '123 Test St, Bandra, Mumbai', pincode: '400050' },
    caller_name: 'Caller Test',
    caller_relation: 'self',
    priority: 'routine', // explicitly passing routine
    source_channel: 'phone',
    services_requested: 'General home visit',
    consent: true,
  })]);

  const caseId1 = out1[0].res.case_id;
  const row1 = (await db.query(`select priority, stage, sla_state from cases where id = $1`, [caseId1])).rows[0];
  expect(row1.priority).toBe('urgent');

  // 2. Direct insert into cases with priority = 'routine' is overridden to 'urgent' by trg_case_before_insert
  const patId = (await db.query(`select id from patients where workspace_id = $1 limit 1`, [wsId])).rows[0].id;
  const directInsert = (await db.query(`
    insert into cases (workspace_id, patient_id, source_channel, priority)
    values ($1, $2, 'phone', 'routine')
    returning id, priority;
  `, [wsId, patId])).rows[0];
  expect(directInsert.priority).toBe('urgent');

  // 3. Direct insert without priority defaults to 'urgent'
  const defaultInsert = (await db.query(`
    insert into cases (workspace_id, patient_id, source_channel)
    values ($1, $2, 'phone')
    returning id, priority;
  `, [wsId, patId])).rows[0];
  expect(defaultInsert.priority).toBe('urgent');

  // 4. Verify SLA timers: when assignment is inserted for case 1, arrival_urgent SLA timer is started
  await db.query(`
    insert into assignments (workspace_id, case_id, staff_id, task, status)
    values ($1, $2, $3, 'nursing', 'assigned');
  `, [wsId, caseId1, staffId]);

  const slaTimers = (await db.query(`
    select policy_key, status, started_at, due_at
    from sla_timers
    where case_id = $1;
  `, [caseId1])).rows;

  const urgentTimer = slaTimers.find((t) => t.policy_key === 'arrival_urgent');
  expect(urgentTimer).toBeDefined();
  expect(urgentTimer.status).toBe('running');

  // The due date should be created_at + 120 minutes (2 hours)
  const caseCreated = (await db.query(`select created_at from cases where id = $1`, [caseId1])).rows[0].created_at;
  const expectedDue = new Date(new Date(caseCreated).getTime() + 120 * 60 * 1000);
  const actualDue = new Date(urgentTimer.due_at);
  expect(Math.abs(actualDue.getTime() - expectedDue.getTime())).toBeLessThan(2000);

  // When staff checks in, arrival_urgent SLA is met
  await db.query(`
    update assignments
    set checkin_at = now()
    where case_id = $1 and staff_id = $2;
  `, [caseId1, staffId]);

  const metTimer = (await db.query(`
    select status, met_at
    from sla_timers
    where case_id = $1 and policy_key = 'arrival_urgent';
  `, [caseId1])).rows[0];
  expect(metTimer.status).toBe('met');
  expect(metTimer.met_at).not.toBeNull();
});
