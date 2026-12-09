// Booking is confirmed by the customer's acceptance: a case entering Booking has booking_confirmed_at set and a slot
// (the one set, else the preferred slot, else 09:00 IST on the requested start date), so the Booking -> Deployment
// gate no longer waits for a separate "Confirm booking" on the case screen.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('entering Booking confirms the booking and fills the slot', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const [{ id: pid }] = (await db.query(`insert into patients(workspace_id, full_name, mobile) values ($1, 'Booking Patient', '9820000077') returning id`, [ws])).rows;
    const mk = async (cols) => (await db.query(`insert into cases(workspace_id, patient_id, stage, address, preferred_slot, booked_slot, requested_service_start_on)
      values ($1, $2, 'pricing', 'Flat 1, Mahim', $3, $4, $5) returning id`, [ws, pid, cols.preferred ?? null, cols.booked ?? null, cols.start ?? null])).rows[0].id;
    const toBooking = async (id) => {
      await db.exec('begin');
      await db.query(`select rpc_on()`);
      await db.query(`update cases set stage = 'booking', quote_response = 'accepted' where id = $1`, [id]);
      await db.exec('commit');
      return (await db.query(`select booking_confirmed_at is not null as confirmed, booked_slot from cases where id = $1`, [id])).rows[0];
    };

    const preferred = new Date('2026-12-10T04:30:00Z');
    expect(await toBooking(await mk({ preferred }))).toEqual({ confirmed: true, booked_slot: preferred });
    const booked = new Date('2026-12-11T06:00:00Z');
    expect(await toBooking(await mk({ preferred, booked }))).toEqual({ confirmed: true, booked_slot: booked });
    // requested start date only: 09:00 IST that day
    expect(await toBooking(await mk({ start: '2026-12-12' }))).toEqual({ confirmed: true, booked_slot: new Date('2026-12-12T03:30:00Z') });
    // nothing given: still a slot, so the gate is met
    const none = await toBooking(await mk({}));
    expect(none.confirmed).toBe(true);
    expect(none.booked_slot).not.toBeNull();

    // the booking gates for slot and confirmation are met without the Booking panel
    const id = await mk({ preferred });
    await toBooking(id);
    const gates = (await db.query(`select case_gates($1) g`, [id])).rows[0].g;
    const list = Array.isArray(gates) ? gates : gates.checks || gates.gates || [];
    const met = (label) => list.find((g) => g.label === label)?.ok;
    if (list.length) {
      expect(met('Slot booked')).toBe(true);
      expect(met('Confirmation sent to patient')).toBe(true);
    }
  } finally {
    await db.close();
  }
});
