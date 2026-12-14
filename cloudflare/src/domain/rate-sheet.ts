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
  // A partner's own listed tariff is never the Hinduja patient price.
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

// Sheets made before the rename (14 Dec 2026) still say "Vendor price": those headers keep matching.
export const PARTNER_B2B_FIELDS: [string, string, string[]][] = [
  ['service_code', 'Service Code', ['servicecode', 'code', 'itemcode']],
  ['service_name', 'Service/Equipment', ['servicename', 'service', 'name', 'serviceequipmentdiagnostics', 'serviceequipment', 'description', 'itemname', 'item']],
  ['category', 'Category', ['category', 'clinicalcategory']],
  ['service_type', 'Type', ['type', 'servicetype', 'equipmenttype', 'variant']],
  ['unit', 'Unit', ['unit', 'uom', 'billingunit', 'unitperdaypervisitpermonth', 'unitperdayvisitmonth', 'billingbasis', 'basis', 'per', 'unitfrequency', 'unitofmeasure', 'duration', 'shiftduration']],
  ['b2b', 'Partner price (B2B)', ['partnerprice', 'partnerpriceb2b', 'vendorprice', 'vendorpriceb2b', 'quotationstartb2b', 'b2brate', 'b2b', 'buyingrate', 'buyingrateb2b', 'partnerbuyingrateb2b', 'partnerbuyingrate', 'costprice', 'rate', 'price']],
  ['b2b_tax', 'GST basis', ['gstbasis', 'b2bgstbasis', 'b2btax', 'gstbasisb2b', 'taxbasis']],
  ['effective_from', 'Effective From', ['effectivefrom', 'fromdate', 'effectivedate']],
];

