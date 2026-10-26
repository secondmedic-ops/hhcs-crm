// Agent console quick search (src/lib/care-search.js): every rate-card product is reachable from at least one
// condition, and the common calls ("accident", "stroke", "bedsore", "oxygen") bring up the right products.
import { test, expect } from 'vitest';
import { NEEDS, needsOf, needsFor, searchProducts } from '../../src/lib/care-search.js';

// active rate card, 26 Oct 2026
const CODES = `BED-MOTOR-3FN BED-MOTOR-5FN BED-HOSP BED-ICU BED-MANUAL-2FN BED-MANUAL-3FN BED-ICU-PARAMOUNT-AB5 TYNA-BED
CAVILON-SP MOUTH-CHX GLOVES-BOX FEED-SYR-60 MOIST-CREAM ECG-HOME-ACQ ECG-HOME-URGENT ECG-HOME-INTERP ECG-12
ATTEND-12H CARETAKER-24H CARETAKER-12H ELDER-CARE O2-CYL-10L O2-CYL-20L 5-PARA-MONITOR-REGULAR AIR-MATTRESS-TUBULAR-4-INCH
AIR-MATTRESS-TUBULAR-8-INCH AIRBED AIRVO-HFNC ASTRAL-150-VENT BP-MONITOR BMC-BIPAP THERMO-DIG CPAP-AUTOSET-RESMED DREAMSTATION-CPAP
DVT-PUMP-REGULAR HFNC INFUSION-PUMP O2-CYL-JUMBO LUMIS-100-BIPAP LUMIS-150-BIPAP MONITOR O2-CONC-10L O2-CONC-5L-PHILIPS OXY-CONC OXY-CYL
PHILIPS-A40-BIPAP PHILIPS-AVAPS-BIPAP-ST PHILIPS-VENT-EVO-OBM PORTABLE-O2-CONC SPO2-PROBE STELLAR-150 SUCTION-MC-DOUBLE-JAR
SUCTION-MC-SINGLE-JAR SUCTION SYRINGE-PUMP WALKER-DOUBLE-BAR WHEELCHAIR-NORMAL WHEELCHAIR-COMMODE ABPM-24H DOCTOR-VISIT-INTENSIVIST
HOLTER-72H HOLTER-48H HOLTER-24H HOMECARE TELEMONITORING-DAY TELEMONITORING-MONTH VENT-HOME MINI-ICU LAB-CBC LAB-HBA1C LAB-KFT
LAB-LIPID LAB-LFT LAB-PANEL LAB-THY NURSING-CRITICAL-12H NURSING-GENERAL-12H NURSING-ICU-12H NURSE-12H NURS-HOME NURSING-IV-BD
NURSING-IV-VISIT NURSING-IV-TDS PICC-DRESSING PICC-DRESSING-ALBUMIN WOUND-DRESSING-LARGE WOUND-DRESSING-STANDARD AMBULANCE
PHYSIO-CARDIAC PHYSIO-NEURO PHYSIO-ORTHO-SINGLE PHYSIO-ORTHO-PACKAGE PHYSIO-PULMONARY PHYSIO-HOME VISIT-STD VISIT-URG
XR-PRINT XR-ADDITIONAL XR-CHEST XR-LIMB XR-HOME`.split(/\s+/);

const svc = (code, name, category) => ({ id: code, code, name, category });
const SERVICES = [
  svc('XR-LIMB', 'Portable X-ray · Limb / Joint', 'xray'), svc('PHYSIO-ORTHO-SINGLE', 'Home Physiotherapy – Ortho', 'physio'),
  svc('WHEELCHAIR-NORMAL', 'Wheelchair – normal', 'equipment'), svc('WOUND-DRESSING-STANDARD', 'Wound Dressing – standard', 'nursing'),
  svc('O2-CONC-10L', 'Oxygen Concentrator 10L', 'equipment'), svc('LAB-THY', 'Thyroid Profile (T3, T4, TSH)', 'lab'),
  svc('PHYSIO-NEURO', 'Home Physiotherapy – Neuro', 'physio'), svc('AIR-MATTRESS-TUBULAR-4-INCH', 'Air Mattress Tubular – 4 inch', 'equipment'),
  svc('CAVILON-SP', '3M Cavilon No-Sting Barrier Film Spray', 'consumables'),
];
const codes = (q) => searchProducts(q, SERVICES).results.map((r) => r.service.code);

test('every product on the rate card belongs to at least one condition', () => {
  const orphans = CODES.filter((c) => needsOf(c).length === 0);
  expect(orphans).toEqual([]);
});

test('every condition pattern still finds a product', () => {
  const dead = NEEDS.flatMap((n) => n.codes.filter((p) => !CODES.some((c) => (p.endsWith('*') ? c.startsWith(p.slice(0, -1)) : c === p))).map((p) => `${n.label}: ${p}`));
  expect(dead).toEqual([]);
});

test('accident brings up X-ray, ortho physio, wheelchair and dressing, not thyroid', () => {
  const r = codes('accident');
  expect(r).toEqual(expect.arrayContaining(['XR-LIMB', 'PHYSIO-ORTHO-SINGLE', 'WHEELCHAIR-NORMAL', 'WOUND-DRESSING-STANDARD']));
  expect(r).not.toContain('LAB-THY');
  expect(needsFor('Accident')[0].label).toBe('Accident and injury');
});

test('partial words, phrases, sentences and product words', () => {
  expect(codes('acci')).toContain('XR-LIMB');                                   // while typing
  expect(codes('my mother fell and broke her hip')).toEqual(expect.arrayContaining(['XR-LIMB', 'PHYSIO-ORTHO-SINGLE']));
  expect(codes('stroke')).toEqual(expect.arrayContaining(['PHYSIO-NEURO', 'AIR-MATTRESS-TUBULAR-4-INCH']));
  expect(codes('bed sore')).toEqual(expect.arrayContaining(['CAVILON-SP', 'WOUND-DRESSING-STANDARD']));
  expect(codes('oxygen')[0]).toBe('O2-CONC-10L');                                // named product first
  expect(codes('thyroid')).toEqual(['LAB-THY']);
  expect(codes('lakwa')).toContain('PHYSIO-NEURO');
  expect(codes('the and for')).toEqual([]);
  expect(codes('')).toEqual([]);
});
