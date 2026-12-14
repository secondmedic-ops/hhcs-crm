// The Terms & Conditions form filled in with the patient's details, and the quote e-mail (11 Dec 2026).
import { describe, expect, test, vi } from 'vitest';
vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));
import { appendBase64, fitText, pdfText, termsAppendix } from '../src/domain/terms-fill';
import { quoteEmail, quoteResponseUrl, whatsappWithLink } from '../src/services/quote-terms';
// @ts-expect-error plain JS module shared with the browser
import { termsLayout } from '../../src/lib/terms-layout.js';

const bytesOf = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const textOf = (b: Uint8Array) => Array.from(b, (n) => String.fromCharCode(n)).join('');

/** A one-page form: the same shape as the hospital's file (top-left page flip, one text block per cell). */
function formPdf(labels: string[]) {
  const cell = (x: number, y: number, t: string) => `q\n1 0 0 1 ${x} ${y} cm\nBT\n/F1 8 Tf\n1 0 0 -1 0 0 Tm\n(${t}) Tj\nET\nQ\n`;
  const content = '1 0 0 -1 0 792 cm\n' + cell(59.8, 100, 'Particulars') + cell(275.8, 100, 'Details') + labels.map((l, i) => cell(59.8, 112 + i * 12, l)).join('');
  const objs = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Count 1/Kids[3 0 R]>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    `<</Length ${content.length}>>\nstream\n${content}\nendstream`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'];
  let out = '%PDF-1.4\n'; const at: number[] = [];
  objs.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 6\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<</Size 6/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return bytesOf(out);
}
const LABELS = ['Patient full name', 'Service delivery address', 'Patient contact number', 'Date and time of consent'];

describe('Terms form', () => {
  test('finds the labels; other rows and other files are left alone', async () => {
    const pdf = formPdf(LABELS);
    const l = await termsLayout(pdf);
    expect(l.fields.map((f: any) => f.key)).toEqual(['patient_name', 'address', 'mobile']);
    expect(l.fields[0]).toMatchObject({ page: 3, x: 275.8, y: 680 });
    expect(await termsLayout(formPdf(['Some other row']))).toBeNull();
    expect(await termsLayout(bytesOf('%PDF-1.4\n% no form here\n%%EOF\n'))).toBeNull();
  });

  test('appends the details after the untouched file, with a correct cross-reference table', async () => {
    const pdf = formPdf(LABELS);
    const extra = termsAppendix(await termsLayout(pdf), { patient_name: 'Asha (Test) Rao', address: '10 Hill Road, Mumbai', mobile: null })!;
    const all = textOf(pdf) + textOf(extra);
    expect(all).toContain('(Asha \\(Test\\) Rao) Tj');
    expect(all).toContain('(10 Hill Road, Mumbai) Tj');
    const start = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(all)![1]);
    expect(all.slice(start, start + 4)).toBe('xref');
    const entries = [...all.slice(start).matchAll(/(\d+) 1\n(\d{10}) 00000 n \n/g)];
    expect(entries.length).toBe(4); // font, save, our text, the page
    for (const [, n, pos] of entries) expect(all.slice(Number(pos)).startsWith(`${n} 0 obj\n`)).toBe(true);
    for (const [, len, body] of textOf(extra).matchAll(/<<\/Length (\d+)>>\nstream\n([\s\S]*?)\nendstream/g)) expect(body.length).toBe(Number(len));
  });

  test('nothing to fill in: the file goes out as uploaded', async () => {
    const l = await termsLayout(formPdf(LABELS));
    expect(termsAppendix(l, {})).toBeNull();
    expect(termsAppendix(l, null)).toBeNull();
    expect(termsAppendix(null, { patient_name: 'A' })).toBeNull();
  });

  test('a name in another script stays blank, long text is made to fit', () => {
    expect(pdfText('रवि Kumar')).toBe('');
    expect(pdfText('José’s – 12')).toBe("José's - 12");
    expect(fitText('Short', 276)).toEqual({ size: 8, lines: ['Short'] });
    const long = fitText('Flat 1203, B wing, Very Long Cooperative Housing Society, Near The Old Post Office, Swami Vivekanand Road, Santacruz West, Mumbai, 400054', 276);
    expect(long.lines).toHaveLength(2);
    expect(fitText('word '.repeat(200).trim(), 276).lines).toHaveLength(2);
  });

  test('the e-mail form of the file', () => {
    for (const n of [10, 57, 100, 114, 118993]) {
      const file = Buffer.alloc(n, 7), extra = Uint8Array.from({ length: 300 }, (_, i) => i % 256);
      const mime = file.toString('base64').replace(/.{76}(?=.)/g, '$&\r\n');
      const out = appendBase64(mime, extra);
      expect(Buffer.from(out.replace(/\r\n/g, ''), 'base64').equals(Buffer.concat([file, extra]))).toBe(true);
      expect(out.split('\r\n').every((l, i, a) => l.length === 76 || (i === a.length - 1 && l.length <= 76))).toBe(true);
    }
  });
});

describe('quote e-mail', () => {
  const items = [{ name: 'Air Mattress <4 inch>', amount: '2500.00' }, { name: 'General Nursing (ANM/GNM)', amount: '15400.00' }];
  const text = 'Dear Asha\n\nThank you for choosing Care@Home.\nServices:\nAir Mattress <4 inch> ₹2500.00, General Nursing (ANM/GNM) ₹15400.00\n\nAmount: ₹17900.00 Discount: ₹0.00';
  const url = quoteResponseUrl('https://example.test', 'a'.repeat(64));

  test('services as a table, one Accept button, no Reject', () => {
    const m = quoteEmail(text, url, 24, items);
    expect(m.html).toContain('<table');
    expect(m.html).toContain('Air Mattress &lt;4 inch&gt;</td>');
    expect(m.html).toContain('₹15400.00</td>');
    expect(m.html.indexOf('</table>')).toBeLessThan(m.html.indexOf('Amount: ₹17900.00'));
    expect(m.html).toContain('Accept quotation</a>');
    expect(m.text).toContain('- General Nursing (ANM/GNM): ₹15400.00');
    expect(m.text).toContain(url);
    expect(m.html + m.text).not.toMatch(/reject|secondmedic/i);
    // the lines in another order than the text: still a table
    expect(quoteEmail(text, url, 24, [...items].reverse()).html).toContain('<table');
  });

  test('a template without the services still goes out whole', () => {
    expect(quoteEmail('Hello\nTotal 5', url, 24, items).html).toContain('Hello<br>Total 5');
    expect(quoteEmail(text, url, 24, []).text).toContain('General Nursing');
  });

  test('each service shows the partner the Dispatcher allocated (name and phone)', () => {
    const withPartner = items.map((i, n) => ({ ...i, partner: n ? 'Care@Home team' : 'Nishant Care', phone: n ? null : '9820000001' }));
    const m = quoteEmail(text, url, 24, withPartner);
    expect(m.html).toContain('>Partner</th>');
    expect(m.html).toContain('Nishant Care (9820000001)');
    expect(m.text).toContain('Partner: Nishant Care (9820000001)');
    expect(quoteEmail(text, url, 24, items).html).not.toContain('>Partner</th>');
  });

  test('WhatsApp: accept only', () => {
    expect(whatsappWithLink('Hi', 'Hi', url, 24).text).not.toMatch(/reject/i);
  });
});
