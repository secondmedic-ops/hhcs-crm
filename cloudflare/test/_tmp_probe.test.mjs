import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('probe', { timeout: 300_000 }, async () => {
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    try { await db.exec(readFileSync(join(dir, f), 'utf8')); }
    catch (e) { console.log('FAILED in', f, '\n', String(e.message).slice(0, 2000)); throw e; }
  }
  const fns = (await db.query(`select proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname='public' and proname in ('assign_case_coordinator','assign_ward_investigator','create_enquiry','set_case_requirements')`)).rows;
  console.log('FUNCS', JSON.stringify(fns));
  const cols = (await db.query(`select column_name from information_schema.columns where table_name='hospital_locations'`)).rows;
  console.log('HLCOLS', cols.map((c) => c.column_name).join(','));
  expect(true).toBe(true);
});
