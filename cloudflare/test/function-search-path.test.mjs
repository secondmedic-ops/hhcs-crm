// Every public function pins its search_path (Supabase advisor 0011), except the four inlined RLS helpers.
// Catches a later `create or replace function` that drops the `set search_path` again.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const INLINED = ['app_claim_role', 'app_uid', 'is_ops', 'is_service'];

test('public functions have a fixed search_path, except the inlined RLS helpers', async () => {
  const db = await createTestDb();
  try {
    const dir = join(import.meta.dirname, '../../supabase/migrations');
    for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const open = (await db.query(`select distinct p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.prokind = 'f'
        and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%')
        and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
      order by 1`)).rows.map(r => r.proname);
    expect(open).toEqual(INLINED);
  } finally {
    await db.close();
  }
}, 120000);
