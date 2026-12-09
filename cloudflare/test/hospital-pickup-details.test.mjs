// Hospital pickup on a service line: the hospital is a building (no floor), the typed floor / ward, room, bed and the
// expected discharge date AND time are saved, and the Dispatcher can read the hospital name for dispatch.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { hospitalChoices, pickupSummary } from '../../src/lib/enquiry-items.js';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('hospital choices are one per building and the pickup summary shows the typed details', () => {
  const locs = [
    { id: 'm1-2', branch: 'Mahim', building: 'Building 1', floor: '2nd floor', ward: 'General Ward' },
    { id: 'm1-g', branch: 'Mahim', building: 'Building 1', floor: 'Ground floor', ward: 'General Ward', security_email: 'desk@x.in' },
    { id: 'm2-g', branch: 'Mahim', building: 'Building 2', floor: 'Ground floor', ward: 'General Ward' },
  ];
  expect(hospitalChoices(locs)).toEqual([['m1-g', 'Mahim · Building 1'], ['m2-g', 'Mahim · Building 2']]);
  const line = { duty_location: 'hospital', pickup_hospital_location_id: 'm2-g', pickup_ward: '3rd floor ICU', pickup_room: '12', pickup_bed: '4', discharge_at: '2026-12-10T09:00:00Z' };
  const text = pickupSummary(line, Object.fromEntries(locs.map((h) => [h.id, h])));
  expect(text).toMatch(/^Hospital pickup: Mahim · Building 2 · Floor \/ ward 3rd floor ICU · Room 12 · Bed 4 · Discharge 10 Dec/);
  expect(text).toMatch(/2:30/);
  expect(pickupSummary({ duty_location: 'home' })).toBe('');
});

test('create_enquiry saves typed pickup details with the discharge date-time; the Dispatcher reads the hospital', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const agent = 'a6a6a6a6-a6a6-4a6a-8a6a-a6a6a6a6a6a6', disp = 'd6d6d6d6-d6d6-4d6d-8d6d-d6d6d6d6d6d6';
    await db.query(`insert into profiles(id, workspace_id, full_name, role, active) values
      ($1, $3, 'Agent Pickup', 'agent', true), ($2, $3, 'Dispatcher Pickup', 'dispatcher', true)`, [agent, disp, ws]);
    const users = { agent, disp };
    async function as(user, sql, params = []) {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [users[user]]);
      await db.exec('set role caredesk_app');
      try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
    }
    const loc = (await db.query(`insert into hospital_locations(workspace_id, branch, building, floor, ward, active)
      values ($1, 'Khar', 'Main building', 'Ground floor', 'General Ward', true) returning id`, [ws])).rows[0].id;
    const svc = (await db.query(`select id from services where workspace_id = $1 and active and price > 0 and category in ('eldercare','nursing') order by code limit 1`, [ws])).rows[0];

    const [{ create_enquiry: enq }] = await as('agent', `select create_enquiry($1::jsonb)`, [JSON.stringify({
      patient: { full_name: 'Pickup Patient', mobile: '9855500033' }, caller_name: 'Self', caller_relation: 'self', consent: true,
      service_ids: [svc.id], service_location: 'home',
      items: [{ service_id: svc.id, shift: 'day', staff_count: 1, period_days: 7, qty: 1, duty_location: 'hospital', pickup_hospital_location_id: loc,
        pickup_ward: '3rd floor ICU', pickup_room: '12', pickup_bed: '4', discharge_at: '2026-12-10T09:00:00.000Z' }],
    })]);
    const [line] = (await db.query(`select duty_location, pickup_hospital_location_id, pickup_ward, pickup_room, pickup_bed, discharge_at
      from case_items where case_id = $1`, [enq.case_id])).rows;
    expect(line).toMatchObject({ duty_location: 'hospital', pickup_hospital_location_id: loc, pickup_ward: '3rd floor ICU', pickup_room: '12', pickup_bed: '4' });
    expect(new Date(line.discharge_at).toISOString()).toBe('2026-12-10T09:00:00.000Z');

    const seen = await as('disp', `select id from hospital_locations where id = $1`, [loc]);
    expect(seen).toHaveLength(1);
  } finally {
    await db.close();
  }
});
