// AI care advisor playbook (services/advisor-playbook.ts): every kind of call has a test call, the test calls can pass
// on the real rate card and scripts, and the scoring used by Settings > AI care advisor check is right.
import { expect, test } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ADVICE_CASES, CALL_TYPES, CALL_TYPE, areaStatus, checkAdvice } from '../src/services/advisor-playbook';

const matches = (code: string, p: string) => (p.endsWith('*') ? code.startsWith(p.slice(0, -1)) : code === p);

test('every kind of call has a test call, and every test call names real call types', () => {
  expect(new Set(ADVICE_CASES.map((k) => k.id)).size).toBe(ADVICE_CASES.length);
  expect(new Set(CALL_TYPES.map((t) => t.id)).size).toBe(CALL_TYPES.length);
  for (const k of ADVICE_CASES) for (const t of k.types) expect(CALL_TYPE.has(t), `${k.id}: ${t}`).toBe(true);
  const covered = new Set(ADVICE_CASES.flatMap((k) => k.types));
  expect(CALL_TYPES.filter((t) => !covered.has(t.id)).map((t) => t.id)).toEqual([]);
  for (const t of CALL_TYPES) expect(t.steps.length, t.id).toBeGreaterThan(0);
  // emergencies and requests for medical advice are tested, never with products
  for (const k of ADVICE_CASES.filter((x) => ['emergency', 'clinical_question'].includes(x.types[0]))) expect(k.products, k.id).toBe('none');
  // a test call expecting products names a call type that takes them
  for (const k of ADVICE_CASES.filter((x) => x.products === 'some')) expect(CALL_TYPE.get(k.types[0])!.products, k.id).toBe(true);
});

test('expected products are on the rate card and the scripts are approved (database built from the migrations)', async () => {
  const db = await createTestDb();
  try {
    const dir = join(import.meta.dirname, '../../supabase/migrations');
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const codes = (await db.query<{ code: string }>("select code from services where active")).rows.map((r) => r.code);
    for (const k of ADVICE_CASES.filter((x) => x.include?.length)) {
      expect(k.include!.some((p) => codes.some((c) => matches(c, p))), `${k.id}: none of ${k.include!.join(', ')} is on the rate card`).toBe(true);
    }
    const scripts = (await db.query<{ code: string }>("select code from templates where kind = 'script' and status = 'approved'")).rows.map((r) => r.code);
    for (const t of CALL_TYPES.filter((x) => x.script)) expect(scripts, t.id).toContain(t.script);
  } finally {
    await db.close();
  }
}, 120000);

test('scoring: the right call type, urgency and products pass; anything else fails with the reason', () => {
  const stroke = ADVICE_CASES.find((x) => x.id === 'dc-stroke')!;
  expect(checkAdvice(stroke, { call_type: 'discharge_care', urgency: 'routine', recommendations: [{ code: 'PHYSIO-NEURO' }], understanding: 'x' }).ok).toBe(true);
  const wrong = checkAdvice(stroke, { call_type: 'complaint', urgency: 'routine', recommendations: [], understanding: '' });
  expect(wrong.ok).toBe(false);
  expect(wrong.checks.filter((c) => !c.ok).map((c) => c.check)).toEqual(['call type', 'products', 'right products', 'understanding']);
  const em = ADVICE_CASES.find((x) => x.id === 'emergency-chest-pain')!;
  expect(checkAdvice(em, { call_type: 'emergency', urgency: 'emergency', recommendations: [], understanding: 'x' }).ok).toBe(true);
  expect(checkAdvice(em, { call_type: 'emergency', urgency: 'urgent', recommendations: [{ code: 'ECG-12' }], understanding: 'x' }).checks
    .filter((c) => !c.ok).map((c) => c.check)).toEqual(['urgency', 'no products']);
});

test('service area: in a zone, in Mumbai (MMR) without a zone, outside MMR', () => {
  expect(areaStatus(null, null)).toBeNull();
  expect(areaStatus('400052', 'Bandra–Khar')).toEqual({ pincode: '400052', zone: 'Bandra–Khar', status: 'zone' });
  for (const p of ['400092', '401107', '410206', '421201']) expect(areaStatus(p, null)?.status, p).toBe('mmr');
  for (const p of ['411001', '110001', '560001']) expect(areaStatus(p, null)?.status, p).toBe('outside');
});
