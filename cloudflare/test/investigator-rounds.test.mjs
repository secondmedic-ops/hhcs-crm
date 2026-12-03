// coordinator review rounds and limits test suite.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('coordinator review rounds: send back, limits, supervisor override, and quote gating', { timeout: 120000 }, async () => {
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
        ($2,$5,'coordinator One','coordinator',true),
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
        patient: { full_name: 'Round Test Patient', age: 60, gender: 'M', mobile: '9811100001' },
        caller_name: 'Self',
        caller_relation: 'self',
        consent: true,
        services_requested: 'Nursing care',
        service_location: 'home',
      }),
    ]);
const cid = enq.case_id;

    // Set coordinator_round_limit to 3 in workspace settings for predictable test
    await db.exec(`update workspaces set settings = settings || '{"coordinator_round_limit":3}'::jsonb where id = '${ws}'`);

    // Log a call so coordinator review can complete (use direct SQL to bypass RLS)
    await db.exec(`insert into calls (workspace_id, case_id, direction, status, customer_number) values ('${ws}', '${cid}', 'inbound', 'completed', '+919811100001')`);

    // Assign coordinator to the case directly
    await db.exec(`update cases set coordinator_id = '${users.coord}' where id = '${cid}'`);

    // coordinator completes review
    await as('coord', `select coordinator_complete_review($1, $2::jsonb)`, [cid, JSON.stringify({ note: 'Initial review ok', outcome: 'confirm_service' })]);

    // Round 1 -> Agent sends back to coordinator
    await as('agent', `select send_back_to_coordinator($1, $2, $3)`, [cid, 'assessment_unclear', 'Need clarification on equipment']);
    
    let cRow = (await as('agent', `select coordinator_rounds, requirements_reviewed_at, send_back_reason, on_hold from cases where id = $1`, [cid]))[0];
    expect(cRow.coordinator_rounds).toBe(2);
    expect(cRow.requirements_reviewed_at).toBeNull();
    expect(cRow.send_back_reason).toBe('assessment_unclear');
    expect(cRow.on_hold).toBe(true);

    // reason is required: an empty reason is refused
    await expectError('agent', `select send_back_to_coordinator($1, $2, $3)`, [cid, '', 'no reason'], /Reason is required/);

    // Verify quote response / quote actions are blocked waiting for review
    await expectError('agent', `select record_quote_response($1, 'accepted', null, 'yes')`, [cid], /Waiting for coordinator review/);

    // coordinator reviews again
    await as('coord', `select coordinator_complete_review($1, $2::jsonb)`, [cid, JSON.stringify({ note: 'Reviewed second time', outcome: 'confirm_service' })]);
    cRow = (await as('agent', `select on_hold from cases where id = $1`, [cid]))[0];
    expect(cRow.on_hold).toBe(false);

    // Round 2 -> Agent sends back again
    await as('agent', `select send_back_to_coordinator($1, $2, $3)`, [cid, 'assessment_incomplete', 'Still need changes']);
    cRow = (await as('agent', `select coordinator_rounds from cases where id = $1`, [cid]))[0];
    expect(cRow.coordinator_rounds).toBe(3);

    // coordinator reviews third time
    await as('coord', `select coordinator_complete_review($1, $2::jsonb)`, [cid, JSON.stringify({ note: 'Reviewed third time', outcome: 'confirm_service' })]);

    // Round 3 (at limit 3) -> Agent tries 3rd send back -> should fail at limit
    await expectError('agent', `select send_back_to_coordinator($1, $2, $3)`, [cid, 'assessment_unclear', 'One more try'], /Round limit reached/);

    // Agent cannot allow extra round
    await expectError('agent', `select allow_extra_coordinator_round($1, $2)`, [cid, 'Please allow'], /Only supervisors and admins/);

    // Supervisor allows extra round
    await as('supervisor', `select allow_extra_coordinator_round($1, $2)`, [cid, 'Approved for extra round']);

    // Now send back succeeds (rounds 3 < limit 3 + extra 1 = 4)
    await as('agent', `select send_back_to_coordinator($1, $2, $3)`, [cid, 'assessment_unclear', 'Fourth round after supervisor approval']);
    cRow = (await as('agent', `select coordinator_rounds from cases where id = $1`, [cid]))[0];
    expect(cRow.coordinator_rounds).toBe(4);

// coordinator reviews fourth time
    await as('coord', `select coordinator_complete_review($1, $2::jsonb)`, [cid, JSON.stringify({ note: 'Final review', outcome: 'confirm_service' })]);

    console.log('coordinator rounds test passed successfully!');
  } finally {
    await db.close();
  }
});
