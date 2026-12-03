// Service days on the enquiry (20261028180000_enquiry_service_days): the Agent console sends days per product charged
// by time, create_enquiry stores them as case_items.period_days and SQL works out qty, line total and dates.
// Real migrations on PGlite, requests as caredesk_app with the user id set.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isTimed, daySpan, unitKey } from '../../src/lib/fmt.js';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('screen helpers: time-charged products and the requested date span', () => {
  expect(unitKey('per Shift ')).toBe('shift');
  expect(isTimed({ unit: '12 hours', category: 'caretaker_attendant' })).toBe(true);
  expect(isTimed({ unit: 'shift', category: 'nursing' })).toBe(true);
  expect(isTimed({ unit: 'month', category: 'equipment' })).toBe(true);
  expect(isTimed({ unit: '12 hours', category: 'lab' })).toBe(false);
  expect(isTimed({ unit: 'visit', category: 'nursing' })).toBe(false);
  expect(daySpan('2026-10-20', '2026-10-29')).toBe(10);
  expect(daySpan('2026-10-20', '2026-10-20')).toBe(1);
  expect(daySpan('2026-10-20', '2026-10-19')).toBe(null);
  expect(daySpan('2026-10-20', '')).toBe(null);
});

test('create_enquiry stores service days as the line period', async () => {
  const problems = [];
  const check = (cond, m) => { if (!cond) problems.push(m); };
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));

  const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
  const agent = 'a1111111-1111-4111-8111-111111111111';
  await db.query(`insert into profiles(id, workspace_id, full_name, role) values ($1,$2,'agent user','agent')`, [agent, ws]);
  async function as(sql, params = []) {
    await db.exec('reset role');
    await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [agent]);
    await db.exec('set role caredesk_app');
    try { return await db.transaction(async (tx) => (await tx.query(sql, params)).rows); } finally { await db.exec('reset role'); }
  }
  async function refused(sql, params, match) {
    try { await as(sql, params); problems.push(`expected "${match}": ${sql}`); }
    catch (e) { check(e.message.includes(match), `wrong error: ${e.message}`); }
  }
  const svc = Object.fromEntries((await db.query(`select code, id from services where workspace_id = $1
    and code in ('NURSE-12H', 'NURSING-GENERAL-12H', 'CARETAKER-12H', 'OXY-CONC', 'O2-CONC-5L-PHILIPS', 'WOUND-DRESSING-STANDARD')`, [ws])).rows.map((r) => [r.code, r.id]));
  check(Object.keys(svc).length === 6, 'rate-card codes present ' + JSON.stringify(svc));
  const enquiry = (extra) => as(`select create_enquiry($1::jsonb) r`, [JSON.stringify({
    patient: { full_name: 'Synthetic Patient', mobile: '98111' + String(Math.floor(Math.random() * 1e5)).padStart(5, '0'), address: '1 Test Rd', pincode: '400050' },
    services_requested: 'Home care', branch: 'Mahim', consent: true, expected_discharge_on: '2026-12-31', ...extra,
  })]);
  const lines = async (caseId) => Object.fromEntries((await as(`select service_code, unit, staff_count, shift, qty, unit_price, line_total, surcharge, period_days,
    service_start_on::text s, service_end_on::text e from case_items where case_id = $1`, [caseId])).map((r) => [r.service_code, r]));

  // A. caretaker 10 days (manual), nursing 15, oxygen by day 7, concentrator by month 45, wound dressing by visit
  const [{ r: a }] = await enquiry({
    requested_service_start_on: '2026-11-02',
    service_ids: [svc['CARETAKER-12H'], svc['NURSE-12H'], svc['OXY-CONC'], svc['O2-CONC-5L-PHILIPS'], svc['WOUND-DRESSING-STANDARD']],
    service_days: { [svc['CARETAKER-12H']]: 10, [svc['NURSE-12H']]: 15, [svc['OXY-CONC']]: 7, [svc['O2-CONC-5L-PHILIPS']]: 45, [svc['WOUND-DRESSING-STANDARD']]: 30 },
  });
  const l = await lines(a.case_id);
  const ct = l['CARETAKER-12H'];
  check(ct.period_days === 10 && Number(ct.qty) === 10 && Number(ct.line_total) === Number(ct.unit_price) * 10, 'A: caretaker 10 days ' + JSON.stringify(ct));
  check(ct.s === '2026-11-02' && ct.e === '2026-11-11', 'A: caretaker dates from the requested start ' + JSON.stringify(ct));
  check(l['NURSE-12H'].period_days === 15 && Number(l['NURSE-12H'].qty) === 15, 'A: nursing 15 shifts ' + JSON.stringify(l['NURSE-12H']));
  check(Number(l['OXY-CONC'].qty) === 7, 'A: oxygen 7 days');
  check(l['O2-CONC-5L-PHILIPS'].period_days === 45 && Number(l['O2-CONC-5L-PHILIPS'].qty) === 2, 'A: concentrator 45 days = 2 months');
  const wd = l['WOUND-DRESSING-STANDARD'];
  check(wd.period_days === null && Number(wd.qty) === 1 && wd.s === null, 'A: days ignored for a visit-priced item ' + JSON.stringify(wd));
  const [cs] = await as(`select subtotal from cases where id = $1`, [a.case_id]);
  const sum = Object.values(l).reduce((t, r) => t + Number(r.line_total), 0);
  check(Number(cs.subtotal) === sum, `A: case subtotal ${cs.subtotal} = lines ${sum}`);

  // B. no service_days: as before, quantity 1 and no period
  const [{ r: b }] = await enquiry({ service_ids: [svc['CARETAKER-12H']] });
  const lb = (await lines(b.case_id))['CARETAKER-12H'];
  check(lb.period_days === null && Number(lb.qty) === 1, 'B: no days, qty 1 ' + JSON.stringify(lb));

  // C. bad days are refused and nothing is created
  const [{ n: before }] = await as(`select count(*)::int n from cases`);
  await refused(`select create_enquiry($1::jsonb)`, [JSON.stringify({ patient: { full_name: 'X', mobile: '9811100001', address: 'a' }, consent: true, expected_discharge_on: '2026-12-31',
    service_ids: [svc['OXY-CONC']], service_days: { [svc['OXY-CONC']]: 0 } })], 'Service period must be 1 to 365 days');
  await refused(`select create_enquiry($1::jsonb)`, [JSON.stringify({ patient: { full_name: 'X', mobile: '9811100001', address: 'a' }, consent: true, expected_discharge_on: '2026-12-31',
    service_ids: [svc['OXY-CONC']], service_days: { [svc['OXY-CONC']]: 366 } })], 'Service period must be 1 to 365 days');
  await refused(`select create_enquiry($1::jsonb)`, [JSON.stringify({ patient: { full_name: 'X', mobile: '9811100001', address: 'a' }, consent: true, expected_discharge_on: '2026-12-31',
    service_ids: [svc['OXY-CONC']], service_days: { [svc['OXY-CONC']]: 7.5 } })], 'Service period must be 1 to 365 days');
  await refused(`select create_enquiry($1::jsonb)`, [JSON.stringify({ patient: { full_name: 'X', mobile: '9811100001', address: 'a' }, consent: true, expected_discharge_on: '2026-12-31',
    service_ids: [svc['OXY-CONC']], service_days: [7] })], 'Service days must be given per service');
  const [{ n: after }] = await as(`select count(*)::int n from cases`);
  check(after === before, 'C: no case created on refused days');

  // D. manpower items: 2 nurses x 15 days gives qty 30 and SQL line_total; staff_count 0 or 11 refused
  const [{ r: d }] = await enquiry({
    requested_service_start_on: '2026-11-05',
    items: [
      { service_id: svc['NURSING-GENERAL-12H'], shift: 'day', staff_count: 2, period_days: 15, qty: 1 },
      { service_id: svc['NURSE-12H'], shift: 'night', staff_count: 2, period_days: 15, qty: 1 },
    ],
  });
  const ld = await lines(d.case_id);
  const ng = ld['NURSING-GENERAL-12H'];
  check(ng.staff_count === 2 && ng.period_days === 15 && Number(ng.qty) === 30
    && Number(ng.unit_price) > 0 && Number(ng.line_total) === Number(ng.unit_price) * 30,
    'D: 2 nurses x 15 days 12h nursing ' + JSON.stringify(ng));
  const n12 = ld['NURSE-12H'];
  check(n12.staff_count === 2 && n12.period_days === 15 && Number(n12.qty) === 30
    && Number(n12.line_total) === Number(n12.unit_price) * 30,
    'D: 2 nurses x 15 days shift nursing ' + JSON.stringify(n12));

  const [{ n: beforeStaff }] = await as(`select count(*)::int n from cases`);
  await refused(`select create_enquiry($1::jsonb)`, [JSON.stringify({
    patient: { full_name: 'X', mobile: '9811100002', address: 'a' }, consent: true, expected_discharge_on: '2026-12-31',
    items: [{ service_id: svc['NURSING-GENERAL-12H'], shift: 'day', staff_count: 0, period_days: 15, qty: 1 }],
  })], 'Staff count must be 1 to 10');
  await refused(`select create_enquiry($1::jsonb)`, [JSON.stringify({
    patient: { full_name: 'X', mobile: '9811100003', address: 'a' }, consent: true, expected_discharge_on: '2026-12-31',
    items: [{ service_id: svc['NURSING-GENERAL-12H'], shift: 'day', staff_count: 11, period_days: 15, qty: 1 }],
  })], 'Staff count must be 1 to 10');
  const [{ n: afterStaff }] = await as(`select count(*)::int n from cases`);
  check(afterStaff === beforeStaff, 'D: no case created on refused staff_count');

  // E. Equipment units travel as staff_count; SQL calculates rental quantity and the short-rental surcharge.
  const consumable = 'b2222222-2222-4222-8222-222222222222';
  await db.query(`insert into services(id, workspace_id, code, name, category, unit, price)
    values ($1,$2,'TEST-CONSUMABLE','Synthetic consumable','consumables','unit',10)`, [consumable, ws]);
  const [{ r: e }] = await enquiry({ items: [
    { service_id: svc['O2-CONC-5L-PHILIPS'], staff_count: 2, period_days: 15, qty: 1 },
    { service_id: consumable, qty: 5 },
  ] });
  const le = await lines(e.case_id);
  const oxygen = le['O2-CONC-5L-PHILIPS'];
  const [expected] = await as(`select 2 * period_qty(unit, category, 15, 1) qty,
    round(price / 30 * 15, 2) * 2 rental,
    round(round(price / 30 * 15, 2) * 2 * 0.15, 2) surcharge
    from services where id = $1`, [svc['O2-CONC-5L-PHILIPS']]);
  expect(oxygen.staff_count).toBe(2);
  expect(oxygen.period_days).toBe(15);
  expect(Number(oxygen.qty)).toBe(expected.qty);
  expect(Number(expected.surcharge)).toBeGreaterThan(0);
  expect(Number(oxygen.surcharge)).toBe(Number(expected.surcharge));
  expect(Number(oxygen.line_total)).toBe(Number(expected.rental) + Number(expected.surcharge));
  expect(Number(le['TEST-CONSUMABLE'].qty)).toBe(5);
  expect(le['TEST-CONSUMABLE'].period_days).toBe(null);
  expect(Number(le['TEST-CONSUMABLE'].line_total)).toBe(50);

  const [{ r: maxEquipment }] = await enquiry({ items: [
    { service_id: svc['O2-CONC-5L-PHILIPS'], staff_count: 20, period_days: 15, qty: 1 },
  ] });
  expect((await lines(maxEquipment.case_id))['O2-CONC-5L-PHILIPS'].staff_count).toBe(20);
  await refused(`select create_enquiry($1::jsonb)`, [JSON.stringify({
    patient: { full_name: 'Synthetic limit test', mobile: '9811100004' }, consent: true,
    items: [{ service_id: svc['O2-CONC-5L-PHILIPS'], staff_count: 21, period_days: 15, qty: 1 }],
  })], 'equipment quantity must be 1 to 20');

  expect(problems).toEqual([]);
}, 180000);

