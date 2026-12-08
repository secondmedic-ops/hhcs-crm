// Every view in public runs with the signed-in user's rights (security_invoker), so Row Level Security applies to
// what it returns. A view without it runs as its owner (postgres, which bypasses RLS) and shows every row to every
// role allowed to read it (v_case_handoffs did until 20261208100000_handoffs_view_invoker).
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

test('every public view uses security_invoker', async () => {
  const db = await createTestDb();
  try {
    const dir = join(import.meta.dirname, '../../supabase/migrations');
    for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const owner = (await db.query(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'v'
        and not exists (select 1 from unnest(coalesce(c.reloptions, '{}')) o where o in ('security_invoker=true', 'security_invoker=on'))
        and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
      order by 1`)).rows.map(r => r.relname);
    expect(owner).toEqual([]);
  } finally {
    await db.close();
  }
}, 120000);
