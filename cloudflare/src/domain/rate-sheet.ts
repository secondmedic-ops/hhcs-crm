// Column recognition shared by the import screen and its regression checks.
// Type is separate from Unit: Respiratory / Bed / Diagnostics are not billing units.
export const RATE_FIELDS: [string, string, string[]][] = [
  ['service_code', 'Service Code', ['servicecode', 'code']],
  ['service_name', 'Service/ Equipment', ['servicename', 'service', 'name', 'serviceequipmentdiagnostics', 'serviceequipment', 'item']],
  ['category', 'Category', ['category', 'clinicalcategory']],
  ['service_type', 'Type', ['type', 'servicetype', 'equipmenttype']],
  ['b2b', 'Quotation Start (B2B)', ['quotationstartb2b', 'b2brate', 'b2b', 'buyingrate', 'partnerbuyingrateb2b', 'partnerbuyingrate', 'buyingrateb2b']],
  ['provider_code', 'Provider Code', ['providercode', 'provider', 'suppliercode', 'supplier']],
  ['unit', 'Unit', ['unit', 'uom', 'unitperdaypervisitpermonth', 'unitperdayvisitmonth', 'billingbasis', 'basis', 'per', 'unitfrequency', 'unitofmeasure', 'duration', 'shiftduration']],
  // A vendor's own listed tariff is never the Hinduja patient price.
  ['b2c', 'B2C Rate', ['b2crate', 'b2c', 'sellingrate', 'proposedhindujapatientprice', 'hindujapatientprice', 'patientprice', 'sellingpriceb2c', 'sellingprice']],
  ['effective_from', 'Effective From', ['effectivefrom', 'effectivedate']],
];

export function mapRateHeaders(headers: string[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const [key, , aliases] of RATE_FIELDS) {
    const index = headers.findIndex((header, i) => aliases.includes(String(header || '').toLowerCase().replace(/[^a-z0-9]/g, ''))
      && !Object.values(map).includes(String(i)));
    map[key] = index < 0 ? '' : String(index);
  }
  return map;
}

/** Suggestions for the existing operational categories, always reviewed before import. */
export function sheetCategory(category: unknown, name: unknown): string {
  const group = String(category || '').trim().toLowerCase();
  const text = String(name || '').toLowerCase();
  if (group === 'doctor visit') return 'visit';
  if (group === 'equipment hire') return /\bbed\b|\bbeds\b|back rest|bedside locker|iv stand/.test(text) ? 'beds' : 'equipment';
  if (group === 'diagnostics') {
    if (/x[- ]?ray/.test(text)) return 'xray';
    if (/\becg\b/.test(text)) return 'ecg';
    if (/blood|\blab\b|sample/.test(text)) return 'lab';
    return 'homecare';
  }
  if (group === 'manpower') {
    if (/physio/.test(text)) return 'physio';
    if (/attendant|caretaker/.test(text)) return 'caretaker_attendant';
    if (/nurs|injection|\biv\b|picc/.test(text)) return 'nursing';
    return 'homecare';
  }
  return '';
}
