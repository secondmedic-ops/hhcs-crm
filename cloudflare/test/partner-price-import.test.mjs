// Partner price import test suite (Ship 2)
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('partner price Excel import check and submit', { timeout: 120000 }, async () => {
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

    const checkRes = await as(`select partner_price_import_check($1, $2::jsonb) as r`, [provId, rows]);
    expect(checkRes[0].r.ok).toBe(true);
    expect(checkRes[0].r.rows[0].status).toBe('new');
    expect(checkRes[0].r.rows[0].errors).toEqual([]);

    const submitRes = await as(`select submit_partner_price_import($1, $2::jsonb, $3) as r`, [provId, rows, 'prices.xlsx']);
    expect(submitRes[0].r.ok).toBe(true);
    expect(submitRes[0].r.changed_count).toBeGreaterThan(0);

    // Both prices are written: B2C to partner_offers, B2B to provider_rates.
    const offer = (await db.query(
      `select price from partner_offers where provider_id=$1 and service_id=$2 and status='active' and effective_from<=current_date and (effective_to is null or effective_to>current_date) limit 1`,
      [provId, svc.id]
    )).rows[0];
    expect(Number(offer.price)).toBe(1500);
    const rate = (await db.query(
      `select rate from provider_rates where provider_id=$1 and service_id=$2 and effective_from<=current_date and (effective_to is null or effective_to>current_date) limit 1`,
      [provId, svc.id]
    )).rows[0];
    expect(Number(rate.rate)).toBe(1000);

    // Idempotent: the same content submitted twice applies once.
    const again = await as(`select submit_partner_price_import($1, $2::jsonb, $3) as r`, [provId, rows, 'prices.xlsx']);
    expect(again[0].r.ok).toBe(true);
    expect(again[0].r.message).toMatch(/idempotent/i);
    const importCount = (await db.query(`select count(*)::int n from partner_price_imports where provider_id=$1`, [provId])).rows[0].n;
    expect(importCount).toBe(1);

  } finally {
    await db.close();
  }
});

