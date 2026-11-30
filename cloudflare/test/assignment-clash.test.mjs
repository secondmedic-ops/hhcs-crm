import { test, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

// 'DD Mon HH24:MI' in IST, as the clash message prints it
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ist = (d) => {
  const t = new Date(d.getTime() + 330 * 60000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(t.getUTCDate())} ${MON[t.getUTCMonth()]} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}`;
};

test('staff clash: assign and reassign report the other case and the clashing time; supervisor override', async () => {
  const db = await PGlite.create();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
  const coord = '22222222-2222-2222-2222-222222222222';
  const supervisor = '33333333-3333-3333-3333-333333333333';
  const staffA = '44444444-4444-4444-4444-444444444441';
  const staffB = '44444444-4444-4444-4444-444444444442';
  const staffC = '44444444-4444-4444-4444-444444444443';
  await db.query(`insert into profiles(id, workspace_id, full_name, role) values ($1, $2, 'Farhan investigator', 'investigator')`, [coord, ws]);
  await db.query(`insert into profiles(id, workspace_id, full_name, role) values ($1, $2, 'Meera Supervisor', 'supervisor')`, [supervisor, ws]);
  await db.query(`insert into profiles(id, workspace_id, full_name, role) values ($1, $2, 'Pritesh Sonawane', 'field_staff')`, [staffA, ws]);
  await db.query(`insert into profiles(id, workspace_id, full_name, role) values ($1, $2, 'Deepak Pawar', 'field_staff')`, [staffB, ws]);
  await db.query(`insert into profiles(id, workspace_id, full_name, role) values ($1, $2, 'Kavita More', 'field_staff')`, [staffC, ws]);

  const t0 = new Date(Date.now() + 26 * 3600000);
  t0.setUTCSeconds(0, 0);
  const at = (min) => new Date(t0.getTime() + min * 60000);
  let n = 0;
  async function newCase(bookedSlot = null) {
    n += 1;
    const [{ id: pid }] = (await db.query(`insert into patients(workspace_id, full_name, mobile) values ($1, $2, $3) returning id`,
      [ws, `Patient ${n}`, `98200${String(n).padStart(5, '0')}`])).rows;
    const caseNo = `HHC-261026-0000${n}`;
    const [{ id }] = (await db.query(`
      insert into cases(workspace_id, patient_id, case_no, booked_slot, booking_confirmed_at, stage, order_status)
      values ($1, $2, $3, $4, now(), 'deployment', 'unassigned') returning id`, [ws, pid, caseNo, bookedSlot])).rows;
    return { id, caseNo };
  }

  async function as(user, sql, params = []) {
    await db.exec('reset role');
    await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [user]);
    await db.exec('set role caredesk_app');
    try {
      return (await db.query(sql, params)).rows;
    } finally {
      await db.exec('reset role');
    }
  }
  async function errorOf(user, sql, params) {
    try { await as(user, sql, params); } catch (e) { return e.message; }
    return null;
  }

  // 1. Clash on the other visit's ETA: A is due on case 1 at t0; assigning A to case 2 thirty minutes later is refused
  const c1 = await newCase();
  await as(coord, `select assign_staff($1, $2, 'visit', $3)`, [c1.id, staffA, at(0).toISOString()]);
  const c2 = await newCase();
  const m1 = await errorOf(coord, `select assign_staff($1, $2, 'visit', $3)`, [c2.id, staffA, at(30).toISOString()]);
  expect(m1).toBe(`Staff clash: Pritesh Sonawane already has an active visit for ${c1.caseNo} at ${ist(at(0))} (SLA overlap). Supervisor override with reason required.`);

  // 2. Clash on the other case's booked slot (that visit has no ETA): the message shows the booked slot
  const c3 = await newCase(at(300).toISOString());
  await as(coord, `select assign_staff($1, $2, 'visit')`, [c3.id, staffB]);
  const c4 = await newCase();
  const m2 = await errorOf(coord, `select assign_staff($1, $2, 'visit', $3)`, [c4.id, staffB, at(320).toISOString()]);
  expect(m2).toContain(`Deepak Pawar already has an active visit for ${c3.caseNo} at ${ist(at(300))}`);

  // 3. Reassigning to a busy staff member: same message from reassign_staff
  const c5 = await newCase();
  const [{ assign_staff: asgC }] = await as(coord, `select assign_staff($1, $2, 'visit', $3)`, [c5.id, staffC, at(10).toISOString()]);
  const m3 = await errorOf(coord, `select reassign_staff($1, $2, $3, 'staff_unavailable', $4)`, [c5.id, asgC, staffA, at(10).toISOString()]);
  expect(m3).toContain(`Pritesh Sonawane already has an active visit for ${c1.caseNo} at ${ist(at(0))}`);

  // 4. A investigator's reason is not enough; a supervisor with a reason may override, and the reason is kept
  const m4 = await errorOf(coord, `select assign_staff($1, $2, 'visit', $3, null, 'primary', 'Patient insists')`, [c2.id, staffA, at(30).toISOString()]);
  expect(m4).toMatch(/^Staff clash: /);
  const [{ assign_staff: asgOver }] = await as(supervisor, `select assign_staff($1, $2, 'visit', $3, null, 'primary', 'Back-to-back in same building')`,
    [c2.id, staffA, at(30).toISOString()]);
  const [row] = (await db.query(`select staff_id, override_reason from assignments where id = $1`, [asgOver])).rows;
  expect(row).toEqual({ staff_id: staffA, override_reason: 'Back-to-back in same building' });

  // 5. Outside the 45-minute window there is no clash
  const c6 = await newCase();
  const [{ assign_staff: asgFree }] = await as(coord, `select assign_staff($1, $2, 'visit', $3)`, [c6.id, staffA, at(120).toISOString()]);
  expect(asgFree).toBeTruthy();
}, 45000);
