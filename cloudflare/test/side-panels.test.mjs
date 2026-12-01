// Side panels per login (20261126170000_side_panel_access): only the admin / an administrator sets a login's hidden
// panels or a role preset; a login cannot give itself panels back; Settings is never hidden.
// Real migrations on PGlite, requests as caredesk_app with the user id set.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('side panels: admin sets them, a login cannot, presets keep other settings', async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
    const admin = 'a2222222-2222-4222-8222-222222222222';
    const agent = 'a3333333-3333-4333-8333-333333333333';
    const sup = 'a4444444-4444-4444-8444-444444444444';
    await db.query(`insert into profiles(id, workspace_id, full_name, role) values ($1,$4,'admin user','administrator'), ($2,$4,'agent user','agent'), ($3,$4,'sup user','supervisor')`, [admin, agent, sup, ws]);
    const as = async (uid, sql, params = []) => {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [uid]);
      await db.exec('set role caredesk_app');
      try { return await db.transaction(async (tx) => (await tx.query(sql, params)).rows); } finally { await db.exec('reset role'); }
    };
    const refused = async (uid, sql, params, match) => {
      let msg = '';
      try { await as(uid, sql, params); } catch (e) { msg = e.message; }
      expect(msg).toContain(match);
    };

    // starting presets are in place, other workspace settings untouched
    const before = (await db.query(`select settings from workspaces where id = $1`, [ws])).rows[0].settings;
    expect(before.nav_hidden_by_role.agent).toEqual(['/fulfilment', '/leads']);

    // a login cannot change its own panels (profiles_self would let it otherwise)
    await refused(agent, `update profiles set nav_hidden = '{}' where id = $1`, [agent], 'Only the platform admin or an administrator');
    // the admin can; duplicates, junk and /settings are dropped
    await as(admin, `update profiles set nav_hidden = array['/leads','/settings','/leads','x'] where id = $1`, [agent]);
    expect((await db.query(`select nav_hidden from profiles where id = $1`, [agent])).rows[0].nav_hidden).toEqual(['/leads']);
    // other own-profile edits still work for the login
    await as(agent, `update profiles set area = 'Bandra' where id = $1`, [agent]);
    // back to the role preset
    await as(admin, `update profiles set nav_hidden = null where id = $1`, [agent]);
    expect((await db.query(`select nav_hidden from profiles where id = $1`, [agent])).rows[0].nav_hidden).toBe(null);

    // role presets: admin only, merged into settings
    await refused(sup, `select set_nav_preset('agent', array['/calls'])`, [], 'Only the platform admin or an administrator');
    await refused(admin, `select set_nav_preset('nobody', array['/calls'])`, [], 'Unknown role');
    await as(admin, `select set_nav_preset('investigator', array['/mis','/settings'])`);
    const after = (await db.query(`select settings from workspaces where id = $1`, [ws])).rows[0].settings;
    expect(after.nav_hidden_by_role.investigator).toEqual(['/mis']);
    expect(after.nav_hidden_by_role.agent).toEqual(['/fulfilment', '/leads']);
    for (const k of Object.keys(before)) if (k !== 'nav_hidden_by_role') expect(after[k]).toEqual(before[k]);
  } finally {
    await db.close();
  }
}, 120000);
