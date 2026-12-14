import { test, expect } from 'vitest';
import {
  mapRateHeaders,
  mapPartnerB2BHeaders,
  resolvePartnerB2BService,
  normalizeTaxBasis,
  sheetCategory,
} from '../src/domain/rate-sheet';
import { deriveUnit, deriveCode } from '../src/domain/rate-parser';
import { SERVICE_GROUPS, serviceGroup } from '../../src/lib/service-groups.js';

test('latest headings map Type separately and B2B never becomes a patient selling price', () => {
  const map = mapRateHeaders(['Service/ Equipment', 'Category', 'Type', 'Quotation Start (B2B)']);
  expect(map).toMatchObject({ service_name: '0', category: '1', service_type: '2', b2b: '3', b2c: '', unit: '' });
  expect(mapRateHeaders(['Service Name', 'Unit', 'B2B Rate', 'B2C Rate']))
    .toMatchObject({ service_name: '0', unit: '1', b2b: '2', b2c: '3' });
  expect(mapRateHeaders(['BMM B2C / Listed Tariff']).b2c).toBe('');
});

test('equipment types require an explicit billing unit and never inherit a previous sheet unit', () => {
  const catalogue = [{ code: 'SAMPLE-PUMP', name: 'Example Pump', unit: 'month' }];
  const context = { overrides: [{ service_name: 'Example Pump', unit: 'day', unit_key: 'PER_DAY' }] };
  for (const type of ['Respiratory', 'Bed', 'Diagnostics', 'Infusion']) {
    const unit = deriveUnit({ service_name: 'Example Pump', service_type: type }, context, catalogue);
    expect(unit.unitLabel).toBe('');
    expect(unit.exception).toContain('confirm');
  }
  expect(deriveUnit({ service_name: 'Example Pump', service_type: 'Respiratory', unit: 'month' }, context, catalogue).unitLabel).toBe('month');
  expect(deriveUnit({ service_type: 'Respiratory', category: 'Equipment Hire' }, context, catalogue).unitLabel).toBe('month');
  expect(deriveUnit({ service_name: 'Telemonitoring', service_type: 'Diagnostics', category: 'Diagnostics' }).unitLabel).toBe('day');
  expect(deriveUnit({ service_type: '24 hours / 24x7' }).unitLabel).toBe('24 hours');
  expect(deriveUnit({ service_type: 'Visit; up to 2 hours' }).unitLabel).toBe('visit');
  expect(deriveUnit({ service_type: 'Procedure' }).unitLabel).toBe('procedure');
  expect(deriveUnit({ service_type: '48 Hours' }).unitLabel).toBe('48 hours');
  expect(deriveUnit({ service_type: '72 Hours' }).unitLabel).toBe('72 hours');
});

test('the four display groups keep diagnostics and doctors out of legacy home-care groups', () => {
  expect(SERVICE_GROUPS.map(([, label]) => label)).toEqual(['Manpower', 'Doctor Visit', 'Equipment Hire', 'Diagnostics']);
  for (const [category, name, group] of [
    ['nursing', 'Example Nurse', 'manpower'],
    ['physio', 'Example Physiotherapy', 'manpower'],
    ['homecare', 'Doctor Visit', 'doctor_visit'],
    ['visit', 'Doctor Visit', 'doctor_visit'],
    ['beds', 'Example Bed', 'equipment_hire'],
    ['equipment', 'Example Pump', 'equipment_hire'],
    ['lab', 'Example Blood Test', 'diagnostics'],
    ['ecg', 'Example ECG', 'diagnostics'],
    ['xray', 'Example X-ray', 'diagnostics'],
    ['homecare', 'Holter Monitoring 48 Hrs', 'diagnostics'],
    ['homecare', '12 Hours Sleep Study', 'diagnostics'],
  ]) expect(serviceGroup({ category, name })).toBe(group);
  expect(sheetCategory('Manpower', 'Example Physiotherapy')).toBe('physio');
  expect(sheetCategory('Manpower', 'Example Nurse')).toBe('nursing');
  expect(sheetCategory('Equipment Hire', 'Example Bed')).toBe('beds');
  expect(sheetCategory('Doctor Visit', 'Example Doctor')).toBe('visit');
  expect(sheetCategory('Diagnostics', 'Example ECG')).toBe('ecg');
});

test('latest diagnostic labels reuse exact catalogue codes and their units without creating duplicate products', () => {
  const catalogue = [{ id: 'example', code: 'XR-HOME', name: 'X-ray at Home', unit: 'First Shot' }];
  const row = { service_name: 'X-ray at Home – First Shoot', category: 'Diagnostics', service_type: 'Diagnostics' };
  const unit = deriveUnit(row, {}, catalogue);
  expect(unit.unitLabel).toBe('First Shot');
  expect(deriveCode(row.service_name, unit.unitKey, catalogue, new Set(), unit.unitLabel))
    .toMatchObject({ code: 'XR-HOME', isExisting: true, serviceId: 'example' });
  expect(deriveCode(row.service_name, 'PER_MONTH', catalogue, new Set(), 'month').isExisting).toBe(false);
  expect(deriveUnit({ ...row, service_name: 'Unknown imaging service' }, {}, catalogue).unitLabel).toBe('');
});

