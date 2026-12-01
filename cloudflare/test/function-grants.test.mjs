// Supabase's public Data API (anon / authenticated) must not execute any CareDesk function: only caredesk_app
// (Worker requests) and the owner do. A role with no grants of its own sees exactly what PUBLIC sees.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

test('no public function is executable through PUBLIC, now or for functions added later', async () => {
  const db = await createTestDb();
  try {
    const dir = join(import.meta.dirname, '../../supabase/migrations');
    for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    await db.exec('create role probe_public nologin');
    const open = async () => (await db.query(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and has_function_privilege('probe_public', p.oid, 'EXECUTE') order by 1`)).rows.map(r => r.proname);

    expect(await open()).toEqual([]);

    // a later migration's new function stays closed to PUBLIC and open to the Worker
    await db.exec('create function public.probe_later() returns int language sql as $$ select 1 $$');
    expect(await open()).toEqual([]);
    const app = (await db.query("select has_function_privilege('caredesk_app', 'public.probe_later()', 'EXECUTE') ok")).rows[0].ok;
    expect(app).toBe(true);

    // the Worker still reaches its RPCs; system-only jobs stay closed to it
    const can = async (fn) => (await db.query(`select has_function_privilege('caredesk_app', $1, 'EXECUTE') ok`, [fn])).rows[0].ok;
    expect(await can('public.advance_stage(uuid, text)')).toBe(true);
    expect(await can('public.has_role(text[])')).toBe(true);
    expect(await can('public.sla_scan()')).toBe(false);
  } finally {
    await db.close();
  }
}, 120000);
