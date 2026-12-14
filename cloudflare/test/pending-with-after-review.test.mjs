import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('pending_with updates correctly after review and manual hand-off', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await db.exec(readFileSync(join(dir, f), 'utf8'));
    }

    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const users = {
      agent: 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1',
      coord: 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1',
      disp: 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1',
    };

    await db.query(
      `insert into profiles(id, workspace_id, full_name, role, active) values
        ($1,$3,'Agent Review','agent',true),
        ($2,$3,'Coord Review','coordinator',true),
        ($4,$3,'Dispatcher Review','dispatcher',true)`,
      [users.agent, users.coord, ws, users.disp]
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

    const svc = (await db.query(`select id from services where workspace_id = $1 and active and price > 0 limit 1`, [ws])).rows[0].id;

    // 1. Create enquiry as agent
    const [{ create_enquiry: enq }] = await as('agent', `select create_enquiry($1::jsonb)`, [
      JSON.stringify({
        patient: { full_name: 'Review Patient', mobile: '9855566677' },
        caller_name: 'Self', caller_relation: 'self', consent: true,
        service_ids: [svc], service_location: 'home',
      }),
    ]);
    const cid = enq.case_id;

    // Assign coordinator
    await db.exec(`update cases set coordinator_id = '${users.coord}' where id = '${cid}'`);

    // Check pending_with is coordinator
    let [vRow] = (await as('agent', `select pending_with, current_step from v_cases where id = $1`, [cid]));
    expect(vRow.pending_with).toBe('coordinator');

    // Log call so review can complete
    await db.exec(`insert into calls (workspace_id, case_id, direction, status, customer_number) values ('${ws}', '${cid}', 'inbound', 'completed', '+919855566677')`);

    // 2. Coordinator review "Confirmed, provide service": the case goes to the Dispatcher, not the agent (20261214130000)
    await as('coord', `select coordinator_complete_review($1, $2::jsonb)`, [cid, JSON.stringify({ note: 'Reviewed', outcome: 'confirm_service' })]);
    [vRow] = (await as('agent', `select pending_with, pending_manual, pending_with_user, owner_id from v_cases where id = $1`, [cid]));
    expect(vRow).toMatchObject({ pending_with: 'dispatcher', pending_manual: true });
    const dispCount = (await db.query(`select count(*)::int as n from profiles where workspace_id = $1 and role = 'dispatcher' and active`, [ws])).rows[0].n;
    expect(vRow.pending_with_user).toBe(dispCount === 1 ? users.disp : null);
    expect(vRow.owner_id).toBe(users.agent);
    const asked = (await db.query(`select title from notifications where kind = 'partner_needed' and link = $1`, ['/cases/' + cid])).rows;
    expect(asked.map((n) => n.title)).toEqual([expect.stringMatching(/^Allocate partners/)]);

    // the Dispatcher puts one partner on every service and submits: the agent holds the case again
    const prov = (await db.query(`select id from providers where workspace_id = $1 and active order by code limit 1`, [ws])).rows[0].id;
    for (const { id } of (await db.query(`select id from case_items where case_id = $1 and not excluded`, [cid])).rows) {
      await as('disp', `select choose_custom_partner($1, $2, 700, 'Standard')`, [id, prov]);
    }
    await as('disp', `select dispatcher_submit_partners($1, null)`, [cid]);
    [vRow] = (await as('agent', `select pending_with, current_step from v_cases where id = $1`, [cid]));
    expect(vRow.pending_with).toBe('agent');

    const [stepRow] = (await db.query(`select step from case_step_of($1)`, [cid])).rows;
    expect(vRow.current_step).toBe(stepRow.step);

    // 3. Manual hand-off with set_case_task
    await as('agent', `select set_case_task($1, $2, $3)`, [cid, 'coordinator_task', 'Manual hand-off test']);
    [vRow] = (await as('agent', `select pending_with, pending_manual from v_cases where id = $1`, [cid]));
    expect(vRow.pending_with).toBe('coordinator');
    expect(vRow.pending_manual).toBe(true);

    console.log('pending-with-after-review test passed successfully!');
  } finally {
    await db.close();
  }
});
