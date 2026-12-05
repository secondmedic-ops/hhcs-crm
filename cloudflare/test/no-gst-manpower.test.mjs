// GST is not charged on Manpower services (user instruction, Dec 2026).
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('no GST on manpower: recalc_case and set_discount exclude manpower lines', { timeout: 180000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));

    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const uid = (n) => `83000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const agent = uid(1);
    await db.query(`insert into profiles (id, workspace_id, role, full_name, email, active) values ($1, $2, 'agent', 'GST Agent', 'gst@example.com', true)`, [agent, ws]);

    const manpower = (await db.query(`select id from services where workspace_id = $1 and active and price > 0 and is_manpower_service(category, name) order by code limit 1`, [ws])).rows[0];
    const other = (await db.query(`select id from services where workspace_id = $1 and active and price > 0 and not is_manpower_service(category, name) order by code limit 1`, [ws])).rows[0];
    expect(manpower?.id, 'a manpower service is seeded').toBeTruthy();
    expect(other?.id, 'a non-manpower service is seeded').toBeTruthy();

    async function as(sql, params = []) {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [agent]);
      await db.exec('set role caredesk_app');
      try { return await db.transaction(async (tx) => (await tx.query(sql, params)).rows); } finally { await db.exec('reset role'); }
    }

    const [{ res: enq }] = await as(`select create_enquiry($1::jsonb) as res`, [JSON.stringify({
      patient: { full_name: 'GST Patient', mobile: '9820300011', address: '1 Test Road', pincode: '400050' },
      caller_name: 'Caller GST', caller_mobile: '9820300011', service_location: 'home', consent: true,
      service_ids: [manpower.id, other.id], service_days: { [manpower.id]: 5, [other.id]: 5 },
    })]);
    const cid = enq.case_id;

    const [row] = (await db.query(`select subtotal, discount_amount, tax_amount, total from cases where id = $1`, [cid])).rows;
    const mp = (await db.query(`select coalesce(sum(line_total), 0) as v from case_items where case_id = $1 and not excluded and is_manpower_service(category, service_name)`, [cid])).rows[0].v;
    expect(Number(mp)).toBeGreaterThan(0);
    const expectedTax = Math.round(Math.max(Number(row.subtotal) - Number(row.discount_amount) - Number(mp), 0) * 0.18 * 100) / 100;
    expect(Number(row.tax_amount)).toBe(expectedTax);
    // subtotal still includes manpower; only the GST base excludes it
    expect(Number(row.subtotal)).toBeGreaterThan(Number(mp));

    // set_discount recomputes the same way
    await as(`select set_discount($1, 10, 'test')`, [cid]);
    const [row2] = (await db.query(`select subtotal, discount_amount, tax_amount from cases where id = $1`, [cid])).rows;
    const expectedTax2 = Math.round(Math.max(Number(row2.subtotal) - Number(row2.discount_amount) - Number(mp), 0) * 0.18 * 100) / 100;
    expect(Number(row2.tax_amount)).toBe(expectedTax2);
  } finally {
    await db.close();
  }
});