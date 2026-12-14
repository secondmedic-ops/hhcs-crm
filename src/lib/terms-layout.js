// Where the patient details go in a Terms & Conditions PDF: run once, in the browser, when a new version is uploaded
// (Settings > Terms & Conditions). It reads the text of each page, finds the form labels ("Patient full name",
// "Service delivery address" ...) and the "Details" column next to them, and returns the positions. The Worker then
// writes the details of each case at those positions (cloudflare/src/domain/terms-fill.ts), without parsing the PDF again.
// Returns null when the file has none of the labels or a structure the filler cannot extend: it then goes out as uploaded.

// label text (letters only, lower case) -> detail key of SQL quote_terms_fields()
const LABELS = [
  [/^patient(full)?name$/, 'patient_name'],
  [/^(hospital)?uhid/, 'uhid'],
  [/^dateofbirth.*gender$/, 'age_gender'],
  [/^primarydiagnosis/, 'diagnosis'],
  [/^(servicedelivery|service|patient)address$/, 'address'],
  [/^patientcontact(number)?$/, 'mobile'],
  [/^authori[sz]edrepresentative(nextofkin)?name/, 'representative'],
  [/^familydecisionmaker/, 'representative'],
  [/^representativecontact/, 'representative_contact'],
  [/^alternateemergencycontact/, 'alternate_contact'],
  [/^treatingconsultant/, 'doctor'],
  [/^hcscontactnumber$/, 'hcs_phone'],
  [/^hcsemail/, 'hcs_email'],
  [/^(service)?partnercontact/, 'partner_contact'],
  [/^datetimeofonboarding/, 'onboarding'],
];
const HEADER = /^(particulars|emergencypreference|contactdetails)details(signature)?$/;
const letters = (s) => s.toLowerCase().replace(/[^a-z]/g, '');
const round = (n) => Math.round(n * 10) / 10;

async function inflate(bytes) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
}
const latin1 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return s; };

/** The font's glyph code -> text map (ToUnicode); codes are 2 bytes in these fonts. */
function readCMap(text) {
  const map = new Map();
  const uni = (hex) => (hex.match(/.{1,4}/g) || []).map((h) => String.fromCharCode(parseInt(h, 16))).join('');
  for (const [, block] of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const [, a, b] of block.matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>/gi)) map.set(parseInt(a, 16), uni(b));
  }
  for (const [, block] of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const [, a, b, c, list] of block.matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>\s*(?:<([0-9a-f]+)>|\[([^\]]*)\])/gi)) {
      const from = parseInt(a, 16), to = Math.min(parseInt(b, 16), from + 0xffff);
      const each = list ? [...list.matchAll(/<([0-9a-f]+)>/gi)].map((m) => uni(m[1])) : null;
      for (let i = from; i <= to; i++) map.set(i, each ? each[i - from] || '' : String.fromCharCode(parseInt(c.slice(-4), 16) + i - from));
    }
  }
  return map;
}

