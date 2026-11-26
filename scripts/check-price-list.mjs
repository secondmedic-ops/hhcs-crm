// Verify an attached price list through the real local API, never a live database.
// Usage: node scripts/check-price-list.mjs path/to/prices.xlsx
// Requires Node 24+ for the shared TypeScript parser imports.
import { readFileSync } from 'node:fs';
import * as XLSX from 'xlsx';
import { deriveUnit, deriveCode, parseUnitText } from '../cloudflare/src/domain/rate-parser.ts';
import { sheetCategory } from '../cloudflare/src/domain/rate-sheet.ts';

const file = process.argv[2];
if (!file) throw new Error('Supply an Excel price list path');
const base = 'http://127.0.0.1:8787/api/v1';
const health = await (await fetch(base + '/health')).json();
if (health.auth !== 'off' || health.database !== 'UP') throw new Error('Requires the disposable local test API');
const users = await (await fetch(base + '/local/users')).json();
const user = users.find((entry) => entry.role === 'supervisor');
if (!user) throw new Error('Local test supervisor is missing');
async function post(path, data) {
  const response = await fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Local-User': user.id }, body: JSON.stringify(data),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(path + ': local API returned HTTP ' + response.status);
  return body.data;
}
const catalogue = await post('/data/services', { op: 'select', cols: 'id,code,name,category,unit,active', filters: [] });
const workbook = XLSX.read(readFileSync(file), { type: 'buffer' });
const source = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]]);
const codes = new Set();
const rows = source.map((entry, index) => {
  const row = { row: index + 2, service_name: entry['Service/ Equipment'], category: entry.Category,
    service_type: entry.Type, b2b: entry['Quotation Start (B2B)'] };
  const unit = deriveUnit(row, {}, catalogue);
  if (!unit.unitLabel) throw new Error('Row ' + row.row + ': billing unit needs review');
  const code = deriveCode(row.service_name, parseUnitText(unit.unitLabel)?.unitKey || null, catalogue, codes, unit.unitLabel);
  codes.add(code.code);
  return { ...row, unit: unit.unitLabel, ...(code.isExisting ? { service_code: code.code } : {
    new_service: { code: code.code, name: row.service_name, unit: unit.unitLabel, category: sheetCategory(row.category, row.service_name) },
  }) };
});
const options = { buy_tax_basis: 'excl_gst', provider_by_routing: true,
  effective_from: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date()) };
const preview = await post('/rpc/rate_import_check', { p_rows: rows, p_options: options });
if (!preview.ok) {
  console.error(JSON.stringify({ file_errors: preview.file_errors, rows: preview.rows.filter((row) => row.errors.length)
    .map((row) => ({ row: row.row, errors: row.errors })) }));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ rows: preview.rows.length, ready: true, summary: preview.summary }));
}
