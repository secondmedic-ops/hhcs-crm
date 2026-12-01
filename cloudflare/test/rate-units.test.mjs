import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  deriveUnit,
  deriveCode,
  parseUnitText,
  cleanServiceName,
  buildSheetContext,
} from '../src/domain/rate-parser';

test('rate import auto unit-detection and code auto-generation unit tests', () => {
  // Real fixtures from the prompt:
  // Attendant / Caretaker (rows 2, 3)
  const r2Unit = deriveUnit({ row: 2, service_name: 'Attendant / Caretaker', unit: '12 hrs' });
  expect(r2Unit.unitKey).toBe('PER_12HR');
  expect(r2Unit.unitLabel).toBe('12 hrs');
  const r2Code = deriveCode('Attendant / Caretaker', r2Unit.unitKey);
  expect(r2Code.code).toBe('ATTENDANT-CARETAKER-12HR');
  expect(r2Code.code.length).toBeLessThanOrEqual(40);

  const r3Unit = deriveUnit({ row: 3, service_name: 'Attendant / Caretaker', unit: '24 hrs' });
  expect(r3Unit.unitKey).toBe('PER_24HR');
  expect(r3Unit.unitLabel).toBe('24 hrs');
  const r3Code = deriveCode('Attendant / Caretaker', r3Unit.unitKey);
  expect(r3Code.code).toBe('ATTENDANT-CARETAKER-24HR');
  expect(r3Code.code.length).toBeLessThanOrEqual(40);

  // General Nurse (rows 4, 7)
  const r4Unit = deriveUnit({ row: 4, service_name: 'General Nurse', unit: '12 hr' });
  expect(r4Unit.unitKey).toBe('PER_12HR');
  const r4Code = deriveCode('General Nurse', r4Unit.unitKey);
  expect(r4Code.code).toBe('GENERAL-NURSE-12HR');

  const r7Unit = deriveUnit({ row: 7, service_name: 'General Nurse', unit: '24 hr' });
  expect(r7Unit.unitKey).toBe('PER_24HR');
  const r7Code = deriveCode('General Nurse', r7Unit.unitKey);
  expect(r7Code.code).toBe('GENERAL-NURSE-24HR');

  // ICU Nurse (row 5)
  const r5Unit = deriveUnit({ row: 5, service_name: 'ICU Nurse', unit: '12 hr' });
  expect(r5Unit.unitKey).toBe('PER_12HR');
  const r5Code = deriveCode('ICU Nurse', r5Unit.unitKey);
  expect(r5Code.code).toBe('ICU-NURSE-12HR');

  // Critical Care Nurse (ICU Nurse) (row 6) - removes bracketed alias repeating the name
  const r6CleanName = cleanServiceName('Critical Care Nurse (ICU Nurse)');
  expect(r6CleanName).toBe('Critical Care Nurse');
  const r6Unit = deriveUnit({ row: 6, service_name: 'Critical Care Nurse (ICU Nurse)', unit: '12 hr' });
  expect(r6Unit.unitKey).toBe('PER_12HR');
  const r6Code = deriveCode('Critical Care Nurse (ICU Nurse)', r6Unit.unitKey);
  expect(r6Code.code).toBe('CRITICAL-CARE-NURSE-12HR');
  expect(r6Code.code.length).toBeLessThanOrEqual(40);

  // 1. Unit in dedicated column
  const fromCol = deriveUnit({ row: 10, service_name: 'Telemonitoring', unit: 'Per day' });
  expect(fromCol.source).toBe('column');
  expect(fromCol.unitKey).toBe('PER_DAY');
  expect(fromCol.unitLabel).toBe('Per day');

  // 2. Unit in rate cell ("₹1,200 / 12 hrs", "per day", "per visit")
  const fromRate1 = deriveUnit({ row: 11, service_name: 'Trained Attendant', b2c: '₹1,200 / 12 hrs' });
  expect(fromRate1.source).toBe('rate_cell');
  expect(fromRate1.unitKey).toBe('PER_12HR');
  expect(fromRate1.unitLabel).toBe('12 hrs');

  const fromRate2 = deriveUnit({ row: 12, service_name: 'Doctor Visit', b2b: '1500 per visit' });
  expect(fromRate2.source).toBe('rate_cell');
  expect(fromRate2.unitKey).toBe('PER_VISIT');
  expect(fromRate2.unitLabel).toBe('per visit');

  // 3. Unit in rate column header ("Rate per day")
  const fromHeader = deriveUnit(
    { row: 13, service_name: 'Oxygen Concentrator' },
    { rateColHeaders: { b2c: 'Rate per month' } }
  );
  expect(fromHeader.source).toBe('rate_header');
  expect(fromHeader.unitKey).toBe('PER_MONTH');

  // 4. Unit in section header ("Per Day Rates")
  const fromSection = deriveUnit(
    { row: 14, service_name: 'Equipment item' },
    { sectionHeaders: { 14: 'Per Day Equipment Rental' } }
  );
  expect(fromSection.source).toBe('section_header');
  expect(fromSection.unitKey).toBe('PER_DAY');

  // 5. Unit in service name or brackets ("Nurse (12 hr)", "per session")
  const fromName1 = deriveUnit({ row: 15, service_name: 'Nurse (12 hr)' });
  expect(fromName1.source).toBe('service_name');
  expect(fromName1.unitKey).toBe('PER_12HR');

  const fromName2 = deriveUnit({ row: 16, service_name: 'Home Physiotherapy (Per session)' });
  expect(fromName2.source).toBe('service_name');
  expect(fromName2.unitKey).toBe('PER_SESSION');

  // 6. Existing catalogue match
  const catalogue = [
    { code: 'WOUND-DRESS', name: 'Wound Dressing Standard', unit: 'visit', active: true },
    { code: 'EXISTING-BED', name: 'Hospital Bed Manual', unit: 'month', active: true },
  ];
  const fromCat = deriveUnit({ row: 17, service_name: 'Wound Dressing Standard' }, {}, catalogue);
  expect(fromCat.source).toBe('catalogue');
  expect(fromCat.unitKey).toBe('PER_VISIT');

  // 7. Unit missing -> not guessed, not silently defaulted
  const missing = deriveUnit({ row: 18, service_name: 'Mystery Care Service' });
  expect(missing.source).toBe('none');
  expect(missing.unitKey).toBe(null);
  expect(missing.unitLabel).toBe('');
  expect(missing.exception).toBe('unit not found in file');

  // 8. Same service with two units -> two separate lines and codes
  const s1 = deriveCode('Physiotherapy', 'PER_SESSION');
  const s2 = deriveCode('Physiotherapy', 'PER_MONTH');
  expect(s1.code).toBe('PHYSIOTHERAPY-SESSION');
  expect(s2.code).toBe('PHYSIOTHERAPY-MONTH');
  expect(s1.code).not.toBe(s2.code);

  // 9. Code clash against existing catalogue -> unique suffix added and capped at 40 chars
  const clash = deriveCode('Hospital Bed Manual', 'PER_MONTH', [
    { code: 'HOSPITAL-BED-MANUAL-MONTH', name: 'Other Bed', unit: 'month', active: true },
  ]);
  expect(clash.code).toBe('HOSPITAL-BED-MANUAL-MONTH-2');
  expect(clash.code.length).toBeLessThanOrEqual(40);

  // 10. Existing service reuse -> reuses code and marks isExisting: true
  const reuse = deriveCode('Hospital Bed Manual', 'PER_MONTH', catalogue);
  expect(reuse.isExisting).toBe(true);
  expect(reuse.code).toBe('EXISTING-BED');

  // 11. Override saved and reused: check override first
  const overridden = deriveUnit(
    { row: 20, service_name: 'Specialty Dressing Care' },
    {
      overrides: [
        { service_name: 'Specialty Dressing Care', unit: '12 hours', unit_key: 'PER_12HR' },
      ],
    }
  );
  expect(overridden.source).toBe('override');
  expect(overridden.unitKey).toBe('PER_12HR');
  expect(overridden.unitLabel).toBe('12 hours');
});

