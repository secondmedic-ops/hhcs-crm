import { test, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('case assignment: the investigator and owner given a case are notified, never about their own assignment', async () => {
  const db = await PGlite.create();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
  const coord = '22222222-2222-2222-2222-222222222222';
  const coord2 = '22222222-2222-2222-2222-222222222223';
  const supervisor = '33333333-3333-3333-3333-333333333333';
  const agent = '55555555-5555-5555-5555-555555555555';
  for (const [id, name, role] of [[coord, 'Farhan investigator', 'investigator'], [coord2, 'Rahul investigator', 'investigator'],
    [supervisor, 'Meera Supervisor', 'supervisor'], [agent, 'Priya Agent', 'agent']]) {
    await db.query(`insert into profiles(id, workspace_id, full_name, role) values ($1, $2, $3, $4)`, [id, ws, name, role]);
  }
  const [{ id: pid }] = (await db.query(`insert into patients(workspace_id, full_name, mobile) values ($1, 'Patient 1', '9820000001') returning id`, [ws])).rows;

  async function as(user, sql, params = []) {
    await db.exec('reset role');
    await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [user]);
    await db.exec('set role caredesk_app');
    try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
  }
  const notes = async (user) => (await db.query(`select kind, title, link from notifications where user_id = $1 order by created_at`, [user])).rows;

  // the agent who opens the case owns it: no notification to themself
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [agent]);
  const [{ id: caseId }] = (await db.query(`insert into cases(workspace_id, patient_id, owner_id, stage) values ($1, $2, $3, 'enquiry') returning id`, [ws, pid, agent])).rows;
  await db.query(`select set_config('request.jwt.claim.sub', '', false)`);
  expect(await notes(agent)).toEqual([]);
  const [{ case_no: caseNo }] = (await db.query(`select case_no from cases where id = $1`, [caseId])).rows;

  // a supervisor assigns the Care investigator SPOC
  await as(supervisor, `select assign_investigator($1, $2)`, [caseId, coord]);
  expect(await notes(coord)).toEqual([{ kind: 'case_assignment', title: 'Case assigned to you · ' + caseNo, link: '/cases/' + caseId }]);

  // the same investigator again: no second notification; a different one is told
  await as(supervisor, `select assign_investigator($1, $2)`, [caseId, coord]);
  await as(supervisor, `select assign_investigator($1, $2)`, [caseId, coord2]);
  expect((await notes(coord)).length).toBe(1);
  expect((await notes(coord2)).length).toBe(1);

  // a investigator who takes the case themself is not notified
  await as(coord, `select assign_investigator($1, $2)`, [caseId, coord]);
  expect((await notes(coord)).length).toBe(1);

  // handing ownership to someone else notifies them
  await db.query(`update cases set owner_id = $2 where id = $1`, [caseId, supervisor]);
  expect((await notes(supervisor)).map((n) => n.title)).toEqual(['Case assigned to you · ' + caseNo]);
}, 120000);
