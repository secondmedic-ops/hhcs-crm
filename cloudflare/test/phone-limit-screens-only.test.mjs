// The 10-digit phone limit is on the screens only (user's decision of 12 Dec 2026): PhoneInput / capPhone in
// src/components/ui.jsx stop a typed number at 10 digits ("+91", a leading "91" on a longer number and a leading "0"
// are not counted), while the database accepts numbers as they come (migration ..._phone_limit_screens_only dropped
// the *_max_10_digits constraints of ..._phone_max_10_digits).
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { capPhone } from '../../src/components/ui.jsx';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('screens stop a typed phone number at 10 digits', () => {
  for (const [typed, kept] of [
    ['9820012345', '9820012345'], ['98200123456789', '9820012345'], ['+9198200123456', '+919820012345'],
    ['+91 98200 12345 6', '+91 98200 12345 '], ['919820012345', '919820012345'], ['0982001234567', '09820012345'],
    ['98200-12345', '98200-12345'], ['98200abc12', '9820012'], ['', ''],
  ]) expect(capPhone(typed), typed).toBe(kept);
});

test('the database accepts phone numbers of any length', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const n = (await db.query(`select count(*)::int as n from pg_constraint where conname like '%\\_max\\_10\\_digits'`)).rows[0].n;
    expect(n).toBe(0);
    expect((await db.query(`select count(*)::int as n from pg_proc where proname = 'phone_digits_ok'`)).rows[0].n).toBe(0);

    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    await db.query(`insert into patients(workspace_id, full_name, mobile) values ($1, 'Long Number', '98200123456789')`, [ws]);
    const prov = (await db.query(`select id from providers where workspace_id = $1 order by code limit 1`, [ws])).rows[0].id;
    await db.query(`update providers set contact_phone = '022 2445 1515 99' where id = $1`, [prov]);
    expect((await db.query(`select contact_phone from providers where id = $1`, [prov])).rows[0].contact_phone).toBe('022 2445 1515 99');
  } finally {
    await db.close();
  }
});
