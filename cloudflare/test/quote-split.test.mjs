import { test, expect } from 'vitest';
import { quoteSplit } from '../../src/lib/fmt.js';
import { generateQuotationPdfBytes } from '../../src/lib/pdf.js';

// Quotation split: services, equipment before the under-30-days extra, and the 15% extra add up to the case subtotal
test('quote split into services, equipment and the 15% extra', () => {
  const items = [
    { category: 'caretaker_attendant', line_total: 18000, surcharge: 0 },
    { category: 'beds', line_total: 1985.67, surcharge: 259 },
    { category: 'equipment', line_total: 6000, surcharge: 0 },
    { category: 'consumables', line_total: 1800, surcharge: 0 },
    { category: 'nursing', line_total: 5000, surcharge: 0, excluded: true },
  ];
  const s = quoteSplit(items);
  expect(s).toEqual({ svc: 18000, eqp: 9526.67, extra: 259 });
  expect(Math.round((s.svc + s.eqp + s.extra) * 100) / 100).toBe(27785.67);

  const pdf = new TextDecoder('latin1').decode(generateQuotationPdfBytes({
    k: { case_no: 'HHC-T', subtotal: 27785.67, discount_amount: 0, tax_amount: 5001.42, total: 32787.09 },
    items: items.map((it, i) => ({ ...it, service_name: `Item ${i}`, unit_price: 100, qty: 1, unit: 'month', period_days: it.surcharge ? 14 : null })),
  }));
  for (const s of ['(SERVICES)', '(EQUIPMENT)', '(Service Subtotal:)', '(Equipment Subtotal:)', '(Equipment cost below 30 Days \\(15%\\):)', '(Rs. 9,526.67)', '(Rs. 32,787.09)']) {
    expect(pdf).toContain(s);
  }
});