/** Text runs of one page in PDF coordinates (origin bottom left): [{ x, y, text }]. */
function readRuns(content, fonts) {
  const mul = (a, b) => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
  const ID = [1, 0, 0, 1, 0, 0];
  const runs = [];
  let ctm = ID, tlm = ID, font = null, leading = 0, moved = true, ops = [], saved = [];
  const decode = (tok) => {
    if (tok[0] !== '<') return tok.slice(1, -1).replace(/\\([()\\])/g, '$1');
    const hex = tok.slice(1, -1).replace(/\s/g, '');
    if (!font) return '';
    return (hex.match(/.{1,4}/g) || []).map((h) => font.get(parseInt(h, 16)) ?? '').join('');
  };
  const show = (text) => {
    if (!moved && runs.length) { runs[runs.length - 1].text += text; return; }
    const m = mul(tlm, ctm);
    runs.push({ x: m[4], y: m[5], text });
    moved = false;
  };
  const move = (x, y) => { tlm = mul([1, 0, 0, 1, x, y], tlm); moved = true; };
  for (const tok of content.match(/\((?:\\[\s\S]|[^\\()])*\)|<<|>>|<[0-9A-Fa-f\s]*>|[[\]]|\/[^\s/[\]()<>]+|[-+]?(?:\d+\.?\d*|\.\d+)|[A-Za-z'"*]+/g) || []) {
    if (/^[A-Za-z'"]/.test(tok)) {
      const n = ops.map(Number);
      if (tok === 'q') saved.push(ctm);
      else if (tok === 'Q') ctm = saved.pop() || ctm;
      else if (tok === 'cm') ctm = mul(n.slice(-6), ctm);
      else if (tok === 'BT') { tlm = ID; moved = true; }
      else if (tok === 'Tf') font = fonts[ops[ops.length - 2]] || null;
      else if (tok === 'Tm') { tlm = n.slice(-6); moved = true; }
      else if (tok === 'TL') leading = n[0];
      else if (tok === 'Td') move(n[0], n[1]);
      else if (tok === 'TD') { leading = -n[1]; move(n[0], n[1]); }
      else if (tok === 'T*') move(0, -leading);
      else if (['Tj', 'TJ', "'", '"'].includes(tok)) {
        if (tok === "'" || tok === '"') move(0, -leading);
        show(ops.filter((o) => o[0] === '(' || (o[0] === '<' && o !== '<<')).map(decode).join(''));
      }
      ops = [];
    } else ops.push(tok);
  }
  return runs;
}

/** Label positions -> [{ key, page, x, y, w }] for one page; `col` (the Details column) carries over to the next page. */
function findFields(runs, page, width, col) {
  const lines = [];
  for (const r of runs.filter((x) => x.text.trim())) {
    const line = lines.find((l) => Math.abs(l.y - r.y) <= 2);
    if (line) line.runs.push(r); else lines.push({ y: r.y, runs: [r] });
  }
  const fields = [];
  for (const line of lines.sort((a, b) => b.y - a.y)) {
    line.runs.sort((a, b) => a.x - b.x);
    if (HEADER.test(letters(line.runs.map((r) => r.text).join('')))) {
      const cell = line.runs.find((r) => r.x > 150 && letters(r.text).startsWith('details'));
      if (cell) col = cell.x;
      continue;
    }
    if (!col || line.runs.some((r) => r.x > col - 8)) continue;
    const label = letters(line.runs.map((r) => r.text).join(''));
    const hit = label.length <= 60 && LABELS.find(([re]) => re.test(label));
    if (hit) fields.push({ key: hit[1], page, x: round(col), y: round(line.y), w: round(width - 60 - col) });
  }
  return { fields, col };
}

export async function termsLayout(bytes) {
  try {
    const s = latin1(bytes);
    const trailerAt = s.lastIndexOf('trailer');
    const trailer = trailerAt < 0 ? null : /^trailer\s*<<([\s\S]*?)>>\s*startxref\s+(\d+)/.exec(s.slice(trailerAt));
    if (!trailer || /\/Encrypt\b/.test(trailer[1])) return null;
    const root = /\/Root\s+(\d+ \d+ R)/.exec(trailer[1])?.[1], size = Number(/\/Size\s+(\d+)/.exec(trailer[1])?.[1]);
    if (!root || !size) return null;
    const at = new Map();
    for (const m of s.matchAll(/(?:^|[\r\n])(\d+) 0 obj\b/g)) at.set(Number(m[1]), m.index + m[0].length);
    const dict = (n) => { const a = at.get(n); if (a == null) return ''; const e = s.indexOf('endobj', a); const t = s.slice(a, e); const st = t.search(/>>\s*stream\r?\n/); return (st < 0 ? t : t.slice(0, st + 2)).trim(); };
    const stream = async (n) => {
      const d = dict(n), m = /stream\r?\n/g; m.lastIndex = at.get(n) + d.length;
      const start = m.exec(s); if (!start) return '';
      const len = /\/Length\s+(\d+)( \d+ R)?/.exec(d);
      const length = len[2] ? Number(dict(Number(len[1]))) : Number(len[1]);
      const raw = bytes.subarray(start.index + start[0].length, start.index + start[0].length + length);
      return latin1(/FlateDecode/.test(d) ? await inflate(raw) : raw);
    };
    const refs = (t) => [...(t || '').matchAll(/(\d+) \d+ R/g)].map((m) => Number(m[1]));
    const pages = [];
    const walk = (n, box) => {
      const d = dict(n), own = /\/MediaBox\s*\[([^\]]*)\]/.exec(d)?.[1] || box;
      const kids = /\/Kids\s*\[([^\]]*)\]/.exec(d);
      if (kids) refs(kids[1]).forEach((k) => walk(k, own)); else if (d) pages.push({ obj: n, dict: d, width: Number((own || '0 0 595 842').trim().split(/\s+/)[2]) });
    };
    refs(/\/Pages\s+\d+ \d+ R/.exec(dict(refs(root)[0]))?.[0]).forEach((n) => walk(n, null));
    const fields = [], maps = new Map(), used = {};
    let col = null;
    for (const p of pages) {
      const fontDict = /\/Font\s*<<([^>]*)>>/.exec(p.dict)?.[1];
      const contents = /\/Contents\s*(\[[^\]]*\]|\d+ \d+ R)/.exec(p.dict)?.[1];
      if (fontDict == null || !contents) continue; // the filler adds its font to the page's own list
      const fonts = {};
      for (const [, name, n] of fontDict.matchAll(/(\/[^\s/]+)\s+(\d+) \d+ R/g)) {
        if (!maps.has(n)) { const tu = /\/ToUnicode\s+(\d+) \d+ R/.exec(dict(Number(n))); maps.set(n, tu ? readCMap(await stream(Number(tu[1]))) : null); }
        fonts[name] = maps.get(n);
      }
      let text = '';
      for (const c of refs(contents)) text += await stream(c) + '\n';
      const found = findFields(readRuns(text, fonts), p.obj, p.width, col);
      col = found.col;
      if (found.fields.length) { fields.push(...found.fields); used[p.obj] = p.dict; }
    }
    if (!fields.length) return null;
    return { size: bytes.length, next: size, prev: Number(trailer[2]), root, id: /\/ID\s*(\[[^\]]*\])/.exec(trailer[1])?.[1] || null, pages: used, fields };
  } catch {
    return null; // an unusual PDF is still a valid upload: it goes out without prefilled details
  }
}
