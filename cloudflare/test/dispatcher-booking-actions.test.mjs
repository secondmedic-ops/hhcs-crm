// The Dispatcher does the Booking work on a partner-served case: assigns and reassigns field staff and submits the case
// to another partner (migration 20261209190000_dispatcher_booking_actions; confirming the partner's person is covered in
// ship4-assigned-person). Roles outside operations are still refused.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('the Dispatcher assigns and reassigns field staff and refers a partner case', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const users = {
      disp: 'd4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4',
      accounts: 'e4e4e4e4-e4e4-4e4e-8e4e-e4e4e4e4e4e4',
      staffA: 'f4f4f4f4-f4f4-4f4f-8f4f-f4f4f4f4f4f1',
      staffB: 'f4f4f4f4-f4f4-4f4f-8f4f-f4f4f4f4f4f2',
    };
    await db.query(`insert into profiles(id, workspace_id, full_name, role, active, skills) values
      ($1, $5, 'Dispatcher Booking', 'dispatcher', true, '{}'::text[]),
      ($2, $5, 'Accounts Booking', 'accounts', true, '{}'::text[]),
      ($3, $5, 'Attendant A', 'eldercare_attendant', true, array['eldercare']::text[]),
      ($4, $5, 'Attendant B', 'eldercare_attendant', true, array['eldercare']::text[])`,
    [users.disp, users.accounts, users.staffA, users.staffB, ws]);

    async function as(user, sql, params = []) {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [users[user]]);
      await db.exec('set role caredesk_app');
      try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
    }

    const [{ id: pid }] = (await db.query(`insert into patients(workspace_id, full_name, mobile) values ($1, 'Booking Patient', '9820033333') returning id`, [ws])).rows;
    const [{ id: cid }] = (await db.query(`insert into cases(workspace_id, patient_id, case_no, booking_confirmed_at, stage, order_status)
      values ($1, $2, 'HHC-261209-09901', now(), 'booking', 'unassigned') returning id`, [ws, pid])).rows;
    const prov = Object.fromEntries((await db.query(`select id, code from providers where workspace_id = $1`, [ws])).rows.map((p) => [p.code, p.id]));
    await db.query(`insert into case_referrals(workspace_id, case_id, provider_id, categories, status, auto)
      values ($1, $2, $3, '{"caretaker_attendant"}', 'accepted', true)`, [ws, cid, prov.BMM]);

    // the Dispatcher sees the partner case and assigns SecondMedic field staff to it
    expect((await as('disp', `select can_see_case($1) ok`, [cid]))[0].ok).toBe(true);
    const slot = new Date(Date.now() + 3 * 3600e3).toISOString();
    const [{ assign_staff: asg }] = await as('disp', `select assign_staff($1, $2, 'eldercare', $3)`, [cid, users.staffA, slot]);
    expect((await db.query(`select staff_id, status from assignments where id = $1`, [asg])).rows[0]).toEqual({ staff_id: users.staffA, status: 'assigned' });

    // ... reassigns it with a reason
    const [{ reassign_staff: asg2 }] = await as('disp', `select reassign_staff($1, $2, $3, 'staff_unavailable', $4, 'Attendant A on leave')`, [cid, asg, users.staffB, slot]);
    expect((await db.query(`select staff_id from assignments where id = $1`, [asg2])).rows[0].staff_id).toBe(users.staffB);

    // ... and the Dispatcher can submit the case to another partner
    const other = Object.entries(prov).find(([code]) => !['SM', 'BMM'].includes(code));
    if (other) {
      await as('disp', `select refer_case($1, $2, 'Second partner for the night shift')`, [cid, other[1]]);
      expect((await db.query(`select count(*)::int n from case_referrals where case_id = $1 and provider_id = $2`, [cid, other[1]])).rows[0].n).toBe(1);
    }

    // a role outside operations still cannot assign
    await expect(as('accounts', `select assign_staff($1, $2, 'eldercare', $3)`, [cid, users.staffA, slot]))
      .rejects.toThrow(/only agents, the Dispatcher or supervisors assign field staff/i);
  } finally {
    await db.close();
  }
});
