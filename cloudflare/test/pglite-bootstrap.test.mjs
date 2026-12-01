import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { STANDALONE_ROLES } from '../../src/demo/pg-roles.js';

test('standalone Supabase role cannot log in, bypass RLS or become superuser', async () => {
  const db = await createTestDb();
  try {
    await db.exec(STANDALONE_ROLES);
    const { rows } = await db.query("select rolcanlogin, rolsuper, rolbypassrls from pg_roles where rolname = 'service_role'");
    expect(rows).toEqual([{ rolcanlogin: false, rolsuper: false, rolbypassrls: false }]);
  } finally {
    await db.close();
  }
});