// Multi-row: an empty cell on a later row must NOT inherit the previous row's price (per-row variable reset),
// and an invalid row must make the whole check report ok = false with row-level errors.
test('partner price import: per-row reset and ok flag', { timeout: 120000 }, async () => {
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

    const checkRes = await as(`select partner_price_import_check($1, $2::jsonb) as r`, [provId, rows]);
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
    const submitRes = await as(`select submit_partner_price_import($1, $2::jsonb, $3) as r`, [provId, rows, 'multi.xlsx']);
    expect(submitRes[0].r.ok).toBe(true);
    const svc1Offer = (await db.query(
      `select price from partner_offers where provider_id=$1 and service_id=$2 and status='active' limit 1`, [provId, svc1.id]
    )).rows[0];
    expect(Number(svc1Offer.price)).toBe(1500);
    const svc2Offer = (await db.query(
      `select count(*)::int n from partner_offers where provider_id=$1 and service_id=$2`, [provId, svc2.id]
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
    const badRes = await as(`select partner_price_import_check($1, $2::jsonb) as r`, [provId, badRows]);
    expect(badRes[0].r.ok).toBe(false);
    expect(badRes[0].r.rows[0].errors.length).toBeGreaterThan(0);

  } finally {
    await db.close();
  }
});

test('partner price import allows dispatcher and administrator only, and writes B2B rates cleanly', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await db.exec(readFileSync(join(dir, f), 'utf8'));
    }

    const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
    const dispId = '11111111-1111-4111-8111-111111111112';
    const supId = '11111111-1111-4111-8111-111111111111';
    const coordId = '11111111-1111-4111-8111-111111111113';
    const adminId = '11111111-1111-4111-8111-111111111114';
    await db.query(
      `insert into profiles(id, workspace_id, full_name, role, active) values
       ($1,$2,'Dispatcher User','dispatcher',true),
       ($3,$2,'Supervisor User','supervisor',true),
       ($4,$2,'Coordinator User','coordinator',true),
       ($5,$2,'Platform Admin','admin',true)`,
      [dispId, ws, supId, coordId, adminId]
    );

    const provId = (await db.query(`select id from providers where workspace_id = $1 limit 1`, [ws])).rows[0].id;
    const svcs = (await db.query(`select id, code, unit from services where workspace_id = $1 order by code limit 2`, [ws])).rows;
    const svc1 = svcs[0];
    const svc2 = svcs[1];

    async function asUser(userId, sql, params = []) {
      await db.exec('reset role');
      await db.query(
        `select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`,
        [userId]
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
      { row: 2, service_id: svc1.id, service_code: svc1.code, unit: svc1.unit, b2b: '₹1,200.50' },
      { row: 3, service_id: svc2.id, service_code: svc2.code, unit: svc2.unit, b2b: '900', effective_from: '08-12-2026' },
    ]);
    const opts = JSON.stringify({ buy_tax_basis: 'excl_gst', effective_from: '2026-12-07' });

    // Supervisor, coordinator, and platform admin cannot import partner Excel sheets.
    for (const deniedId of [supId, coordId, adminId]) {
      await expect(asUser(deniedId, `select partner_price_import_check($1, $2::jsonb, $3::jsonb) as r`, [provId, rows, opts]))
        .rejects.toThrow(/Not allowed to import partner prices/i);
      await expect(asUser(deniedId, `select submit_partner_price_import($1, $2::jsonb, $3, $4::jsonb) as r`, [provId, rows, 'b2b.xlsx', opts]))
        .rejects.toThrow(/Not allowed to import partner prices/i);
    }

    // Dispatcher checks and submits B2B rates using file-level GST basis and Effective From.
    const checkRes = await asUser(dispId, `select partner_price_import_check($1, $2::jsonb, $3::jsonb) as r`, [provId, rows, opts]);
    expect(checkRes[0].r.ok).toBe(true);
    expect(checkRes[0].r.summary.b2b_new).toBe(2);
    expect(checkRes[0].r.rows[0].b2b).toBe(1200.5);
    expect(checkRes[0].r.rows[0].b2b_tax).toBe('excl_gst');
    expect(checkRes[0].r.rows[1].effective_from).toBe('2026-12-08');

    const submitRes = await asUser(dispId, `select submit_partner_price_import($1, $2::jsonb, $3, $4::jsonb) as r`, [provId, rows, 'disp-b2b.xlsx', opts]);
    expect(submitRes[0].r.ok).toBe(true);
    expect(submitRes[0].r.b2b_applied).toBe(2);

    // Dispatcher can read back the uploaded provider_rates (RLS).
    const dispRates = await asUser(dispId, `select service_id, rate, tax_basis from provider_rates where provider_id = $1 and status = 'valid' order by rate`, [provId]);
    expect(dispRates).toHaveLength(2);
    expect(Number(dispRates[0].rate)).toBe(900);
    expect(Number(dispRates[1].rate)).toBe(1200.5);
    expect(dispRates[1].tax_basis).toBe('excl_gst');

    // Re-checking a modified price reports status = 'changed' with old_b2b populated, and duplicate rows are rejected.
    const dupRows = JSON.stringify([
      { row: 2, service_id: svc1.id, unit: svc1.unit, b2b: '1300' },
      { row: 3, service_id: svc1.id, unit: svc1.unit, b2b: '1400' },
    ]);
    const dupCheck = await asUser(dispId, `select partner_price_import_check($1, $2::jsonb, $3::jsonb) as r`, [provId, dupRows, opts]);
    expect(dupCheck[0].r.ok).toBe(false);
    expect(Number(dupCheck[0].r.rows[0].old_b2b)).toBe(1200.5);
    expect(dupCheck[0].r.rows[0].b2b_status).toBe('changed');
    expect(dupCheck[0].r.rows[0].errors.join(' ')).toMatch(/Duplicate row/i);
  } finally {
    await db.close();
  }
});