test('end-to-end: re-importing the 48-line file auto-detects units and codes without mass errors', async () => {
  const db = await createTestDb();
  const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(dir, f), 'utf8'));
  }

  const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
  const supervisor = 'ab7b548d-862e-4469-bf00-c09d63b56357';
  await db.query(`insert into profiles(id, workspace_id, full_name, role) values ($1, $2, 'Supervisor User', 'supervisor')`, [supervisor, ws]);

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

  // 1. Test save_rate_unit_mapping RPC
  await as(supervisor, `select save_rate_unit_mapping($1, $2, $3, $4)`, ['Custom Special Care', '12 hours', 'PER_12HR', 'CUSTOM-SPECIAL-CARE-12HR']);
  const mappings = await as(supervisor, `select service_name, unit, unit_key, code from rate_unit_mappings where workspace_id = $1`, [ws]);
  expect(mappings).toHaveLength(1);
  expect(mappings[0].service_name).toBe('Custom Special Care');
  expect(mappings[0].unit).toBe('12 hours');

  // 2. Build 48 mock rows representing the real 48 new services without codes in uploaded file
  // Units are embedded in the service names, rate cells, or dedicated units
  const rawRows = [
    { row: 2, name: 'Attendant / Caretaker (12-Hour)', b2c: '1200' },
    { row: 3, name: 'Attendant / Caretaker (24-Hour)', b2c: '1700' },
    { row: 4, name: 'General Nurse', unit: '12 hours', b2c: '2200' },
    { row: 5, name: 'ICU Nurse', unit: '12 hours', b2c: '2300' },
    { row: 6, name: 'Critical Care Nurse (ICU Nurse)', unit: '12 hours', b2c: '2600' },
    { row: 7, name: 'General Nurse', unit: '24 hours', b2c: '3500' },
    { row: 8, name: 'Telemonitoring', unit: 'Per day', b2c: '2500' },
    { row: 9, name: 'Telemonitoring', unit: 'Per month', b2c: '60000' },
    { row: 10, name: 'Nursing IV', unit: 'Per visit', b2c: '1500' },
    { row: 11, name: 'PICC Dressing', unit: 'Per dressing', b2c: '6000' },
    { row: 12, name: 'Doctor Visit – Intensivist', unit: 'Per visit', b2c: '5000' },
    { row: 13, name: 'Wound Dressing – standard', unit: 'Per visit', b2c: '1500' },
    { row: 14, name: 'Home Physiotherapy – Ortho', unit: 'Single session', b2c: '2000' },
    { row: 15, name: 'Holter Monitoring 24 hours', b2c: '4000' },
    { row: 16, name: 'Holter Monitoring 48 hours', b2c: '5500' },
    { row: 17, name: 'Holter Monitoring 72 hours', b2c: '7500' },
    { row: 18, name: 'ABPM', unit: '24 hours', b2c: '3750' },
    { row: 19, name: 'Ambulance', unit: 'Starting / location based', b2c: '3000' },
    { row: 20, name: 'Home Physiotherapy – Neuro', unit: 'Per session', b2c: '2000' },
    { row: 21, name: 'Home Physiotherapy – Cardiac', unit: 'Per session', b2c: '2000' },
    { row: 22, name: 'Oxygen Concentrator 5L – Philips', unit: 'Per month', b2c: '5000' },
    { row: 23, name: 'Oxygen Concentrator 10L', unit: 'Per month', b2c: '7000' },
    { row: 24, name: 'Portable Oxygen Concentrator', unit: 'Per month', b2c: '25000' },
    { row: 25, name: 'Jumbo Oxygen Cylinder', unit: 'Per month', b2c: '3000' },
    { row: 26, name: '10 Litre Oxygen Cylinder', unit: 'Per month', b2c: '2000' },
    { row: 27, name: '20 Litre Oxygen Cylinder', unit: 'Per month', b2c: '2700' },
    { row: 28, name: 'AIRVO (HFNC)', unit: 'Per month', b2c: '26000' },
    { row: 29, name: '5-Para Monitor – regular', unit: 'Per month', b2c: '5500' },
    { row: 30, name: 'Philips Ventilator EVO OBM', unit: 'Per month', b2c: '25000' },
    { row: 31, name: 'Astral 150 Ventilator', unit: 'Per month', b2c: '25000' },
    { row: 32, name: 'Philips A40 BiPAP', unit: 'Per month', b2c: '12000' },
    { row: 33, name: 'Philips AVAPS BiPAP with ST', unit: 'Per month', b2c: '10000' },
    { row: 34, name: 'Stellar 150', unit: 'Per month', b2c: '16000' },
    { row: 35, name: 'Lumis 150 BiPAP', unit: 'Per month', b2c: '7500' },
    { row: 36, name: 'Lumis 100 BiPAP', unit: 'Per month', b2c: '6500' },
    { row: 37, name: 'BMC BiPAP', unit: 'Per month', b2c: '3700' },
    { row: 38, name: 'CPAP AutoSet ResMed', unit: 'Per month', b2c: '4500' },
    { row: 39, name: 'DreamStation CPAP', unit: 'Per month', b2c: '5300' },
    { row: 40, name: 'Syringe Pump', unit: 'Per month', b2c: '4500' },
    { row: 41, name: 'Infusion Pump', unit: 'Per month', b2c: '4500' },
    { row: 42, name: 'DVT Pump – regular', unit: 'Per month', b2c: '4500' },
    { row: 43, name: 'Suction Machine – single jar', unit: 'Per month', b2c: '2200' },
    { row: 44, name: 'Suction Machine – double jar', unit: 'Per month', b2c: '3300' },
    { row: 45, name: '3-Function Motorised Bed', unit: 'Per month', b2c: '6000' },
    { row: 46, name: '5-Function Motorised Bed', unit: 'Per month', b2c: '9000' },
    { row: 47, name: 'Paramount AB5 ICU Bed', unit: 'Per month', b2c: '17000' },
    { row: 48, name: 'Air Mattress Tubular – 4 inch', unit: 'Per month', b2c: '2500' },
    { row: 49, name: 'X-ray at Home', unit: 'First Shot', b2c: '2000' },
  ];

  expect(rawRows).toHaveLength(48);

  // Auto-detect unit and auto-generate code for all 48 rows
  const existingCatalogue = (await as(supervisor, `select id, code, name, unit, category from services where workspace_id = $1`, [ws]));
  const learnedOverrides = mappings;
  const fileCodes = new Set();

  const preparedRows = rawRows.map((r) => {
    const du = deriveUnit(
      { row: r.row, unit: r.unit, b2c: r.b2c, service_name: r.name },
      { overrides: learnedOverrides },
      existingCatalogue
    );
    expect(du.unitKey).not.toBeNull();
    expect(du.unitLabel).toBeTruthy();

    const dc = deriveCode(r.name, du.unitKey, existingCatalogue, fileCodes, du.unitLabel);
    fileCodes.add(dc.code);

    const baseRow = {
      row: r.row,
      service_name: r.name,
      unit: du.unitLabel,
      b2c: r.b2c,
      effective_from: '2026-11-02',
    };

    if (dc.isExisting) {
      return {
        ...baseRow,
        service_id: dc.serviceId,
        service_code: dc.code,
      };
    }

    return {
      ...baseRow,
      new_service: {
        code: dc.code,
        name: r.name,
        category: 'homecare',
        unit: du.unitLabel,
      },
    };
  });

  // Check with rate_import_check: NO row should have "needs a unit" or "needs a service code"
  const [pv] = await as(
    supervisor,
    `select rate_import_check($1::jsonb, $2::jsonb) r`,
    [JSON.stringify(preparedRows), JSON.stringify({ sell_tax_basis: 'no_gst' })]
  );

  const checkResult = pv.r;
  const unitErrors = checkResult.rows.filter((r) =>
    r.errors.some((e) => e.toLowerCase().includes('unit') || e.toLowerCase().includes('service code'))
  );

  expect(unitErrors).toHaveLength(0);
  expect(checkResult.summary.new_services).toBeGreaterThan(0);
}, 120000);
