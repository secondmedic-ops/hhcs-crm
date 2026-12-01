import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('agent reassign investigator workflow and security', { timeout: 60000 }, async () => {
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
  const users = {
    agent1: '11111111-1111-1111-1111-111111111111',
    agent2: '22222222-2222-2222-2222-222222222222',
    coord1: '33333333-3333-3333-3333-333333333333',
    coord2: '44444444-4444-4444-4444-444444444444',
    inactiveCoord: '55555555-5555-5555-5555-555555555555',
    prov: '66666666-6666-6666-6666-666666666666',
  };

  const smProv = (await db.query(`select id from providers where workspace_id=$1 and code='SM'`, [ws])).rows[0].id;

  await db.query(`insert into profiles(id, workspace_id, full_name, role, active) values
    ($1::uuid, $6::uuid, 'Agent One', 'agent'::app_role, true),
    ($2::uuid, $6::uuid, 'Agent Two', 'agent'::app_role, true),
    ($3::uuid, $6::uuid, 'Coord One', 'investigator'::app_role, true),
    ($4::uuid, $6::uuid, 'Coord Two', 'investigator'::app_role, true),
    ($5::uuid, $6::uuid, 'Inactive Coord', 'investigator'::app_role, false)`,
    [users.agent1, users.agent2, users.coord1, users.coord2, users.inactiveCoord, ws]);

  await db.query(`insert into profiles(id, workspace_id, full_name, role, active, provider_id) values
    ($1::uuid, $2::uuid, 'Prov One', 'provider'::app_role, true, $3::uuid)`,
    [users.prov, ws, smProv]);

  async function as(user, sql, params = []) {
    await db.exec('reset role');
    await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [users[user]]);
    await db.exec('set role caredesk_app');
    try {
      return await db.transaction(async (tx) => (await tx.query(sql, params)).rows);
    } finally { await db.exec('reset role'); }
  }

  // 1. Test investigator_directory
  const dirs = await as('agent1', `select * from investigator_directory()`);
  expect(dirs.length).toBeGreaterThanOrEqual(2);

  // Create an enquiry as agent1 (stage = enquiry)
  const [{ create_enquiry: enq }] = await as('agent1', `select create_enquiry($1::jsonb)`, [JSON.stringify({
    patient: { full_name: 'Test Patient', age: 50, gender: 'M', mobile: '9820098200', address: 'Test Addr', pincode: '400058' },
    caller_name: 'Caller', caller_relation: 'self', caller_mobile: '9820098200', services_requested: 'Nursing',
    consent: true, service_ids: [],
  })]);

  const cid = enq.case_id;

  // 2. Other agent (agent2) cannot reassign investigator
  await expect(as('agent2', `select agent_reassign_investigator($1::uuid, $2::uuid, $3::text)`, [cid, users.coord2, 'Shift coverage'])).rejects.toThrow();

  // 3. Reason required
  await expect(as('agent1', `select agent_reassign_investigator($1::uuid, $2::uuid, $3::text)`, [cid, users.coord2, '   '])).rejects.toThrow();

  // 4. Refused for non-investigator or inactive target
  await expect(as('agent1', `select agent_reassign_investigator($1::uuid, $2::uuid, $3::text)`, [cid, users.agent2, 'Test'])).rejects.toThrow();
  await expect(as('agent1', `select agent_reassign_investigator($1::uuid, $2::uuid, $3::text)`, [cid, users.inactiveCoord, 'Test'])).rejects.toThrow();

  // 5. Allowed in enquiry (agent1 as intake agent)
  const [{ agent_reassign_investigator: res1 }] = await as('agent1', `select agent_reassign_investigator($1::uuid, $2::uuid, $3::text)`, [cid, users.coord2, 'Workload balancing']);
  expect(res1.ok).toBe(true);

  // Verify handoff row written
  const handoffs = await as('agent1', `select * from case_handoffs where case_id = $1::uuid`, [cid]);
  expect(handoffs.length).toBe(1);
  expect(handoffs[0].kind).toBe('investigator_changed');
  expect(handoffs[0].to_user).toBe(users.coord2);

  // 6. Advance case to pricing (using db.exec with rpc_on) and reassign investigator as coord2 (owner/coord)
  await db.exec(`select rpc_on(); update cases set stage = 'pricing' where id = '${cid}';`);
  const [{ agent_reassign_investigator: res2 }] = await as('coord2', `select agent_reassign_investigator($1::uuid, $2::uuid, $3::text)`, [cid, users.coord1, 'Coverage change']);
  expect(res2.ok).toBe(true);

  // 7. Advance case to booking (using db.exec with rpc_on) and reassign investigator should be refused
  await db.exec(`select rpc_on(); update cases set stage = 'booking' where id = '${cid}';`);
  await expect(as('coord1', `select agent_reassign_investigator($1::uuid, $2::uuid, $3::text)`, [cid, users.coord2, 'Too late'])).rejects.toThrow();

  // 8. Provider cannot read case_handoffs (RLS returns empty)
  const provHandoffs = await as('prov', `select * from case_handoffs where case_id = $1::uuid`, [cid]);
  expect(provHandoffs).toEqual([]);
});