/** Maps Excel headers for a single partner's B2B rate upload (including "Partner price" -> b2b). */
export function mapPartnerB2BHeaders(headers: string[], provider?: { code?: string; name?: string } | null): Record<string, string> {
  const map: Record<string, string> = {};
  for (const [key, , aliases] of PARTNER_B2B_FIELDS) {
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
        const stripped = key.replace(/(?:(?:buying|selling|partner|vendor)?(?:rate|price)|cost|b2b|b2c)+$/, '');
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

export type PartnerServiceMatchKind = 'code' | 'name' | 'name_unit' | 'manual' | 'ambiguous' | 'none';

export interface PartnerServiceCandidate extends ServiceCatalogueItem {
  id: string;
}

const cleanMatchName = (v: unknown) =>
  normText(cleanServiceName(String(v || ''))).replace(/\s*\/\s*/g, '/').replace(/\s*-\s*/g, '-');
const rawMatchName = (v: unknown) =>
  normText(v).replace(/\s*\/\s*/g, '/').replace(/\s*-\s*/g, '-');
const normMatchUnit = (v: unknown) => normText(v).replace(/^per\s+/, '');

const unitFits = (s: PartnerServiceCandidate, unitLabel: string, unitKey: CanonicalUnitKey | null) => {
  const uNorm = normMatchUnit(unitLabel);
  const sNorm = normMatchUnit(s.unit);
  if (uNorm && sNorm && sNorm === uNorm) return true;
  // parseUnitText gives 48 / 72 / 96 hours the same key (PER_HOUR): when both units carry a number, it must agree.
  const nU = uNorm.match(/\d+/)?.[0], nS = sNorm.match(/\d+/)?.[0];
  if (nU && nS && nU !== nS) return false;
  return Boolean(unitKey && s.unit && parseUnitText(s.unit)?.unitKey === unitKey);
};

// Word-based name matching for partner sheets: "Attendant / Caretaker" = "Caretaker /Attendant",
// "General Nurse" ~ "General Nursing (ANM/GNM)", "O2 Concentrator 10 Litre" ~ "Oxygen Concentrator 10L".
const STOP_WORDS = new Set(['a', 'an', 'the', 'and', 'with', 'for', 'of', 'at', 'in', 'on', 'per', 'by', 'to', 'or', 'only', 'home', 'service', 'services', 'charge', 'charges', 'rate']);
const SYNONYMS: Record<string, string> = {
  nurse: 'nurs', nurses: 'nurs', nursing: 'nurs',
  physiotherapy: 'physio', physiotherapist: 'physio',
  attendants: 'attendant', caretakers: 'caretaker', caregiver: 'caretaker', caregivers: 'caretaker',
  o2: 'oxygen', conc: 'concentrator', cyl: 'cylinder', vent: 'ventilator',
  dr: 'doctor', monitoring: 'monitor',
};
function nameTokens(v: unknown, mainOnly: boolean): string[] {
  let t = String(v || '').toLowerCase();
  if (mainOnly) t = t.replace(/\([^)]*\)/g, ' '); // "(ANM/GNM)", "(Critical care)": qualifiers weigh less
  t = t.replace(/x\s*-?\s*ray/g, 'xray').replace(/(\d+)\s*(?:l|ltr|ltrs|litre|litres|liter|liters)\b/g, '$1l');
  const words = t.split(/[^a-z0-9]+/).filter(Boolean).map((w) => {
    if (SYNONYMS[w]) return SYNONYMS[w];
    const single = w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w;
    return SYNONYMS[single] || single;
  });
  return [...new Set(words.filter((w) => !STOP_WORDS.has(w)))];
}
const dice = (a: string[], b: string[]) => {
  if (!a.length || !b.length) return 0;
  const set = new Set(b);
  return (2 * a.filter((x) => set.has(x)).length) / (a.length + b.length);
};
/** 0..1: mostly the main words (outside brackets), partly all words. */
function nameScore(a: string, b: string) {
  const mainA = nameTokens(a, true), mainB = nameTokens(b, true);
  const fullA = nameTokens(a, false), fullB = nameTokens(b, false);
  return 0.7 * dice(mainA.length ? mainA : fullA, mainB.length ? mainB : fullB) + 0.3 * dice(fullA, fullB);
}
const FUZZY_MIN = 0.5;
const FUZZY_TIE = 0.05;

/** Best catalogue service by word overlap, unit-aware. null = nothing close enough (caller may try other fallbacks). */
function fuzzyPartnerService(name: string, unitLabel: string, unitKey: CanonicalUnitKey | null, services: PartnerServiceCandidate[]) {
  const scored = services
    .map((s) => ({ s, score: nameScore(name, s.name) }))
    .filter((x) => x.score >= FUZZY_MIN)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return null;
  const hasUnit = Boolean(unitLabel || unitKey);
  const fit = hasUnit ? scored.filter((x) => unitFits(x.s, unitLabel, unitKey)) : scored;
  if (fit.length) {
    const [best, next] = fit;
    if (next && best.score - next.score < FUZZY_TIE) {
      return { service: null, matchedBy: 'ambiguous' as const, candidates: fit.filter((x) => best.score - x.score < FUZZY_TIE).map((x) => x.s) };
    }
    return { service: best.s, matchedBy: hasUnit ? ('name_unit' as const) : ('name' as const) };
  }
  // No candidate has this unit: accept only a clear winner that exists in one unit (the check then adapts the unit
  // with a warning). "Holter Monitoring 96 hours" is never forced onto the 24/48/72 hour products.
  const best = scored[0];
  const sameName = services.filter((s) => cleanMatchName(s.name) === cleanMatchName(best.s.name));
  if (sameName.length === 1 && best.score >= 0.75 && (!scored[1] || best.score - scored[1].score >= FUZZY_TIE)) {
    return { service: best.s, matchedBy: 'name' as const };
  }
  return { service: null, matchedBy: 'none' as const, candidates: scored.slice(0, 5).map((x) => x.s) };
}

/** Matches a parsed partner rate row against existing active catalogue services only (never creates services). */
export function resolvePartnerB2BService(
  row: { service_code?: unknown; service_name?: unknown; unit?: unknown; unitKey?: CanonicalUnitKey | null },
  services: PartnerServiceCandidate[]
): { service: PartnerServiceCandidate | null; matchedBy: PartnerServiceMatchKind; candidates?: PartnerServiceCandidate[] } {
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
    const fuzzy = fuzzyPartnerService(name, unitLabel, unitKey, services);
    if (fuzzy) return fuzzy;
    // Fallback: substring match for names like "IV Drip with Cannula", "Physiotherapy – Ortho"
    const upper = name.toUpperCase();
    const subMatch = services.find((s) => s.name.toUpperCase().includes(upper) || upper.includes(s.name.toUpperCase()));
    if (subMatch) return { service: subMatch, matchedBy: 'name' };
    return { service: null, matchedBy: 'none' };
  }

  if (unitLabel || unitKey) {
    const candidates = exact.filter((s) => unitFits(s, unitLabel, unitKey));
    if (candidates.length === 1) return { service: candidates[0], matchedBy: 'name_unit' };
    if (candidates.length > 1) return { service: null, matchedBy: 'ambiguous', candidates };
    return { service: null, matchedBy: 'none', candidates: exact };
  }

  if (exact.length === 1) return { service: exact[0], matchedBy: 'name' };
  return { service: null, matchedBy: 'ambiguous', candidates: exact };
}
