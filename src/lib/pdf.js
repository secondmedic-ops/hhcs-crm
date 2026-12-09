// Pure JavaScript client-side PDF 1.4 generator for CareDesk quotations
// Standards-compliant, dependency-free, supports multi-page layouts, word-wrapping and exact rate-card snapshots.

// Character widths for Helvetica (per 1000 units)
import { dayLong, isProduct, quoteSplit } from './fmt.js';
import { isManpowerService } from './service-groups.js';

const HELVETICA_WIDTHS = {
  ' ': 278, '!': 278, '"': 355, '#': 556, '$': 556, '%': 889, '&': 667, '\'': 191,
  '(': 333, ')': 333, '*': 389, '+': 584, ',': 278, '-': 333, '.': 278, '/': 278,
  '0': 556, '1': 556, '2': 556, '3': 556, '4': 556, '5': 556, '6': 556, '7': 556,
  '8': 556, '9': 556, ':': 278, ';': 278, '<': 584, '=': 584, '>': 584, '?': 556,
  '@': 1015, 'A': 667, 'B': 667, 'C': 722, 'D': 722, 'E': 667, 'F': 611, 'G': 778,
  'H': 722, 'I': 278, 'J': 500, 'K': 667, 'L': 556, 'M': 833, 'N': 722, 'O': 778,
  'P': 667, 'Q': 778, 'R': 722, 'S': 667, 'T': 611, 'U': 722, 'V': 667, 'W': 944,
  'X': 667, 'Y': 667, 'Z': 611, '[': 278, '\\': 278, ']': 278, '^': 469, '_': 556,
  '`': 333, 'a': 556, 'b': 556, 'c': 500, 'd': 556, 'e': 556, 'f': 278, 'g': 556,
  'h': 556, 'i': 222, 'j': 222, 'k': 500, 'l': 222, 'm': 833, 'n': 556, 'o': 556,
  'p': 556, 'q': 556, 'r': 333, 's': 500, 't': 278, 'u': 556, 'v': 500, 'w': 722,
  'x': 500, 'y': 500, 'z': 500, '{': 334, '|': 260, '}': 334, '~': 584,
};

function textWidth(str, fontSize, isBold = false) {
  let w = 0;
  const factor = isBold ? 1.08 : 1.0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    w += ((HELVETICA_WIDTHS[ch] || 550) * factor * fontSize) / 1000;
  }
  return w;
}

function sanitizeText(str) {
  if (str == null) return '';
  return String(str)
    .replace(/\r\n/g, '\n')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2022/g, '*')
    .replace(/\u20B9/g, 'Rs. ')
    .replace(/[^\x20-\x7E\n]/g, ' ');
}

