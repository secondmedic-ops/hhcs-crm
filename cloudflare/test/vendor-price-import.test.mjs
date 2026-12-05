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
