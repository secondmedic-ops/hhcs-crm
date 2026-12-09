// A case passed to the coordinator (pending_with = 'coordinator') notifies that coordinator at once, never twice for
// the same hand-off and never about a hand-off to themself; with no coordinator on the case every coordinator is told.
// The Android app's push tokens (push_devices) belong to the last user who signed in on the phone.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('coordinator hand-off notice and push device registration', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const users = {
      agent: 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2',
      coord: 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2',
    };
    await db.query(`insert into profiles(id, workspace_id, full_name, role, active) values
      ($1, $3, 'Agent Handoff', 'agent', true), ($2, $3, 'Coord Handoff', 'coordinator', true)`, [users.agent, users.coord, ws]);

    async function as(user, sql, params = []) {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [users[user]]);
      await db.exec('set role caredesk_app');
      try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
    }
    const handoffs = async () => (await db.query(`select user_id, role::text as role, title, link from notifications where kind = 'case_handoff' order by created_at`)).rows;
    const clear = () => db.exec(`delete from notifications`);

    const svc = (await db.query(`select id from services where workspace_id = $1 and active and price > 0 limit 1`, [ws])).rows[0].id;
    const [{ create_enquiry: enq }] = await as('agent', `select create_enquiry($1::jsonb)`, [JSON.stringify({
      patient: { full_name: 'Handoff Patient', mobile: '9855500011' }, caller_name: 'Self', caller_relation: 'self', consent: true,
      service_ids: [svc], service_location: 'home',
    })]);
    const cid = enq.case_id;
    // a new enquiry forwarded to a coordinator for review: one notice per person, the hand-off notice adds none
    const perUser = (await db.query(`select user_id, count(*)::int n from notifications where link = $1 and user_id is not null group by 1`, ['/cases/' + cid])).rows;
    expect(perUser.every((r) => r.n === 1)).toBe(true);
    await db.exec(`update cases set coordinator_id = '${users.coord}' where id = '${cid}'`);
    const [{ case_no: caseNo }] = (await db.query(`select case_no from cases where id = $1`, [cid])).rows;

    // the case is with the agent; the agent passes it to the coordinator: one notice, to the case's coordinator
    await as('agent', `select set_case_task($1, 'agent_task', null)`, [cid]);
    await clear();
    await as('agent', `select set_case_task($1, 'coordinator_task', 'Please review')`, [cid]);
    expect(await handoffs()).toEqual([{ user_id: users.coord, role: null, title: 'Case passed to you · ' + caseNo, link: '/cases/' + cid }]);

    // passed again while already with the coordinator: no second notice
    await as('agent', `select set_case_task($1, 'coordinator_task', 'Again')`, [cid]);
    expect((await handoffs()).length).toBe(1);

    // the coordinator moving the case to themself is not told
    await as('coord', `select set_case_task($1, 'agent_task', null)`, [cid]);
    await clear();
    await as('coord', `select set_case_task($1, 'coordinator_task', null)`, [cid]);
    expect(await handoffs()).toEqual([]);

    // a notice the hand-off already wrote for that coordinator and case (send back, reassign ...) is not repeated
    await as('coord', `select set_case_task($1, 'agent_task', null)`, [cid]);
    await clear();
    await db.query(`insert into notifications(workspace_id, user_id, kind, title, link) values ($1, $2, 'warning', 'Case sent back by agent', $3)`,
      [ws, users.coord, '/cases/' + cid]);
    await as('agent', `select set_case_task($1, 'coordinator_task', null)`, [cid]);
    expect(await handoffs()).toEqual([]);

    // no coordinator on the case: every coordinator is told (role notice)
    await as('coord', `select set_case_task($1, 'agent_task', null)`, [cid]);
    await db.exec(`update cases set coordinator_id = null where id = '${cid}'`);
    await clear();
    await as('agent', `select set_case_task($1, 'coordinator_task', null)`, [cid]);
    expect(await handoffs()).toEqual([{ user_id: null, role: 'coordinator', title: 'Case waiting for a coordinator · ' + caseNo, link: '/cases/' + cid }]);

    // push devices: a token belongs to the last user who signed in on the phone; only they see or remove it
    const token = 'fcm-token-' + 'x'.repeat(40);
    await as('coord', `select register_push_device($1, 'android')`, [token]);
    expect((await as('coord', `select user_id from push_devices`)).map((r) => r.user_id)).toEqual([users.coord]);
    await as('agent', `select register_push_device($1, 'android')`, [token]);
    expect(await as('coord', `select user_id from push_devices`)).toEqual([]);
    expect((await db.query(`select user_id from push_devices`)).rows).toEqual([{ user_id: users.agent }]);
    await as('coord', `select unregister_push_device($1)`, [token]);
    expect((await db.query(`select count(*)::int n from push_devices`)).rows[0].n).toBe(1);
    await as('agent', `select unregister_push_device($1)`, [token]);
    expect((await db.query(`select count(*)::int n from push_devices`)).rows[0].n).toBe(0);
    await expect(as('agent', `select register_push_device('short', 'android')`)).rejects.toThrow(/Invalid device token/);
    await expect(as('agent', `insert into push_devices(workspace_id, user_id, token) values ($1, $2, $3)`, [ws, users.agent, token])).rejects.toThrow();
  } finally {
    await db.close();
  }
});
