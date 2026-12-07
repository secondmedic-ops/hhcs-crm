import {
  cleanServiceName,
  deriveCode,
  normText,
  parseUnitText,
  type CanonicalUnitKey,
  type ServiceCatalogueItem,
} from './rate-parser';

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

const normHeaderKey = (s: unknown) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

export const VENDOR_B2B_FIELDS: [string, string, string[]][] = [
  ['service_code', 'Service Code', ['servicecode', 'code', 'itemcode']],
  ['service_name', 'Service/Equipment', ['servicename', 'service', 'name', 'serviceequipmentdiagnostics', 'serviceequipment', 'description', 'itemname', 'item']],
  ['category', 'Category', ['category', 'clinicalcategory']],
  ['service_type', 'Type', ['type', 'servicetype', 'equipmenttype', 'variant']],
  ['unit', 'Unit', ['unit', 'uom', 'billingunit', 'unitperdaypervisitpermonth', 'unitperdayvisitmonth', 'billingbasis', 'basis', 'per', 'unitfrequency', 'unitofmeasure', 'duration', 'shiftduration']],
  ['b2b', 'Vendor price (B2B)', ['vendorprice', 'vendorpriceb2b', 'quotationstartb2b', 'b2brate', 'b2b', 'buyingrate', 'buyingrateb2b', 'partnerbuyingrateb2b', 'partnerbuyingrate', 'costprice', 'rate', 'price']],
  ['b2b_tax', 'GST basis', ['gstbasis', 'b2bgstbasis', 'b2btax', 'gstbasisb2b', 'taxbasis']],
  ['effective_from', 'Effective From', ['effectivefrom', 'fromdate', 'effectivedate']],
];

/** Maps Excel headers for a single vendor's B2B rate upload (including "Vendor price" -> b2b). */
export function mapVendorB2BHeaders(headers: string[], provider?: { code?: string; name?: string } | null): Record<string, string> {
  const map: Record<string, string> = {};
  for (const [key, , aliases] of VENDOR_B2B_FIELDS) {
    const index = headers.findIndex((header, i) => aliases.includes(normHeaderKey(header)) && !Object.values(map).includes(String(i)));
    map[key] = index < 0 ? '' : String(index);
  }
  if (!map.b2b && provider) {
    const names = [provider.code, provider.name, `${provider.code || ''} ${provider.name || ''}`].map(normHeaderKey).filter(Boolean);
    const matches = headers
      .map((h, i) => ({ h, i: String(i) }))
      .filter(({ h, i }) => {
        if (Object.values(map).includes(i)) return false;
        const key = normHeaderKey(h);
        const stripped = key.replace(/(?:(?:buying|selling|vendor)?(?:rate|price)|cost|b2b|b2c)+$/, '');
        return names.includes(key) || names.includes(stripped);
      });
    if (matches.length === 1) map.b2b = matches[0].i;
  }
  return map;
}

export function normalizeTaxBasis(value: unknown): '' | 'incl_gst' | 'excl_gst' | 'no_gst' | string {
  const raw = normText(value);
  if (!raw) return '';
  if (raw === 'incl_gst' || raw === 'includes gst' || raw === 'inclusive' || raw === 'incl gst') return 'incl_gst';
  if (raw === 'excl_gst' || raw === 'gst extra' || raw === 'exclusive' || raw === 'excl gst') return 'excl_gst';
  if (raw === 'no_gst' || raw === 'no gst' || raw === 'no gst charged' || raw === 'none') return 'no_gst';
  return String(value).trim();
}

export type VendorServiceMatchKind = 'code' | 'name' | 'name_unit' | 'manual' | 'ambiguous' | 'none';

export interface VendorServiceCandidate extends ServiceCatalogueItem {
  id: string;
}

const cleanMatchName = (v: unknown) =>
  normText(cleanServiceName(String(v || ''))).replace(/\s*\/\s*/g, '/').replace(/\s*-\s*/g, '-');
const rawMatchName = (v: unknown) =>
  normText(v).replace(/\s*\/\s*/g, '/').replace(/\s*-\s*/g, '-');
const normMatchUnit = (v: unknown) => normText(v).replace(/^per\s+/, '');

/** Matches a parsed vendor rate row against existing active catalogue services only (never creates services). */
export function resolveVendorB2BService(
  row: { service_code?: unknown; service_name?: unknown; unit?: unknown; unitKey?: CanonicalUnitKey | null },
  services: VendorServiceCandidate[]
): { service: VendorServiceCandidate | null; matchedBy: VendorServiceMatchKind; candidates?: VendorServiceCandidate[] } {
  const code = String(row.service_code || '').trim();
  if (code) {
    const match = services.find((s) => s.code.toUpperCase() === code.toUpperCase()) || null;
    if (match) return { service: match, matchedBy: 'code' };
  }
  const name = String(row.service_name || '').trim();
  if (!name) return { service: null, matchedBy: 'none' };

  const unitLabel = String(row.unit || '').trim();
  const unitKey = row.unitKey ?? parseUnitText(unitLabel)?.unitKey ?? null;
  const derived = deriveCode(name, unitKey, services, new Set(), unitLabel);
  if (derived.isExisting && derived.serviceId) {
    const match = services.find((s) => s.id === derived.serviceId) || null;
    if (match) return { service: match, matchedBy: unitLabel || unitKey ? 'name_unit' : 'name' };
  }

  const targetRaw = rawMatchName(name);
  const targetClean = cleanMatchName(name);
  const exact = services.filter((s) => rawMatchName(s.name) === targetRaw || cleanMatchName(s.name) === targetClean);
  if (!exact.length) {
    // Fallback: fuzzy/substring match for names like "IV Drip with Cannula", "Physiotherapy – Ortho"
    const upper = name.toUpperCase();
    const subMatch = services.find((s) => s.name.toUpperCase().includes(upper) || upper.includes(s.name.toUpperCase()));
    if (subMatch) return { service: subMatch, matchedBy: 'name' };
    return { service: null, matchedBy: 'none' };
  }

  if (unitLabel || unitKey) {
    const uNorm = normMatchUnit(unitLabel);
    const candidates = exact.filter((s) => {
      const sNorm = normMatchUnit(s.unit);
      if (uNorm && sNorm && sNorm === uNorm) return true;
      return Boolean(unitKey && s.unit && parseUnitText(s.unit)?.unitKey === unitKey);
    });
    if (candidates.length === 1) return { service: candidates[0], matchedBy: 'name_unit' };
    if (candidates.length > 1) return { service: null, matchedBy: 'ambiguous', candidates };
    return { service: null, matchedBy: 'none', candidates: exact };
  }

  if (exact.length === 1) return { service: exact[0], matchedBy: 'name' };
  return { service: null, matchedBy: 'ambiguous', candidates: exact };
}
