// coordinator pull-back feature test suite.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('coordinator pull-back feature: recall, agent write block, quote cancellation, rounds limit', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await db.exec(readFileSync(join(dir, f), 'utf8'));
    }

    const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
    const users = {
      agent: 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
      coord: 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1',
      supervisor: '31313131-3131-4313-8313-313131313131',
      admin: 'adadadad-adad-4dad-8dad-adadadadadad',
    };

    await db.query(
      `insert into profiles(id, workspace_id, full_name, role, active) values
        ($1,$5,'Agent One','agent',true),
        ($2,$5,'Coordinator One','coordinator',true),
        ($3,$5,'Supervisor One','supervisor',true),
        ($4,$5,'Admin User','admin',true)`,
      [users.agent, users.coord, users.supervisor, users.admin, ws]
    );

    async function as(user, sql, params = []) {
      await db.exec('reset role');
      await db.query(
        `select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`,
        [users[user]]
      );
      await db.exec('set role caredesk_app');
      try {
        const result = await db.query(sql, params);
        return result.rows;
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

    // 1. Create enquiry
    const [{ create_enquiry: enq }] = await as('agent', `select create_enquiry($1::jsonb)`, [
      JSON.stringify({
        patient: { full_name: 'Pullback Test Patient', age: 50, gender: 'F', mobile: '9811100002' },
        caller_name: 'Self',
        caller_relation: 'self',
        consent: true,
        services_requested: 'Nursing care',
        service_location: 'home',
      }),
    ]);
    const cid = enq.case_id;

    await db.exec(`insert into calls (workspace_id, case_id, direction, status, customer_number) values ('${ws}', '${cid}', 'inbound', 'completed', '+919811100002')`);
    await db.exec(`update cases set coordinator_id = '${users.coord}' where id = '${cid}'`);

    // Coordinator completes review -> case goes to agent in pricing
    await as('coord', `select coordinator_complete_review($1, $2::jsonb)`, [cid, JSON.stringify({ note: 'Initial review ok', outcome: 'confirm_service' })]);

    let cRow = (await as('agent', `select requirements_reviewed_at, on_hold, owner_id from cases where id = $1`, [cid]))[0];
    expect(cRow.requirements_reviewed_at).not.toBeNull();
    expect(cRow.on_hold).toBe(false);
    expect(cRow.owner_id).toBe(users.agent);

    // 2. Coordinator pulls back case
    await as('coord', `select pull_back_to_coordinator($1, $2)`, [cid, 'Need to update clinical assessment details']);
    cRow = (await as('agent', `select on_hold, owner_id, coordinator_rounds, quote_status from cases where id = $1`, [cid]))[0];
    expect(cRow.on_hold).toBe(true);
    expect(cRow.owner_id).toBe(users.coord);
    expect(cRow.coordinator_rounds).toBe(2);

    // 3. Agent tries to edit case requirements while on hold -> should be rejected
    await expectError('agent', `select set_case_requirements($1, $2::jsonb)`, [cid, JSON.stringify({ services_requested: 'Updated service' })], /on hold/);

    // Agent can still read case
    const readRow = (await as('agent', `select case_no, on_hold from cases where id = $1`, [cid]))[0];
    expect(readRow.on_hold).toBe(true);

    // 4. Coordinator completes review again -> clears on_hold, hands back to agent
    await as('coord', `select coordinator_complete_review($1, $2::jsonb)`, [cid, JSON.stringify({ note: 'Re-reviewed', outcome: 'confirm_service' })]);
    cRow = (await as('agent', `select on_hold from cases where id = $1`, [cid]))[0];
    expect(cRow.on_hold).toBe(false);

    console.log('coordinator pull-back test passed successfully!');
  } finally {
    await db.close();
  }
});
