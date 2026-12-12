// Phone numbers hold at most 10 digits; "+91", a leading "91" on a longer number and a leading "0" are not counted
// (migration ..._phone_max_10_digits; the screens cap the same way with capPhone in src/components/ui.jsx).
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('phone columns refuse more than 10 digits', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ok = async (v) => (await db.query(`select phone_digits_ok($1) as ok`, [v])).rows[0].ok;
    for (const v of [null, '', '9820012345', '+919820012345', '+91 98200 12345', '919820012345', '09820012345', '98200-12345', '982001']) {
      expect(await ok(v), String(v)).toBe(true);
    }
    for (const v of ['98200123456', '+9198200123456', '9198200123456', '098200123456', '1800 123 45678']) {
      expect(await ok(v), v).toBe(false);
    }

    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    await expect(db.query(`insert into patients(workspace_id, full_name, mobile) values ($1, 'Long Number', '98200123456789')`, [ws]))
      .rejects.toThrow(/patients_mobile_max_10_digits/);
    await db.query(`insert into patients(workspace_id, full_name, mobile) values ($1, 'Right Number', '+919820099999')`, [ws]);
    const prov = (await db.query(`select id from providers where workspace_id = $1 order by code limit 1`, [ws])).rows[0].id;
    await expect(db.query(`update providers set contact_phone = '022 2445 1515 99' where id = $1`, [prov]))
      .rejects.toThrow(/providers_contact_phone_max_10_digits/);
    const n = (await db.query(`select count(*)::int as n from pg_constraint where conname like '%\\_max\\_10\\_digits'`)).rows[0].n;
    expect(n).toBeGreaterThanOrEqual(8);
  } finally {
    await db.close();
  }
});