function escapePdf(str) {
  return sanitizeText(str)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrapLines(text, maxWidth, fontSize, isBold = false) {
  const clean = sanitizeText(text);
  const words = clean.split(/\s+/);
  const lines = [];
  let currentLine = '';

  for (const word of words) {
    if (!word) continue;
    const testLine = currentLine ? `${currentLine} ${word}` : word;
    if (textWidth(testLine, fontSize, isBold) <= maxWidth) {
      currentLine = testLine;
    } else {
      if (currentLine) lines.push(currentLine);
      currentLine = word;
    }
  }
  if (currentLine) lines.push(currentLine);
  return lines.length ? lines : ['–'];
}

export function formatInr(num) {
  if (num == null || isNaN(num)) return 'Rs. 0.00';
  const n = Number(num);
  const formatted = n.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `Rs. ${formatted}`;
}

export function generateQuotationPdfBytes({ k, patient, items = [], workspace = null }) {
  const activeItems = (items || []).filter((it) => !it.excluded);
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const marginX = 40;
  const contentWidth = pageWidth - marginX * 2; // 515.28

  const brandName = workspace?.brand_name || 'HINDUJA HOME CARE SERVICES';
  const brandSub = 'In association with SecondMedic · P. D. Hinduja National Hospital & Medical Research Centre';
  const brandMeta = 'Veer Savarkar Marg, Mahim, Mumbai - 400016 · Helpline: +91 80493 68621 · care@hindujahomecare.com';

  const caseNo = k?.case_no || '–';
  const quoteDate = k?.created_at ? new Date(k.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : new Date().toLocaleDateString('en-IN');
  const patientName = k?.patient_name || patient?.full_name || '–';
  const patientAgeGender = [k?.patient_age || patient?.age, k?.patient_gender || patient?.gender].filter(Boolean).join(' / ') || '–';
  const patientMobile = k?.patient_mobile || patient?.mobile || k?.caller_mobile_display || '–';
  const addressParts = [
    k?.address || patient?.address,
    k?.landmark || patient?.landmark,
    k?.patient_locality || patient?.locality,
    k?.pincode || patient?.pincode ? `PIN ${k?.pincode || patient?.pincode}` : null,
  ].filter(Boolean);
  const patientAddress = addressParts.join(', ') || '–';

  // Subtotal & discount from case snapshot
  const subtotal = Number(k?.subtotal ?? activeItems.reduce((acc, it) => acc + Number(it.line_total || it.unit_price * (it.qty || 1)), 0));
  const discountAmount = Number(k?.discount_amount ?? 0);
  const discountPct = Number(k?.discount_pct ?? 0);
  const total = Number(k?.total ?? (subtotal - discountAmount));

  // No GST on Manpower (SQL case_gst(): GST base = subtotal - discount - manpower line total, floored at 0)
  const isManpower = (it) => isManpowerService(it.category, it.service_name);
  const manpowerTotal = activeItems.filter(isManpower).reduce((acc, it) => acc + Number(it.line_total || 0), 0);
  const allManpower = activeItems.length > 0 && activeItems.every(isManpower);
  const showGst = !allManpower; // every line Manpower: no GST column, no Taxable Amount / GST rows

  // Two tables, each 515 pt wide: services (people x days) and equipment / beds / consumables (units, 15% under 30 days)
  const layout = (defs) => { let x = marginX; return defs.map(([label, w, align]) => { const c = { label, x, w, align }; x += w; return c; }); };
  // Without the GST column its width goes to the description column, so each table stays 515 pt wide
  const gstLayout = (defs) => {
    if (showGst) return layout(defs);
    const gstW = defs.find(([label]) => label.startsWith('GST'))[1];
    return layout(defs.filter(([label]) => !label.startsWith('GST')).map((d, i) => (i === 1 ? [d[0], d[1] + gstW, d[2]] : d)));
  };
  const svcCols = gstLayout([['#', 20, 'center'], ['Service Description', 175, 'left'], ['No. of Person', 55, 'center'], ['Duration', 60, 'center'],
    ['Rate (Rs.)', 70, 'right'], ['GST 18% (Rs.)', 60, 'right'], ['Total Amount (Rs.)', 75, 'right']]);
  const eqpCols = gstLayout([['#', 20, 'center'], ['Equipment Description', 145, 'left'], ['Unit Qty', 45, 'center'], ['Duration', 50, 'center'],
    ['Rate (Rs.)', 65, 'right'], ['Rate Below 30 Days (Rs.)', 65, 'right'], ['GST 18% (Rs.)', 55, 'right'], ['Total Amount (Rs.)', 70, 'right']]);
  const amt = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  // Display only: 18% of the SQL line total, none on Manpower (the case GST is cases.tax_amount, after any discount)
  const lineGst = (it) => (isManpower(it) ? 0 : Math.round(Number(it.line_total || 0) * 18) / 100);
  const EM_DASH = '—';
  // GST cell: an em dash on Manpower lines; left out entirely when the GST column is hidden
  const gstCell = (it) => showGst && { text: isManpower(it) ? EM_DASH : amt(lineGst(it)) };

  const pages = [];
  let curStream = [];
  let curY = pageHeight - 40;

  function newPage() {
    curStream = [];
    pages.push(curStream);
    curY = pageHeight - 40;
    renderPageHeader();
  }

  function renderPageHeader() {
    // Brand header
    curStream.push(`
0.12 0.16 0.24 rg
BT /F2 15 Tf ${marginX} ${curY} Td (${escapePdf(brandName)}) Tj ET
0.35 0.40 0.50 rg
BT /F1 8.5 Tf ${marginX} ${curY - 14} Td (${escapePdf(brandSub)}) Tj ET
0.50 0.55 0.65 rg
BT /F1 7.5 Tf ${marginX} ${curY - 26} Td (${escapePdf(brandMeta)}) Tj ET
0.82 0.85 0.90 RG 0.75 w
${marginX} ${curY - 34} m ${marginX + contentWidth} ${curY - 34} l S
`);
    curY -= 48;
  }

  function renderQuotationMeta() {
    curStream.push(`
0.12 0.16 0.24 rg
BT /F2 13 Tf ${marginX} ${curY} Td (SERVICE QUOTATION) Tj ET
0.40 0.45 0.53 rg
BT /F1 9 Tf ${marginX + 170} ${curY} Td (Approved Rate Card Estimate) Tj ET
`);
    curY -= 16;

    // 2-column info cards
    const boxY = curY;
    const boxH = 68;
    const colW = (contentWidth - 12) / 2;

    // Left card: Quotation meta
    curStream.push(`
0.96 0.97 0.98 rg 0.88 0.90 0.93 RG 0.5 w
${marginX} ${boxY - boxH} ${colW} ${boxH} re B
0.20 0.25 0.35 rg
BT /F2 8.5 Tf ${marginX + 8} ${boxY - 14} Td (QUOTATION DETAILS) Tj ET
BT /F2 8 Tf ${marginX + 8} ${boxY - 28} Td (Quotation Ref:) Tj ET
0.10 0.12 0.18 rg
BT /F1 8 Tf ${marginX + 80} ${boxY - 28} Td (${escapePdf(caseNo)}) Tj ET
0.20 0.25 0.35 rg
BT /F2 8 Tf ${marginX + 8} ${boxY - 42} Td (Date of Issue:) Tj ET
0.10 0.12 0.18 rg
BT /F1 8 Tf ${marginX + 80} ${boxY - 42} Td (${escapePdf(quoteDate)}) Tj ET
`);

    // Right card: Patient details
    const rightX = marginX + colW + 12;
    const addrLines = wrapLines(patientAddress, colW - 75, 7.5);
    curStream.push(`
0.96 0.97 0.98 rg 0.88 0.90 0.93 RG 0.5 w
${rightX} ${boxY - boxH} ${colW} ${boxH} re B
0.20 0.25 0.35 rg
BT /F2 8.5 Tf ${rightX + 8} ${boxY - 14} Td (PATIENT DETAILS) Tj ET
BT /F2 8 Tf ${rightX + 8} ${boxY - 28} Td (Patient Name:) Tj ET
0.10 0.12 0.18 rg
BT /F1 8 Tf ${rightX + 75} ${boxY - 28} Td (${escapePdf(patientName)}  (${escapePdf(patientAgeGender)})) Tj ET
0.20 0.25 0.35 rg
BT /F2 8 Tf ${rightX + 8} ${boxY - 42} Td (Contact Mobile:) Tj ET
0.10 0.12 0.18 rg
BT /F1 8 Tf ${rightX + 75} ${boxY - 42} Td (${escapePdf(patientMobile)}) Tj ET
0.20 0.25 0.35 rg
BT /F2 8 Tf ${rightX + 8} ${boxY - 56} Td (Service Area:) Tj ET
0.10 0.12 0.18 rg
BT /F1 7.5 Tf ${rightX + 75} ${boxY - 56} Td (${escapePdf(addrLines[0] || '–')}) Tj ET
`);

    curY -= (boxH + 16);
  }

  function renderTableHead(cols) {
    const heads = cols.map((c) => wrapLines(c.label, c.w - 8, 7.5, true).slice(0, 2));
    const h = heads.some((l) => l.length > 1) ? 26 : 18;
    curStream.push(`
0.20 0.25 0.35 rg 0.20 0.25 0.35 RG 0.5 w
${marginX} ${curY - h} ${contentWidth} ${h} re B
1 1 1 rg
`);
    cols.forEach((c, i) => heads[i].forEach((line, j) => drawText(c, line, curY - 12 - j * 9, 7.5, true)));
    curY -= h;
  }

  // One line of text inside a column, honouring its alignment
  function drawText(c, str, y, size, bold) {
    // A lone em dash is drawn as WinAnsi octal 227 (sanitizeText would turn it into a hyphen); Helvetica em dash = 1000 units
    const dash = str === EM_DASH;
    const tw = dash ? size * (bold ? 1.08 : 1) : textWidth(sanitizeText(str), size, bold);
    const x = c.align === 'center' ? c.x + (c.w - tw) / 2 : c.align === 'right' ? c.x + c.w - 5 - tw : c.x + 5;
    curStream.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${x.toFixed(1)} ${y.toFixed(1)} Td (${dash ? '\\227' : escapePdf(str)}) Tj ET`);
  }

  // A table: title, head, rows. Each row is a list of cells { text, bold, sub } in column order; the description wraps.
  function renderTable(title, cols, rows) {
    if (curY < 180) newPage();
    curStream.push(`0.12 0.16 0.24 rg BT /F2 9.5 Tf ${marginX} ${(curY - 4).toFixed(1)} Td (${escapePdf(title)}) Tj ET`);
    curY -= 12;
    renderTableHead(cols);
    rows.forEach((cells, i) => {
      const lines = cells.map((cell, ci) => ({
        main: ci === 1 ? wrapLines(cell.text, cols[ci].w - 10, 8.5, true) : [cell.text],
        sub: (cell.sub || []).flatMap((s) => wrapLines(s, cols[ci].w - 10, 7)),
      }));
      const rowHeight = Math.max(22, ...lines.map((l) => l.main.length * 10 + l.sub.length * 9 + 10));
      if (curY - rowHeight < 120) { newPage(); renderTableHead(cols); }
      if (i % 2 === 1) curStream.push(`0.98 0.98 0.99 rg ${marginX} ${(curY - rowHeight).toFixed(1)} ${contentWidth} ${rowHeight} re f`);
      curStream.push(`0.90 0.92 0.94 RG 0.5 w ${marginX} ${(curY - rowHeight).toFixed(1)} m ${(marginX + contentWidth).toFixed(1)} ${(curY - rowHeight).toFixed(1)} l S`);
      lines.forEach((l, ci) => {
        let y = curY - 14;
        curStream.push(cells[ci].bold ? '0.10 0.12 0.18 rg' : '0.20 0.25 0.35 rg');
        for (const m of l.main) { drawText(cols[ci], m, y, 8.5, !!cells[ci].bold); y -= 10; }
        curStream.push('0.40 0.45 0.55 rg');
        for (const s of l.sub) { drawText(cols[ci], s, y, 7, false); y -= 9; }
      });
      curY -= rowHeight;
    });
    curY -= 12;
  }

  const shiftLabel = (s) => (s === 'day' ? 'Day Shift (12h)' : s === 'night' ? 'Night Shift (12h)' : s);
  const dates = (it) => (it.service_start_on && it.service_end_on ? `${dayLong(it.service_start_on)} to ${dayLong(it.service_end_on)}` : null);
  const showVendor = Boolean(workspace?.settings?.quote_show_vendor);
  const vendorSub = (it) => [it.vendor_variant, showVendor && it.vendor_name ? `by ${it.vendor_name}` : null].filter(Boolean).join(' · ');
  const rateCell = (price, unit) => ({ text: amt(price), sub: unit ? [`per ${unit}`] : [] });
  const totalCell = (it) => ({ text: amt(Number(it.line_total || 0) + lineGst(it)), bold: true });
  const svcItems = activeItems.filter((it) => !isProduct(it));
  const eqpItems = activeItems.filter(isProduct);

  // Initial page
  newPage();
  renderQuotationMeta();

  if (!activeItems.length) {
    renderTableHead(svcCols);
    curStream.push(`
0.50 0.55 0.65 rg
BT /F3 9 Tf ${marginX + 20} ${curY - 20} Td (No services selected for this enquiry.) Tj ET
`);
    curY -= 30;
  }
  if (svcItems.length) {
    renderTable('SERVICES', svcCols, svcItems.map((it, i) => [
      { text: String(i + 1) },
      { text: it.service_name || it.service_code || 'Service', bold: true, sub: [[it.shift && shiftLabel(it.shift), dates(it), vendorSub(it)].filter(Boolean).join(' · ')].filter(Boolean) },
      { text: String(it.period_days ? (it.staff_count || 1) : (it.qty || 1)) },
      { text: it.period_days ? `${it.period_days} days` : '-' },
      rateCell(it.unit_price, it.unit),
      gstCell(it),
      totalCell(it),
    ].filter(Boolean)));
  }
  if (eqpItems.length) {
    renderTable('EQUIPMENT', eqpCols, eqpItems.map((it, i) => {
      // Under 30 days the SQL line is the pro-rated price + 15%, i.e. the rate-card rate x 1.15 for the days used
      const short = Number(it.surcharge) > 0;
      return [
        { text: String(i + 1) },
        { text: it.service_name || it.service_code || 'Item', bold: true, sub: [[dates(it), vendorSub(it)].filter(Boolean).join(' · ')].filter(Boolean) },
        { text: String(it.period_days ? (it.staff_count || 1) : (it.qty || 1)) },
        { text: it.period_days ? `${it.period_days} days` : '-' },
        rateCell(it.unit_price, it.unit),
        short ? rateCell(Math.round(Number(it.unit_price) * 115) / 100, it.unit) : { text: '-' },
        gstCell(it),
        totalCell(it),
      ].filter(Boolean);
    }));
  }

  // Totals Section
  if (curY < 200) {
    newPage();
  }

  curY -= 4;
  const totW = 270;
  const totX = marginX + contentWidth - totW;
  const hasDisc = discountAmount > 0 || discountPct > 0;
  // GST base leaves out the Manpower lines; the GST itself is the case's (cases.tax_amount), the sum is only a fallback
  const taxable = Math.max(0, Number(subtotal) - Number(discountAmount) - manpowerTotal);
  const taxAmount = k?.tax_amount ?? Math.round(taxable * 0.18 * 100) / 100;
  const split = quoteSplit(activeItems);
  const totRows = [
    svcItems.length && ['Service Subtotal:', formatInr(split.svc)],
    eqpItems.length && ['Equipment Subtotal:', formatInr(split.eqp)],
    eqpItems.length && ['Equipment cost below 30 Days (15%):', formatInr(split.extra)],
    !activeItems.length && ['Subtotal:', formatInr(subtotal)],
    hasDisc && [discountPct > 0 ? `Discount (${discountPct}%):` : 'Discount:', `- ${formatInr(discountAmount)}`, '0.15 0.65 0.30'],
    showGst && (hasDisc || manpowerTotal > 0) && ['Taxable Amount:', formatInr(taxable)],
    showGst && ['GST (18%):', formatInr(taxAmount)],
  ].filter(Boolean);
  const boxH = totRows.length * 14 + 38;
  const totFormatted = formatInr(total);

  curStream.push(`
0.96 0.97 0.98 rg 0.85 0.88 0.92 RG 0.5 w
${totX} ${curY - boxH} ${totW} ${boxH} re B
`);
  let offset = 1;
  for (const [label, value, color] of totRows) {
    offset += 14;
    curStream.push(`
${color || '0.25 0.30 0.40'} rg
BT /F2 8.5 Tf ${totX + 12} ${curY - offset} Td (${escapePdf(label)}) Tj ET
BT /F1 8.5 Tf ${(totX + totW - 12 - textWidth(sanitizeText(value), 8.5)).toFixed(1)} ${curY - offset} Td (${escapePdf(value)}) Tj ET
`);
  }

  offset += 10;
  curStream.push(`
0.80 0.83 0.88 RG 0.75 w
${totX + 10} ${curY - offset} m ${totX + totW - 10} ${curY - offset} l S
`);

  offset += 12;
  curStream.push(`
0.12 0.16 0.24 rg
BT /F2 10 Tf ${totX + 12} ${curY - offset} Td (Total Quoted:) Tj ET
BT /F2 10.5 Tf ${(totX + totW - 12 - textWidth(totFormatted, 10.5, true)).toFixed(1)} ${curY - offset} Td (${escapePdf(totFormatted)}) Tj ET
`);

  curY -= (boxH + 14);

  // Terms and conditions (numbered and spaced from the list, so a hidden line leaves no gap)
  const terms = [
    'Quoted rates are from the approved rate card and remain locked for this case registration.',
    'Final billing will reflect verified service duration, equipment serials, shifts and consumables delivered.',
    'For questions or service confirmations, please call the Hinduja Care Helpline at +91 80493 68621.',
  ].filter(Boolean);
  curStream.push(`
0.40 0.45 0.55 rg
BT /F2 8 Tf ${marginX} ${curY} Td (Terms & Conditions / Care Information:) Tj ET
0.50 0.55 0.65 rg
${terms.map((t, i) => `BT /F1 7.5 Tf ${marginX} ${curY - 12 - i * 10} Td (${escapePdf(`${i + 1}. ${t}`)}) Tj ET`).join('\n')}
`);

  // Footers on all pages
  const totalPages = pages.length;
  for (let p = 0; p < totalPages; p++) {
    const pageNumText = `Page ${p + 1} of ${totalPages}`;
    const ptw = textWidth(pageNumText, 7.5);
    pages[p].push(`
0.82 0.85 0.90 RG 0.5 w
${marginX} 32 m ${marginX + contentWidth} 32 l S
0.55 0.60 0.70 rg
BT /F1 7 Tf ${marginX} 22 Td (Hinduja Home Care Services - Computer-generated quotation - Confidential) Tj ET
BT /F1 7 Tf ${(marginX + contentWidth - ptw).toFixed(1)} 22 Td (${pageNumText}) Tj ET
`);
  }

  // Assemble PDF document
  const catalogId = 1;
  const pagesTreeId = 2;
  const fontRegularId = 3;
  const fontBoldId = 4;
  const fontObliqueId = 5;

  const pageObjectIds = [];
  const streamObjectIds = [];
  let nextId = 6;
  for (let i = 0; i < pages.length; i++) {
    pageObjectIds.push(nextId++);
    streamObjectIds.push(nextId++);
  }

  let out = '%PDF-1.4\n';
  const objOffsets = [];

  function writeObj(id, body) {
    objOffsets[id] = out.length;
    out += `${id} 0 obj\n${body}\nendobj\n`;
  }

  writeObj(catalogId, `<< /Type /Catalog /Pages ${pagesTreeId} 0 R >>`);
  writeObj(pagesTreeId, `<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  writeObj(fontRegularId, `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>`);
  writeObj(fontBoldId, `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>`);
  writeObj(fontObliqueId, `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >>`);

  for (let i = 0; i < pages.length; i++) {
    const pageId = pageObjectIds[i];
    const streamId = streamObjectIds[i];
    const streamContent = pages[i].join('\n');
    const streamLen = new TextEncoder().encode(streamContent).length;

    writeObj(pageId, `<< /Type /Page /Parent ${pagesTreeId} 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Contents ${streamId} 0 R /Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R /F3 ${fontObliqueId} 0 R >> >> >>`);
    writeObj(streamId, `<< /Length ${streamLen} >>\nstream\n${streamContent}\nendstream`);
  }

  const startXref = out.length;
  const totalObjects = 5 + pageObjectIds.length * 2;
  out += `xref\n0 ${totalObjects + 1}\n`;
  out += '0000000000 65535 f \n';
  for (let i = 1; i <= totalObjects; i++) {
    out += String(objOffsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  out += `trailer\n<< /Size ${totalObjects + 1} /Root ${catalogId} 0 R >>\nstartxref\n${startXref}\n%%EOF\n`;

  return new TextEncoder().encode(out);
}

export function downloadQuotationPdf({ k, patient, items = [], workspace = null }) {
  const bytes = generateQuotationPdfBytes({ k, patient, items, workspace });
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `Quotation-${k?.case_no || 'enquiry'}.pdf`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

