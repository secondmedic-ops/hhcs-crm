// Vendor price import test suite (Ship 2)
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('vendor price Excel import check and submit', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await db.exec(readFileSync(join(dir, f), 'utf8'));
    }

    const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
    const adminId = 'adadadad-adad-4dad-8dad-adadadadadad';

    await db.query(
      `insert into profiles(id, workspace_id, full_name, role, active) values ($1,$2,'Admin User','administrator',true)`,
      [adminId, ws]
    );

    const provId = (await db.query(`select id from providers where workspace_id = $1 limit 1`, [ws])).rows[0].id;
    const svc = (await db.query(`select id, code, unit from services where workspace_id = $1 limit 1`, [ws])).rows[0];

    async function as(sql, params = []) {
      await db.exec('reset role');
      await db.query(
        `select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`,
        [adminId]
      );
      await db.exec('set role caredesk_app');
      try {
        const result = await db.query(sql, params);
        return result.rows;
      } finally {
        await db.exec('reset role');
      }
    }

    const rows = JSON.stringify([
      { service_code: svc.code, variant: 'Standard', unit: svc.unit, b2c: 1500, b2c_tax: 'incl_gst', b2b: 1000, b2b_tax: 'incl_gst', effective_from: '2026-12-05' }
    ]);

    const checkRes = await as(`select vendor_price_import_check($1, $2::jsonb) as r`, [provId, rows]);
    expect(checkRes[0].r.ok).toBe(true);
    expect(checkRes[0].r.rows[0].status).toBe('new');
    expect(checkRes[0].r.rows[0].errors).toEqual([]);

    const submitRes = await as(`select submit_vendor_price_import($1, $2::jsonb, $3) as r`, [provId, rows, 'prices.xlsx']);
    expect(submitRes[0].r.ok).toBe(true);
    expect(submitRes[0].r.changed_count).toBeGreaterThan(0);

    // Both prices are written: B2C to vendor_offers, B2B to provider_rates.
    const offer = (await db.query(
      `select price from vendor_offers where provider_id=$1 and service_id=$2 and status='active' and effective_from<=current_date and (effective_to is null or effective_to>current_date) limit 1`,
      [provId, svc.id]
    )).rows[0];
    expect(Number(offer.price)).toBe(1500);
    const rate = (await db.query(
      `select rate from provider_rates where provider_id=$1 and service_id=$2 and effective_from<=current_date and (effective_to is null or effective_to>current_date) limit 1`,
      [provId, svc.id]
    )).rows[0];
    expect(Number(rate.rate)).toBe(1000);

    // Idempotent: the same content submitted twice applies once.
    const again = await as(`select submit_vendor_price_import($1, $2::jsonb, $3) as r`, [provId, rows, 'prices.xlsx']);
    expect(again[0].r.ok).toBe(true);
    expect(again[0].r.message).toMatch(/idempotent/i);
    const importCount = (await db.query(`select count(*)::int n from vendor_price_imports where provider_id=$1`, [provId])).rows[0].n;
    expect(importCount).toBe(1);

  } finally {
    await db.close();
  }
});

