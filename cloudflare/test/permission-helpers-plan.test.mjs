// The permission helpers run dozens of times in every query. As LANGUAGE sql they are planned again at every place in
// every query (screens were slow, 11 Dec 2026); as plpgsql the plan is kept. A migration that rewrites one must keep it.
import { test, expect } from 'vitest';
import { createTestDb, migrationTexts } from './pglite.mjs';

const HELPERS = ['can_see_case', 'has_role', 'has_role', 'integration_principal', 'is_user_admin', 'mask_mobile', 'me_provider', 'me_provider_categories', 'me_role', 'me_ws', 'ws_today'];

test('permission helpers keep their plans and their protection', async () => {
  const db = await createTestDb();
  try {
    for (const sql of migrationTexts()) await db.exec(sql);
    const rows = (await db.query(`select p.proname, l.lanname, p.prosecdef, p.provolatile, coalesce(array_to_string(p.proconfig, ','), '') cfg,
        has_function_privilege('caredesk_app', p.oid, 'EXECUTE') app
      from pg_proc p join pg_language l on l.oid = p.prolang
      where p.pronamespace = 'public'::regnamespace and p.proname = any($1) order by p.proname`, [HELPERS])).rows;
    expect(rows.map((r) => r.proname)).toEqual(HELPERS);
    for (const r of rows) {
      expect([r.proname, r.lanname]).toEqual([r.proname, 'plpgsql']);
      expect([r.proname, r.prosecdef]).toEqual([r.proname, r.proname !== 'mask_mobile']);
      expect([r.proname, r.provolatile]).toEqual([r.proname, r.proname === 'mask_mobile' ? 'i' : 's']);
      expect(r.cfg).toContain('search_path=');
      expect([r.proname, r.app]).toEqual([r.proname, true]);
    }
  } finally {
    await db.close();
  }
}, 120000);

test('a kept plan never carries one user over to the next on the same connection', async () => {
  const db = await createTestDb();
  try {
    for (const sql of migrationTexts()) await db.exec(sql);
    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const agent = '50000000-0000-4000-8000-000000000001', doctor = '50000000-0000-4000-8000-000000000002';
    await db.query(`insert into profiles (id, workspace_id, full_name, email, role, active) values
      ($1, $3, 'Agent', 'plan-a@test.local', 'agent', true), ($2, $3, 'Doctor', 'plan-d@test.local', 'doctor', true)`, [agent, doctor, ws]);
    const who = async (uid) => {
      await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [uid ?? '']);
      return (await db.query(`select me_role()::text role, has_role('agent'::text) is_agent, me_ws() is not null ws`)).rows[0];
    };
    for (let i = 0; i < 8; i++) { // more than 5 runs, after which Postgres settles on one shared plan
      expect(await who(agent)).toEqual({ role: 'agent', is_agent: true, ws: true });
      expect(await who(doctor)).toEqual({ role: 'doctor', is_agent: false, ws: true });
      expect(await who(null)).toEqual({ role: null, is_agent: false, ws: false });
    }
  } finally {
    await db.close();
  }
}, 120000);
