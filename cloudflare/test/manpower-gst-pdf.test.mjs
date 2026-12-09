import { test, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createRawTestDb, createTestDb } from './pglite.mjs';
import { isManpowerService } from '../../src/lib/service-groups.js';
import { generateQuotationPdfBytes } from '../../src/lib/pdf.js';

// The quotation PDF decides "no GST" with isManpowerService(); it must agree with SQL is_manpower_service(),
// which case_gst() uses for cases.tax_amount.
const MIGRATION = join(import.meta.dirname, '..', '..', 'supabase', 'migrations', '20261205110000_no_gst_on_manpower.sql');

const CASES = [
  // [category, name]
  ['nursing', 'General Nursing 12h'],
  ['eldercare', 'Caretaker /Attendant'],
  ['caretaker_attendant', 'Attendant 24h'],
  ['physiotherapy', 'Physiotherapy session'],
  [null, null],
  ['', ''],
  ['NURSING', 'ICU Nurse'],
  ['homecare', 'Holter Monitoring'],
  ['homecare', 'ECG at home'],
  ['homecare', 'Echocardiography'], // "ecg" only as a whole word
  ['homecare', 'X-ray at Home'],
  ['homecare', 'Xray portable'],
  ['homecare', 'X Ray chest'],
  ['homecare', 'Sleep Study'],
  ['homecare', 'ABPM 24h'],
  ['homecare', 'Telemonitoring'],
  ['homecare', 'Doctor Visit'],
  ['homecare', 'Physician consult'],
  ['homecare', 'Intensivist round'],
  ['nursing', 'DOCTOR on call'],
  ['lab', 'Blood test'],
  ['ECG', 'Resting'],
  ['xray', 'Chest'],
  ['diagnostics', 'Anything'],
  ['visit', 'Home visit'],
  ['doctor_visit', 'Consult'],
  ['equipment', 'Wheelchair'],
  ['Equipment', 'Oxygen Concentrator 5L'],
  ['beds', 'Fowler bed'],
  ['icu', 'ICU setup'],
  ['consumables', 'Gloves'],
  ['equipment_hire', 'Suction machine'],
  ['equipment hire', 'Nurse'], // not one of the listed categories
];

test('isManpowerService matches SQL is_manpower_service exactly', async () => {
  const sql = readFileSync(MIGRATION, 'utf8');
  const fn = sql.match(/create or replace function is_manpower_service[\s\S]*?\$\$;/)[0];
  const db = await createRawTestDb();
  try {
    await db.exec(fn);
    for (const [category, name] of CASES) {
      const { rows } = await db.query('select public.is_manpower_service($1, $2) as m', [category, name]);
      expect([category, name, isManpowerService(category, name)]).toEqual([category, name, rows[0].m]);
    }
  } finally {
    await db.close();
  }
});

const pdfText = (args) => new TextDecoder('latin1').decode(generateQuotationPdfBytes(args));

test('quotation PDF: no GST on Manpower lines, GST total is the case tax', () => {
  // Nursing 10,000 (Manpower) + Wheelchair 2,000 (equipment), 10% discount 1,200:
  // GST base = 12,000 - 1,200 - 10,000 = 800, GST = 144 (what case_gst() stores in cases.tax_amount)
  const items = [
    { category: 'nursing', service_name: 'General Nursing 12h', unit_price: 1000, qty: 10, period_days: 10, staff_count: 1, unit: 'shift', line_total: 10000 },
    { category: 'equipment', service_name: 'Wheelchair', unit_price: 2000, qty: 1, period_days: 30, unit: 'month', line_total: 2000, surcharge: 0 },
  ];
  const pdf = pdfText({ k: { case_no: 'HHC-MP1', subtotal: 12000, discount_amount: 1200, discount_pct: 10, tax_amount: 144, total: 10944 }, items });
  expect(pdf).toContain('(\\227)'); // em dash in the Manpower line's GST cell
  expect(pdf).toContain('(360.00)'); // 18% of the equipment line
  expect(pdf).not.toContain('(1,800.00)'); // no 18% on the nursing line
  expect(pdf).toContain('(10,000.00)'); // nursing total without GST
  expect(pdf).toContain('(2,360.00)'); // equipment total with GST
  expect(pdf).toContain('(Taxable Amount:)');
  expect(pdf).toContain('(Rs. 800.00)'); // subtotal - discount - manpower
  expect(pdf).toContain('(GST \\(18%\\):)');
  expect(pdf).toContain('(Rs. 144.00)'); // cases.tax_amount
  expect(pdf).toContain('(Rs. 10,944.00)');
  expect(pdf).toContain('GST 18%'); // column still shown
});