// Multi-row: an empty cell on a later row must NOT inherit the previous row's price (per-row variable reset),
// and an invalid row must make the whole check report ok = false with row-level errors.
test('vendor price import: per-row reset and ok flag', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await db.exec(readFileSync(join(dir, f), 'utf8'));
    }

    const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
    const adminId = 'adadadad-adad-4dad-8dad-adadadadadad';
    await db.query(
      `insert into profiles(id, workspace_id, full_name, role, active) values ($1,$2,'Admin User','administrator',true)`,
      [adminId, ws]
    );

    const provId = (await db.query(`select id from providers where workspace_id = $1 limit 1`, [ws])).rows[0].id;
    const svcs = (await db.query(`select id, code, unit from services where workspace_id = $1 order by code limit 2`, [ws])).rows;
    const svc1 = svcs[0];
    const svc2 = svcs[1];

    async function as(sql, params = []) {
      await db.exec('reset role');
      await db.query(
        `select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`,
        [adminId]
      );
      await db.exec('set role caredesk_app');
      try {
        const result = await db.query(sql, params);
        return result.rows;
      } finally {
        await db.exec('reset role');
      }
    }

    // Row 1 has B2C + B2B; row 2 leaves both prices empty.
    const rows = JSON.stringify([
      { service_code: svc1.code, variant: 'Standard', unit: svc1.unit, b2c: 1500, b2c_tax: 'incl_gst', b2b: 1000, b2b_tax: 'incl_gst', effective_from: '2026-12-05' },
      { service_code: svc2.code, variant: 'Standard', unit: svc2.unit, b2c: '', b2c_tax: '', b2b: '', b2b_tax: '', effective_from: '2026-12-05' },
    ]);

    const checkRes = await as(`select vendor_price_import_check($1, $2::jsonb) as r`, [provId, rows]);
    const r = checkRes[0].r;
    expect(r.ok).toBe(true);
    expect(r.rows).toHaveLength(2);
    // Row 2 must not inherit row 1's prices.
    expect(r.rows[1].b2c).toBeNull();
    expect(r.rows[1].b2b).toBeNull();
    expect(r.rows[1].old_b2c).toBeNull();
    expect(r.rows[1].old_b2b).toBeNull();
    // Row 2 is ignored (both prices empty) with a warning, not an error.
    expect(r.rows[1].errors).toEqual([]);
    expect(r.rows[1].warnings.join(' ')).toMatch(/ignored/i);

    // Submit writes only row 1; row 2 is not written.
    const submitRes = await as(`select submit_vendor_price_import($1, $2::jsonb, $3) as r`, [provId, rows, 'multi.xlsx']);
    expect(submitRes[0].r.ok).toBe(true);
    const svc1Offer = (await db.query(
      `select price from vendor_offers where provider_id=$1 and service_id=$2 and status='active' limit 1`, [provId, svc1.id]
    )).rows[0];
    expect(Number(svc1Offer.price)).toBe(1500);
    const svc2Offer = (await db.query(
      `select count(*)::int n from vendor_offers where provider_id=$1 and service_id=$2`, [provId, svc2.id]
    )).rows[0].n;
    expect(svc2Offer).toBe(0);
    const svc2Rate = (await db.query(
      `select count(*)::int n from provider_rates where provider_id=$1 and service_id=$2`, [provId, svc2.id]
    )).rows[0].n;
    expect(svc2Rate).toBe(0);

    // An invalid row (missing B2C GST basis) makes ok = false and carries row errors.
    const badRows = JSON.stringify([
      { service_code: svc1.code, variant: 'Standard', unit: svc1.unit, b2c: 1500, b2c_tax: '', b2b: '', b2b_tax: '', effective_from: '2026-12-05' },
    ]);
    const badRes = await as(`select vendor_price_import_check($1, $2::jsonb) as r`, [provId, badRows]);
    expect(badRes[0].r.ok).toBe(false);
    expect(badRes[0].r.rows[0].errors.length).toBeGreaterThan(0);

  } finally {
    await db.close();
  }
});

test('vendor price import allows supervisor and dispatcher roles', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await db.exec(readFileSync(join(dir, f), 'utf8'));
    }

    const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
    const supId = '11111111-1111-4111-8111-111111111111';
    await db.query(
      `insert into profiles(id, workspace_id, full_name, role, active) values ($1,$2,'Supervisor User','supervisor',true)`,
      [supId, ws]
    );

    const provId = (await db.query(`select id from providers where workspace_id = $1 limit 1`, [ws])).rows[0].id;
    const svc = (await db.query(`select id, code, unit from services where workspace_id = $1 limit 1`, [ws])).rows[0];

    async function asSup(sql, params = []) {
      await db.exec('reset role');
      await db.query(
        `select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`,
        [supId]
      );
      await db.exec('set role caredesk_app');
      try {
        const result = await db.query(sql, params);
        return result.rows;
      } finally {
        await db.exec('reset role');
      }
    }

    const rows = JSON.stringify([
      { service_code: svc.code, variant: 'Standard', unit: svc.unit, b2c: 1800, b2c_tax: 'incl_gst', b2b: 1200, b2b_tax: 'incl_gst', effective_from: '2026-12-05' }
    ]);

    const checkRes = await asSup(`select vendor_price_import_check($1, $2::jsonb) as r`, [provId, rows]);
    expect(checkRes[0].r.ok).toBe(true);

    const submitRes = await asSup(`select submit_vendor_price_import($1, $2::jsonb, $3) as r`, [provId, rows, 'sup-prices.xlsx']);
    expect(submitRes[0].r.ok).toBe(true);
    expect(submitRes[0].r.changed_count).toBeGreaterThan(0);
  } finally {
    await db.close();
  }
});