test('partner B2B upload maps Service/Equipment, Category, Type, Partner price and matches existing services only', () => {
  const map = mapPartnerB2BHeaders(['Service/Equipment', 'Category', 'Type', 'Partner price'], { code: 'SAGAR', name: 'Sagar Enterprise' });
  expect(map).toMatchObject({
    service_name: '0',
    category: '1',
    service_type: '2',
    b2b: '3',
    service_code: '',
    unit: '',
  });

  const catalogue = [
    { id: 's1', code: 'CARETAKER-12H', name: 'Caretaker /Attendant', unit: '12 hours', category: 'eldercare', active: true },
    { id: 's2', code: 'O2-CONC-5L-PHILIPS', name: 'Oxygen Concentrator 5L – Philips', unit: 'month', category: 'equipment', active: true },
    { id: 's3', code: 'HOLTER-24H', name: 'Holter Monitoring', unit: '24 hours', category: 'homecare', active: true },
    { id: 's4', code: 'HOLTER-48H', name: 'Holter Monitoring', unit: '48 hours', category: 'homecare', active: true },
  ];

  const duCaretaker = deriveUnit({ service_name: 'Caretaker / Attendant', category: 'Manpower', service_type: '12 hours' }, {}, catalogue);
  expect(duCaretaker.unitLabel).toBe('12 hours');
  expect(resolvePartnerB2BService({ service_name: 'Caretaker / Attendant', unit: duCaretaker.unitLabel, unitKey: duCaretaker.unitKey }, catalogue))
    .toMatchObject({ service: catalogue[0], matchedBy: 'name_unit' });

  const duEquip = deriveUnit({ service_name: 'Oxygen Concentrator 5L - Philips', category: 'Equipment Hire', service_type: 'Respiratory' }, {}, catalogue);
  expect(duEquip.unitLabel).toBe('month');
  expect(resolvePartnerB2BService({ service_name: 'Oxygen Concentrator 5L - Philips', unit: duEquip.unitLabel, unitKey: duEquip.unitKey }, catalogue))
    .toMatchObject({ service: catalogue[1], matchedBy: 'name_unit' });

  const duHolter = deriveUnit({ service_name: 'Holter Monitoring', category: 'Diagnostics', service_type: '48 Hours' }, {}, catalogue);
  expect(duHolter.unitLabel).toBe('48 hours');
  expect(resolvePartnerB2BService({ service_name: 'Holter Monitoring', unit: duHolter.unitLabel, unitKey: duHolter.unitKey }, catalogue))
    .toMatchObject({ service: catalogue[3], matchedBy: 'name_unit' });

  // Unmatched names stay unmatched (existing catalogue only; never creates new services)
  expect(resolvePartnerB2BService({ service_name: 'Brand New Unknown Service', unit: 'day' }, catalogue))
    .toMatchObject({ service: null, matchedBy: 'none' });

  // Real partner wording vs real catalogue names (7 Dec 2026: 58 of 78 rows were "No match")
  const real = [
    { id: 'c12', code: 'CARETAKER-12H', name: 'Caretaker /Attendant', unit: '12 hours' },
    { id: 'c24', code: 'CARETAKER-24H', name: 'Caretaker /Attendant', unit: '24 hours' },
    { id: 'ng', code: 'NURSING-GENERAL-12H', name: 'General Nursing (ANM/GNM)', unit: '12 hours' },
    { id: 'ni', code: 'NURSING-ICU-12H', name: 'ICU Nursing (GNM/BSc/ANM)', unit: '12 hours' },
    { id: 'nc', code: 'NURSING-CRITICAL-12H', name: 'Critical Care Nursing (Ventilator/BiPAP support)', unit: '12 hours' },
    { id: 'o10', code: 'O2-CONC-10L', name: 'Oxygen Concentrator 10L', unit: 'month' },
    { id: 'o5', code: 'O2-CONC-5L-PHILIPS', name: 'Oxygen Concentrator 5L – Philips', unit: 'month' },
    { id: 'h24', code: 'HOLTER-24H', name: 'Holter Monitoring', unit: '24 hours' },
    { id: 'h48', code: 'HOLTER-48H', name: 'Holter Monitoring', unit: '48 hours' },
    { id: 'pn', code: 'PHYSIO-NEURO', name: 'Home Physiotherapy – Neuro', unit: 'session' },
  ];
  const pick = (service_name, unit) => resolvePartnerB2BService({ service_name, unit }, real);
  expect(pick('Attendant / Caretaker', '12 hours')).toMatchObject({ service: { code: 'CARETAKER-12H' } });
  expect(pick('Attendant / Caretaker', '24 hours')).toMatchObject({ service: { code: 'CARETAKER-24H' } });
  expect(pick('General Nurse', '12 hours')).toMatchObject({ service: { code: 'NURSING-GENERAL-12H' } });
  expect(pick('ICU Nurse (Critical Care)', '12 hours')).toMatchObject({ service: { code: 'NURSING-ICU-12H' } });
  expect(pick('Critical Care Nurse', '12 hours')).toMatchObject({ service: { code: 'NURSING-CRITICAL-12H' } });
  expect(pick('O2 Concentrator 10 Litre', 'month')).toMatchObject({ service: { code: 'O2-CONC-10L' } });
  expect(pick('Physiotherapy Neuro', 'session')).toMatchObject({ service: { code: 'PHYSIO-NEURO' } });
  // Never guesses: same name in two units without a unit, or a unit the catalogue doesn't have
  expect(pick('Attendant / Caretaker', '')).toMatchObject({ service: null, matchedBy: 'ambiguous' });
  expect(pick('Holter Monitor', '96 hours').service).toBe(null);

  expect(normalizeTaxBasis('Includes GST')).toBe('incl_gst');
  expect(normalizeTaxBasis('GST extra')).toBe('excl_gst');
  expect(normalizeTaxBasis('No GST charged')).toBe('no_gst');
});