test('create_enquiry saves a one-staff Caretaker 12-hour item for 15 days', async () => {
  const db = await createTestDb();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
  const agent = 'a1111111-1111-4111-8111-111111111112';
  await db.query(`insert into profiles(id, workspace_id, full_name, role) values ($1,$2,'agent user','agent')`, [agent, ws]);
  await db.exec('reset role');
  await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [agent]);
  await db.exec('set role caredesk_app');
  try {
    const [{ r }] = await db.transaction(async (tx) => (await tx.query(
      `select create_enquiry($1::jsonb) r`,
      [JSON.stringify({
        patient: { full_name: 'Caretaker Regression Patient', mobile: '9811100012' },
        consent: true,
        requested_service_start_on: '2026-11-06',
        items: [{
          service_id: (await tx.query(`select id from services where code = 'CARETAKER-12H'`)).rows[0].id,
          shift: 'day',
          staff_count: 1,
          period_days: 15,
          qty: 1,
        }],
      })]
    )).rows);
    const item = (await db.query(`select unit, staff_count, shift, period_days, qty
      from case_items where case_id = $1`, [r.case_id])).rows[0];
    expect(item).toMatchObject({ unit: '12 hours', staff_count: 1, shift: 'day', period_days: 15, qty: 15 });
  } finally {
    await db.exec('reset role');
    await db.close();
  }
}, 180000);
