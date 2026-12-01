// Administrator permanent case delete (purge_case), slim audit entries and log retention (prune_old_logs).
import { test, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('purge_case, slim audit entries and prune_old_logs', { timeout: 120000 }, async () => {
  const db = new PGlite();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await db.exec(readFileSync(join(dir, f), 'utf8'));
    }
    const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
    const users = {
      agent: 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2',
      supervisor: '32323232-3232-4323-8323-323232323232',
      administrator: 'bdbdbdbd-bdbd-4dbd-8dbd-bdbdbdbdbdbd',
    };
    await db.query(
      `insert into profiles(id, workspace_id, full_name, role, active) values
        ($1,$4,'Agent Two','agent',true), ($2,$4,'Supervisor Two','supervisor',true), ($3,$4,'Administrator Two','administrator',true)`,
      [users.agent, users.supervisor, users.administrator, ws]
    );
    async function as(user, sql, params = []) {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [users[user]]);
      await db.exec('set role caredesk_app');
      try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
    }
    async function expectError(user, sql, params, match) {
      let err = null;
      try { await as(user, sql, params); } catch (e) { err = e; }
      expect(err?.message || '').toMatch(match);
    }
    const enquiry = async (name, mobile) => (await as('agent', `select create_enquiry($1::jsonb) as r`, [JSON.stringify({
      patient: { full_name: name, age: 70, gender: 'F', mobile }, caller_name: 'Self', caller_relation: 'self', consent: true,
      services_requested: 'Nursing care', service_location: 'home',
    })]))[0].r;

    const a = await enquiry('Purge Me', '9822200001');
    const b = await enquiry('Keep Me', '9822200002');
    const [{ patient_id: pa, case_no: caseNoA }] = (await db.query(`select patient_id, case_no from cases where id = $1`, [a.case_id])).rows;
    const [{ patient_id: pb }] = (await db.query(`select patient_id from cases where id = $1`, [b.case_id])).rows;
    expect(pa).not.toBe(pb);

    // rows that hang off case A: a call with a timeline entry, a callback, a complaint with an escalation, an access entry
    const [{ id: callA }] = (await db.query(
      `insert into calls (workspace_id, case_id, patient_id, direction, status, customer_number) values ($1,$2,$3,'inbound','completed','+919822200001') returning id`,
      [ws, a.case_id, pa])).rows;
    await db.query(`insert into interactions (workspace_id, case_id, patient_id, channel, direction, summary, call_id, occurred_at)
      values ($1,$2,$3,'phone','inbound','test',$4, now())`, [ws, a.case_id, pa, callA]);
    await as('agent', `select log_access('view_case', 'case', $1::text, '{}'::jsonb)`, [a.case_id]);

    // slim audit: an update of a personal field is masked, a delete keeps no copy of the row
    await db.query(`update patients set full_name = 'Renamed Keep' where id = $1`, [pb]);
    const [upd] = (await db.query(`select changes from audit_log where table_name='patients' and record_id=$1 and action='update' order by id desc limit 1`, [pb])).rows;
    expect(upd.changes.full_name).toEqual({ old: '(personal data)', new: '(personal data)' });
    expect(JSON.stringify(upd.changes)).not.toContain('Keep Me');

    // only an administrator, and only with a reason
    await expectError('supervisor', `select purge_case($1, 'x')`, [a.case_id], /Only an administrator/);
    await expectError('administrator', `select purge_case($1, ' ')`, [a.case_id], /reason/);

    const [{ r }] = await as('administrator', `select purge_case($1, 'Test entry') as r`, [a.case_id]);
    expect(r.case_no).toBe(caseNoA);
    expect(r.patient_deleted).toBe(true);
    const count = async (sql, p) => Number((await db.query(sql, p)).rows[0].n);
    expect(await count(`select count(*) n from cases where id=$1`, [a.case_id])).toBe(0);
    expect(await count(`select count(*) n from patients where id=$1`, [pa])).toBe(0);
    expect(await count(`select count(*) n from calls where id=$1`, [callA])).toBe(0);
    expect(await count(`select count(*) n from interactions where call_id=$1 or case_id=$2`, [callA, a.case_id])).toBe(0);
    expect(await count(`select count(*) n from audit_log where record_id = any($1::uuid[])`, [[a.case_id, pa, callA]])).toBe(0);
    expect(await count(`select count(*) n from access_log where entity_id = $1`, [a.case_id])).toBe(0);
    const [tomb] = (await db.query(`select user_id, meta from access_log where action='purge_case' order by id desc limit 1`)).rows;
    expect(tomb.user_id).toBe(users.administrator);
    expect(tomb.meta.case_no).toBe(caseNoA);
    expect(JSON.stringify(tomb.meta)).not.toContain('Purge Me');

    // the other case and patient are untouched
    expect(await count(`select count(*) n from cases where id=$1`, [b.case_id])).toBe(1);
    expect(await count(`select count(*) n from patients where id=$1`, [pb])).toBe(1);

    // a patient with another case stays
    const [{ id: c2 }] = (await db.query(`insert into cases (workspace_id, patient_id) values ($1, $2) returning id`, [ws, pb])).rows;
    const [{ r: r2 }] = await as('administrator', `select purge_case($1, 'Second case only') as r`, [c2]);
    expect(r2.patient_deleted).toBe(false);
    expect(await count(`select count(*) n from patients where id=$1`, [pb])).toBe(1);
    expect(await count(`select count(*) n from cases where id=$1`, [b.case_id])).toBe(1);

    // retention: entries older than the window go, newer stay; screens cannot call it
    await db.query(`insert into audit_log (workspace_id, table_name, action, at) values ($1, 'cases', 'old_test', now() - interval '40 days')`, [ws]);
    await db.query(`insert into access_log (workspace_id, action, meta, at) values ($1, 'old_test', '{}', now() - interval '40 days')`, [ws]);
    const [{ r: pr }] = (await db.query(`select prune_old_logs(30) as r`)).rows;
    expect(pr.audit_log).toBeGreaterThanOrEqual(1);
    expect(pr.access_log).toBeGreaterThanOrEqual(1);
    expect(await count(`select count(*) n from audit_log where action='old_test'`)).toBe(0);
    expect(await count(`select count(*) n from access_log where action='purge_case'`)).toBeGreaterThanOrEqual(1);
    await expectError('administrator', `select prune_old_logs(1)`, [], /permission denied/);
  } finally {
    await db.close();
  }
});
