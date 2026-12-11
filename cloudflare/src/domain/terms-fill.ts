// Writes a case's patient details into the Terms & Conditions PDF, as a PDF "incremental update": the uploaded file stays
// byte for byte as it is and the details are appended after it. The positions come from src/lib/terms-layout.js (found
// once, when the file was uploaded), so a send costs almost no CPU. Pure functions, no database.
export interface TermsLayout {
  size: number; next: number; prev: number; root: string; id: string | null;
  pages: Record<string, string>;
  fields: { key: string; page: number; x: number; y: number; w: number }[];
}
export type TermsValues = Record<string, string | null | undefined>;

// Helvetica widths of the characters 32..126, per 1000 units
const W = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const width = (s: string) => [...s].reduce((n, ch) => n + (W[ch.charCodeAt(0) - 32] ?? 600), 0) / 1000;

/** Text the built-in PDF font can show. A name in another script is left blank rather than printed in part. */
export function pdfText(v: unknown): string {
  const s = String(v ?? '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/[\s\u0000-\u001f]+/g, ' ').trim();
  if (/[^\u0000-ÿ]/u.test(s.replace(/[^\p{L}]/gu, ''))) return '';
  return s.replace(/[^\x20-\x7e\xa0-\xff]/g, '');
}

/** One line at 8 pt, smaller if it must be (down to 6 pt), else two small lines; the form rows are 12 pt high. */
export function fitText(text: string, w: number): { size: number; lines: string[] } {
  const one = Math.min(8, w / width(text));
  if (one >= 6) return { size: Math.floor(one * 10) / 10, lines: [text] };
  const size = 5.2, lines = [''];
  for (const word of text.split(' ')) {
    const last = lines[lines.length - 1], next = last ? `${last} ${word}` : word;
    if (!last || width(next) * size <= w) lines[lines.length - 1] = next;
    else lines.push(word);
  }
  if (lines.length > 2) { lines.length = 2; lines[1] += ' ...'; }
  return { size, lines };
}

const esc = (s: string) => s.replace(/[\\()]/g, '\\$&');

/** The bytes to append to the uploaded file, or null when there is nothing to write. */
export function termsAppendix(layout: TermsLayout | null | undefined, values: TermsValues | null | undefined): Uint8Array | null {
  if (!layout || !values) return null;
  const perPage = new Map<number, string[]>();
  for (const f of layout.fields) {
    const text = pdfText(values[f.key]);
    if (!text) continue;
    const { size, lines } = fitText(text, f.w);
    const ops = perPage.get(f.page) ?? perPage.set(f.page, []).get(f.page)!;
    lines.forEach((l, i) => ops.push(`BT /CDF ${size} Tf ${f.x} ${(lines.length === 1 ? f.y : f.y + 3.3 - i * 5.3).toFixed(1)} Td (${esc(l)}) Tj ET`));
  }
  if (!perPage.size) return null;
  let out = '\n', obj = layout.next;
  const at: [number, number][] = [];
  const write = (n: number, body: string) => { at.push([n, layout.size + out.length]); out += `${n} 0 obj\n${body}\nendobj\n`; return n; };
  const stream = (body: string) => write(obj++, `<</Length ${body.length}>>\nstream\n${body}\nendstream`);
  const font = write(obj++, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>');
  const save = stream('q'); // the page's own drawing is wrapped, so ours starts from clean page coordinates
  for (const [page, ops] of perPage) {
    const ours = stream(`Q q 0.06 0.16 0.45 rg\n${ops.join('\n')}\nQ`);
    write(page, layout.pages[page]
      .replace(/\/Contents\s*(?:\[([^\]]*)\]|(\d+ \d+ R))/, (_m, list, one) => `/Contents[${save} 0 R ${list ?? one} ${ours} 0 R]`)
      .replace(/\/Font\s*<</, `/Font<</CDF ${font} 0 R `));
  }
  const xref = layout.size + out.length;
  out += 'xref\n0 1\n0000000000 65535 f \n' + at.sort((a, b) => a[0] - b[0]).map(([n, pos]) => `${n} 1\n${String(pos).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<</Size ${obj}/Root ${layout.root}${layout.id ? `/ID${layout.id}` : ''}/Prev ${layout.prev}>>\nstartxref\n${xref}\n%%EOF\n`;
  return Uint8Array.from(out, (ch) => ch.charCodeAt(0));
}

/** The saved e-mail form of the file (base64 in 76-character CRLF lines) with the appendix added: only the end is encoded again. */
export function appendBase64(mimeB64: string, extra: Uint8Array): string {
  const lastBreak = mimeB64.trimEnd().lastIndexOf('\r\n'), lastLine = lastBreak < 0 ? 0 : lastBreak + 2;
  const tail = atob(mimeB64.slice(lastLine).trim());
  let bin = tail;
  for (const b of extra) bin += String.fromCharCode(b);
  return mimeB64.slice(0, lastLine) + btoa(bin).replace(/.{76}(?=.)/g, '$&\r\n');
}