test('quotation PDF: fallback GST leaves out Manpower and never goes below zero', () => {
  const items = [
    { category: 'nursing', service_name: 'Attendant', unit_price: 500, qty: 10, line_total: 5000 },
    { category: 'lab', service_name: 'Blood test', unit_price: 1000, qty: 1, line_total: 1000 },
  ];
  const pdf = pdfText({ k: { case_no: 'HHC-MP2', subtotal: 6000, discount_amount: 0 }, items });
  expect(pdf).toContain('(Rs. 1,000.00)'); // taxable = 6,000 - 5,000
  expect(pdf).toContain('(Rs. 180.00)'); // fallback GST 18% of 1,000

  const big = pdfText({ k: { case_no: 'HHC-MP3', subtotal: 6000, discount_amount: 1500 }, items });
  expect(big).toContain('(Taxable Amount:)');
  expect(big).toContain('(Rs. 0.00)'); // 6,000 - 1,500 - 5,000 floored at 0
});

test('quotation PDF: every line Manpower hides the GST column and the GST rows', () => {
  const items = [
    { category: 'nursing', service_name: 'General Nursing 12h', unit_price: 1000, qty: 10, period_days: 10, staff_count: 1, unit: 'shift', line_total: 10000 },
    { category: 'eldercare', service_name: 'Caretaker /Attendant', unit_price: 800, qty: 10, period_days: 10, staff_count: 1, unit: 'shift', line_total: 8000 },
  ];
  const pdf = pdfText({ k: { case_no: 'HHC-MP4', subtotal: 18000, discount_amount: 900, discount_pct: 5, tax_amount: 0, total: 17100 }, items });
  expect(pdf).not.toContain('GST');
  expect(pdf).not.toContain('Taxable Amount');
  expect(pdf).not.toContain('(\\227)');
  expect(pdf).toContain('(Discount \\(5%\\):)');
  expect(pdf).toContain('(Rs. 17,100.00)');
});

// End to end on the real migrations: a case with a Manpower line and a taxed line, after a discount.
// The PDF's GST total must be the case's tax_amount (case_gst()), and only the non-Manpower line shows line GST.
test('quotation PDF from a real case: GST equals cases.tax_amount, Manpower line has none', { timeout: 180000 }, async () => {
  const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const agent = '84000000-0000-4000-8000-000000000001';
    await db.query(`insert into profiles (id, workspace_id, role, full_name, email, active) values ($1, $2, 'agent', 'PDF Agent', 'pdfgst@example.com', true)`, [agent, ws]);
    const manpower = (await db.query(`select id from services where workspace_id = $1 and active and price > 0 and is_manpower_service(category, name) order by code limit 1`, [ws])).rows[0];
    const other = (await db.query(`select id from services where workspace_id = $1 and active and price > 0 and category in ('equipment', 'beds', 'equipment_hire') order by code limit 1`, [ws])).rows[0];
    expect(manpower?.id && other?.id, 'seeded manpower and equipment services').toBeTruthy();

    const as = async (sql, params = []) => {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [agent]);
      await db.exec('set role caredesk_app');
      try { return await db.transaction(async (tx) => (await tx.query(sql, params)).rows); } finally { await db.exec('reset role'); }
    };
    const [{ res: enq }] = await as(`select create_enquiry($1::jsonb) as res`, [JSON.stringify({
      patient: { full_name: 'PDF GST Patient', mobile: '9820300021', address: '2 Test Road', pincode: '400050' },
      caller_name: 'Caller PDF', caller_mobile: '9820300021', service_location: 'home', consent: true,
      service_ids: [manpower.id, other.id], service_days: { [manpower.id]: 5, [other.id]: 5 },
    })]);
    const cid = enq.case_id;
    await as(`select set_discount($1, 5, 'test')`, [cid]);

    const [k] = await as(`select * from v_cases where id = $1`, [cid]);
    const items = await as(`select * from case_items where case_id = $1 and not excluded order by created_at`, [cid]);
    const mpItems = items.filter((it) => isManpowerService(it.category, it.service_name));
    const taxed = items.filter((it) => !isManpowerService(it.category, it.service_name));
    expect(mpItems.length).toBeGreaterThan(0);
    expect(taxed.length).toBeGreaterThan(0);
    // JS and SQL agree on these very rows
    for (const it of items) {
      const [{ m }] = (await db.query(`select is_manpower_service($1, $2) as m`, [it.category, it.service_name])).rows;
      expect(isManpowerService(it.category, it.service_name)).toBe(m);
    }

    const pdf = pdfText({ k, items });
    const inr = (n) => Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    expect(Number(k.tax_amount)).toBeGreaterThan(0);
    expect(pdf).toContain('(GST \\(18%\\):)');
    expect(pdf).toContain(`(Rs. ${inr(k.tax_amount)})`);
    const mpTotal = mpItems.reduce((a, it) => a + Number(it.line_total), 0);
    expect(pdf).toContain(`(Rs. ${inr(Math.max(0, Number(k.subtotal) - Number(k.discount_amount) - mpTotal))})`); // Taxable Amount
    expect(pdf).toContain('(\\227)');
    for (const it of mpItems) expect(pdf).toContain(`(${inr(it.line_total)})`); // total without GST
    for (const it of taxed) expect(pdf).toContain(`(${inr(Math.round(Number(it.line_total) * 18) / 100)})`);
  } finally {
    await db.close();
  }
});
