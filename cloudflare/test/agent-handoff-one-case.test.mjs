// 1. A case passed to the agent (pending_with = 'agent') notifies that agent with a 'case_handoff' notice (the card on
//    their screen), once per hand-off and never about their own.
// 2. A mobile number has at most one open case: a second click on Create returns the open case.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('agent hand-off notice; one open case per mobile number', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const users = {
      agent: 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3',
      coord: 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3',
      sup: 'd3d3d3d3-d3d3-4d3d-8d3d-d3d3d3d3d3d3',
    };
    await db.query(`insert into profiles(id, workspace_id, full_name, role, active) values
      ($1, $4, 'Agent One', 'agent', true), ($2, $4, 'Coord One', 'coordinator', true), ($3, $4, 'Sup One', 'supervisor', true)`,
    [users.agent, users.coord, users.sup, ws]);

    async function as(user, sql, params = []) {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [users[user]]);
      await db.exec('set role caredesk_app');
      try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
    }
    const svc = (await db.query(`select id from services where workspace_id = $1 and active and price > 0 and category = 'nursing' limit 1`, [ws])).rows[0].id;
    const enquiry = async (mobile, extra = {}) => (await as('agent', `select create_enquiry($1::jsonb) r`, [JSON.stringify({
      patient: { full_name: 'One Patient', mobile }, caller_name: 'Self', caller_relation: 'self', caller_mobile: mobile, consent: true,
      service_ids: [svc], service_location: 'home', ...extra,
    })]))[0].r;
    const cases = async () => (await db.query(`select count(*)::int n from cases`)).rows[0].n;
    const agentNotes = async () => (await db.query(`select user_id, role::text as role, title, link from notifications
      where kind = 'case_handoff' and (user_id = $1 or role = 'agent') order by created_at`, [users.agent])).rows;

    // ---------- hand-off notice ----------
    const first = await enquiry('9866600011');
    const cid = first.case_id;
    expect(await agentNotes()).toEqual([]); // the agent's own new case

    // the coordinator finishes the review: the case goes back to the agent
    const passed = [{ user_id: users.agent, role: null, title: 'Case passed to you · ' + first.case_no, link: '/cases/' + cid }];
    await as('coord', `select coordinator_complete_review($1, '{"outcome":"confirm_service"}'::jsonb)`, [cid]);
    expect(await agentNotes()).toEqual(passed);

    // passed by hand, with no other notice
    await as('coord', `select set_case_task($1, 'coordinator_task', null)`, [cid]);
    await db.exec('delete from notifications');
    await as('coord', `select set_case_task($1, 'agent_task', null)`, [cid]);
    expect(await agentNotes()).toEqual(passed);

    // the agent taking it themself is not told
    await as('agent', `select set_case_task($1, 'coordinator_task', null)`, [cid]);
    await db.exec('delete from notifications');
    await as('agent', `select set_case_task($1, 'agent_task', null)`, [cid]);
    expect(await agentNotes()).toEqual([]);

    // ---------- one open case per mobile number ----------
    const before = await cases();
    // an hour later, other relation, number typed differently and another name: still the open case, nothing written
    await db.query(`alter table cases disable trigger user`);
    await db.query(`update cases set created_at = now() - interval '1 hour' where id = $1`, [cid]);
    await db.query(`alter table cases enable trigger user`);
    const again = await enquiry('+91 98666 00011', { caller_relation: 'son', patient: { full_name: 'Other Name', mobile: '098666 00011' } });
    expect(again).toMatchObject({ case_id: cid, case_no: first.case_no, duplicate: true, open_case: true, just_created: false });
    expect(await cases()).toBe(before);
    expect((await db.query(`select full_name from patients where id = $1`, [first.patient_id])).rows[0].full_name).toBe('One Patient');

    // a double click: the case just created
    const two = await enquiry('9866600022');
    expect(await enquiry('9866600022')).toMatchObject({ case_id: two.case_id, duplicate: true, just_created: true });
    // another number: a case of its own
    expect(two.case_id).not.toBe(cid);

    // the patient has no number: the caller's number counts
    const anon = { patient: { full_name: 'No Number' }, caller_relation: 'son' };
    const three = await enquiry('9866600033', anon);
    expect(three.case_id).toBeTruthy();
    expect(three.duplicate).toBeUndefined();
    expect(await enquiry('9866600033', anon)).toMatchObject({ case_id: three.case_id, duplicate: true });

    // closed or cancelled: the number can have a new case, and the old one cannot be reopened beside it
    await db.exec(`select set_config('app.rpc', 'on', false)`);
    await db.query(`update cases set stage = 'cancelled', created_at = now() - interval '1 hour' where id = $1`, [two.case_id]);
    await db.exec(`select set_config('app.rpc', '', false)`);
    const fresh = await enquiry('9866600022');
    expect(fresh.duplicate).toBeUndefined();
    expect(fresh.case_id).not.toBe(two.case_id);
    await expect(as('sup', `select reopen_case($1, 'customer called back')`, [two.case_id])).rejects.toThrow(/already has another open case/);

    // an import row for a number with an open case is refused; a closed one from the old CRM is history
    const imported = (await as('sup', `select import_cases($1::jsonb) r`, [JSON.stringify([
      { ref: 'OLD-1', patient_name: 'One Patient', mobile: '9866600011', status: 'new' },
      { ref: 'OLD-2', patient_name: 'One Patient', mobile: '9866600011', status: 'closed' },
    ])]))[0].r;
    expect(imported).toMatchObject({ imported: 1, errors: [{ ref: 'OLD-1', message: 'This mobile number already has an open case' }] });
  } finally {
    await db.close();
  }
});
