// Partner administrator management test suite (Ship 1)
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('partner administration: add, archive, restore (administrator only)', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await db.exec(readFileSync(join(dir, f), 'utf8'));
    }

    const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
    const users = {
      admin: 'adadadad-adad-4dad-8dad-adadadadadad',
      sup: '31313131-3131-4313-8313-313131313131',
      administrator: 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2',
    };

    await db.query(
      `insert into profiles(id, workspace_id, full_name, role, active) values
        ($1,$4,'Platform Admin','admin',true),
        ($2,$4,'Supervisor One','supervisor',true),
        ($3,$4,'Administrator One','administrator',true)`,
      [users.admin, users.sup, users.administrator, ws]
    );

    async function as(user, sql, params = []) {
      await db.exec('reset role');
      await db.query(
        `select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`,
        [users[user]]
      );
      await db.exec('set role caredesk_app');
      try {
        const result = await db.query(sql, params);
        return result.rows;
      } finally {
        await db.exec('reset role');
      }
    }

    async function expectError(user, sql, params, match) {
      let threw = false;
      try {
        await as(user, sql, params);
      } catch (e) {
        threw = true;
        expect(e.message).toMatch(match);
      }
      expect(threw).toBe(true);
    }

    // 1. Non-administrator cannot add partner
    await expectError('admin', `select admin_add_partner($1::jsonb)`, [JSON.stringify({ code: 'TESTV', name: 'Test Partner' })], /Only an administrator/);
    await expectError('sup', `select admin_add_partner($1::jsonb)`, [JSON.stringify({ code: 'TESTV', name: 'Test Partner' })], /Only an administrator/);

    // 2. Administrator adds partner successfully
    const [{ admin_add_partner: provId }] = await as('administrator', `select admin_add_partner($1::jsonb)`, [
      JSON.stringify({ code: 'TESTV', name: 'Test Partner Inc', contact_phone: '9876543210', categories: ['nursing'] }),
    ]);
    expect(provId).toBeDefined();

    // Verify partner exists and active
    const pRow = (await db.query(`select active, code from providers where id = $1`, [provId])).rows[0];
    expect(pRow.active).toBe(true);
    expect(pRow.code).toBe('TESTV');

    // 3. Non-administrator cannot archive partner
    await expectError('admin', `select archive_partner($1, $2)`, [provId, 'testing archive'], /Only an administrator/);

    // 4. Administrator archives partner successfully
    const [{ archive_partner: arcRes }] = await as('administrator', `select archive_partner($1, $2)`, [provId, 'Partner closing down']);
    expect(arcRes.ok).toBe(true);

    const pArchived = (await db.query(`select active, archived_at, archive_reason from providers where id = $1`, [provId])).rows[0];
    expect(pArchived.active).toBe(false);
    expect(pArchived.archive_reason).toBe('Partner closing down');

    // 5. Administrator restores partner successfully
    const [{ restore_partner: resRes }] = await as('administrator', `select restore_partner($1, $2)`, [provId, 'Partner reopening']);
    expect(resRes.ok).toBe(true);

    const pRestored = (await db.query(`select active, archived_at from providers where id = $1`, [provId])).rows[0];
    expect(pRestored.active).toBe(true);
    expect(pRestored.archived_at).toBeNull();

  } finally {
    await db.close();
  }
});
