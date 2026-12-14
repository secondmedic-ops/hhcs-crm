import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('set_case_task regression: valid tasks, invalid task error handling, and v_cases sub-steps', async () => {
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
  const uid = '77777777-7777-4777-8777-777777777777';
  await db.query(`insert into profiles(id, workspace_id, role, full_name, email, active) values ($1, $2, 'agent', 'Task Agent', 'task@example.com', true)`, [uid, ws]);

  await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [uid]);
  await db.exec('set role caredesk_app');

  const svc = (await db.query(`select id from services where workspace_id = $1 and active and price > 0 limit 1`, [ws])).rows[0].id;

  const res = (await db.query('select create_enquiry($1::jsonb) as res', [JSON.stringify({
    patient: { full_name: 'Task Patient', mobile: '9866666666' },
    caller_name: 'Self', caller_relation: 'self', caller_mobile: '9866666666',
    service_location: 'home', consent: true, service_ids: [svc]
  })])).rows[0].res;

  const caseId = res.case_id;

  // 1. Valid set_case_task call
  const taskRes = (await db.query('select set_case_task($1, $2, $3) as res', [caseId, 'coordinator_task', 'Please review requirement'])).rows[0].res;
  expect(taskRes).toBeTruthy();

  // 2. Invalid task value returns error JSON without throwing
  const errRes = (await db.query('select set_case_task($1, $2, $3) as res', [caseId, 'nonsense_task', null])).rows[0].res;
  expect(errRes.error).toMatch(/Invalid task value/i);

  // 3. Query v_cases for sub-step columns
  const [vRow] = (await db.query('select pending_with, pending_with_user, pending_manual, current_step, pending_since from v_cases where id = $1', [caseId])).rows;
  expect(vRow.pending_with).toBe('coordinator');
  expect(vRow.pending_manual).toBe(true);
  expect(vRow.current_step).toBeTruthy();
  expect(vRow.pending_since).toBeTruthy();

  // 4. The screen's "Dispatcher" hand-off is accepted; an old BMM hand-off goes to the Dispatcher too (20261208180000)
  for (const task of ['dispatcher_task', 'bmm_task']) {
    const r = (await db.query('select set_case_task($1, $2, $3) as res', [caseId, task, 'Partner work'])).rows[0].res;
    expect(r.error).toBeUndefined();
    expect((await db.query('select pending_with from v_cases where id = $1', [caseId])).rows[0].pending_with).toBe('dispatcher');
  }
});
