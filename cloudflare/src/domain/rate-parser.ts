/**
 * Shared rate import parser, unit auto-detection and code auto-generation.
 * Used by:
 *   - Browser review dialog (src/pages/RateCard.jsx)
 *   - Cloudflare Worker preview & commit (cloudflare/src/services/data.ts)
 *   - Unit and integration tests (cloudflare/test/rate-units.test.mjs)
 */

export type CanonicalUnitKey =
  | 'PER_12HR'
  | 'PER_24HR'
  | 'PER_DAY'
  | 'PER_MONTH'
  | 'PER_VISIT'
  | 'PER_SESSION'
  | 'PER_HOUR'
  | 'PER_SHIFT'
  | 'PER_DEVICE'
  | 'PER_TEST'
  | 'PER_DRESSING'
  | 'PER_SHOT'
  | 'FLAT'
  | 'UNIT';

export interface DerivedUnitResult {
  unitLabel: string;
  unitKey: CanonicalUnitKey | null;
  source: 'override' | 'column' | 'rate_cell' | 'rate_header' | 'section_header' | 'service_name' | 'catalogue' | 'none';
  exception?: string;
}

export interface ServiceCatalogueItem {
  id?: string;
  code: string;
  name: string;
  unit?: string;
  category?: string;
  active?: boolean;
}

export interface LearnedMapping {
  service_name: string;
  unit: string;
  unit_key: string;
  code?: string;
}

export interface SheetContext {
  headers?: string[];
  unitColIndex?: number;
  rateColHeaders?: Record<string, string>; // e.g. { b2b: 'Rate per day', b2c: 'Proposed Price (12 hrs)' }
  sectionHeaders?: Record<number, string>; // row number -> section header text
  overrides?: LearnedMapping[];
}

export const KNOWN_UNITS: { label: string; key: CanonicalUnitKey }[] = [
  { label: '12 hours', key: 'PER_12HR' },
  { label: '24 hours', key: 'PER_24HR' },
  { label: 'day', key: 'PER_DAY' },
  { label: 'month', key: 'PER_MONTH' },
  { label: 'visit', key: 'PER_VISIT' },
  { label: 'session', key: 'PER_SESSION' },
  { label: 'hour', key: 'PER_HOUR' },
  { label: 'shift', key: 'PER_SHIFT' },
  { label: 'test', key: 'PER_TEST' },
  { label: 'dressing', key: 'PER_DRESSING' },
  { label: 'first shot', key: 'PER_SHOT' },
  { label: 'unit', key: 'UNIT' },
  { label: 'flat', key: 'FLAT' },
];

/** Unit key to code suffix mapping */
export const UNIT_CODE_SUFFIX: Record<CanonicalUnitKey, string> = {
  PER_12HR: '12HR',
  PER_24HR: '24HR',
  PER_DAY: 'DAY',
  PER_MONTH: 'MONTH',
  PER_VISIT: 'VISIT',
  PER_SESSION: 'SESSION',
  PER_HOUR: 'HR',
  PER_SHIFT: 'SHIFT',
  PER_DEVICE: 'DEVICE',
  PER_TEST: 'TEST',
  PER_DRESSING: 'DRESSING',
  PER_SHOT: 'SHOT',
  FLAT: 'FLAT',
  UNIT: 'UNIT',
};

/** Normalize text for comparison: lowercase, trim, uniform whitespace and hyphens */
export function normText(s: unknown): string {
  return String(s || '')
    .toLowerCase()
    .replace(/[–—‑]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

// Exact source labels for existing diagnostic products. These resolve to known
// catalogue codes, never to a fuzzy name match or a previous sheet's prices.
const DIAGNOSTIC_CODES: Record<string, string> = {
  'telemonitoring': 'TELEMONITORING-DAY',
  'x-ray at home - first shoot': 'XR-HOME',
  'additional x-ray shoot - same visit/same address': 'XR-ADDITIONAL',
  'ecg at home - acquisition & digital transfer': 'ECG-HOME-ACQ',
  'ecg at home - with physician interpretation': 'ECG-HOME-INTERP',
  'ecg at home - urgent physician interpretation': 'ECG-HOME-URGENT',
  'additional printed x-ray film': 'XR-PRINT',
};

/**
 * Parses raw text from any source (unit cell, rate cell, header, bracket, etc.)
 * into a canonical unitKey and clean unitLabel.
 * Returns null if no unit pattern matches.
 */
export function parseUnitText(raw: string): { unitLabel: string; unitKey: CanonicalUnitKey } | null {
  if (!raw || typeof raw !== 'string') return null;
  const s = normText(raw);
  if (!s) return null;

  // 12 hours variants (must be checked before generic hours or shift)
  if (/\b12\s*(?:hours?|hrs?|h)\b/.test(s) || /\b12\s*-\s*hours?\b/.test(s)) {
    // Preserve "12 hours" or "12 hrs" as written
    const m = raw.match(/12\s*(?:hours?|hrs?|h)/i);
    return { unitLabel: m ? m[0].trim() : '12 hours', unitKey: 'PER_12HR' };
  }

  // 24 hours variants (must be checked before generic hours or shift)
  if (/\b24\s*(?:hours?|hrs?|h)\b/.test(s) || /\b24\s*-\s*hours?\b/.test(s)) {
    const m = raw.match(/24\s*(?:hours?|hrs?|h)/i);
    return { unitLabel: m ? m[0].trim() : '24 hours', unitKey: 'PER_24HR' };
  }

  // 48 hours / 72 hours (e.g. Holter monitoring 48 hours)
  if (/\b48\s*(?:hours?|hrs?|h)\b/.test(s)) {
    const m = raw.match(/48\s*(?:hours?|hrs?|h)/i);
    return { unitLabel: m ? m[0].trim() : '48 hours', unitKey: 'PER_HOUR' };
  }
  if (/\b72\s*(?:hours?|hrs?|h)\b/.test(s)) {
    const m = raw.match(/72\s*(?:hours?|hrs?|h)/i);
    return { unitLabel: m ? m[0].trim() : '72 hours', unitKey: 'PER_HOUR' };
  }

  // Month
  if (/\b(?:per\s+)?months?\b/.test(s) || /\bmonthly\b/.test(s) || /\/month\b/.test(s)) {
    const m = raw.match(/(?:per\s+)?months?|monthly|\/month/i);
    return { unitLabel: m ? m[0].replace(/^\//, '').trim() : 'month', unitKey: 'PER_MONTH' };
  }

  // Day
  if (/\b(?:per\s+)?days?\b/.test(s) || /\bdaily\b/.test(s) || /\/day\b/.test(s)) {
    const m = raw.match(/(?:per\s+)?days?|daily|\/day/i);
    return { unitLabel: m ? m[0].replace(/^\//, '').trim() : 'day', unitKey: 'PER_DAY' };
  }

  // Visit
  if (/\b(?:per\s+)?visits?\b/.test(s) || /\/visit\b/.test(s)) {
    const m = raw.match(/(?:per\s+)?visits?|\/visit/i);
    return { unitLabel: m ? m[0].replace(/^\//, '').trim() : 'visit', unitKey: 'PER_VISIT' };
  }

  // Session
  if (/\b(?:per\s+)?sessions?\b/.test(s) || /\bsingle\s+session\b/.test(s) || /\bpackage\s*\/\s*session\b/.test(s) || /\/session\b/.test(s)) {
    const m = raw.match(/(?:single\s+session|package\s*\/\s*session|(?:per\s+)?sessions?|\/session)/i);
    return { unitLabel: m ? m[0].replace(/^\//, '').trim() : 'session', unitKey: 'PER_SESSION' };
  }

  // Shift (when not 12/24 hours)
  if (/\b(?:per\s+)?shifts?\b/.test(s) || /\/shift\b/.test(s)) {
    const m = raw.match(/(?:per\s+)?shifts?|\/shift/i);
    return { unitLabel: m ? m[0].replace(/^\//, '').trim() : 'shift', unitKey: 'PER_SHIFT' };
  }

  // Dressing
  if (/\b(?:per\s+)?dressings?\b/.test(s) || /\/dressing\b/.test(s)) {
    const m = raw.match(/(?:per\s+)?dressings?|\/dressing/i);
    return { unitLabel: m ? m[0].replace(/^\//, '').trim() : 'dressing', unitKey: 'PER_DRESSING' };
  }

  // First shot / First shoot
  if (/\bfirst\s*(?:shot|shoot)\b/.test(s)) {
    const m = raw.match(/first\s*(?:shot|shoot)/i);
    return { unitLabel: m ? m[0].trim() : 'first shot', unitKey: 'PER_SHOT' };
  }

  // Test
  if (/\b(?:per\s+)?tests?\b/.test(s) || /\/test\b/.test(s)) {
    const m = raw.match(/(?:per\s+)?tests?|\/test/i);
    return { unitLabel: m ? m[0].replace(/^\//, '').trim() : 'test', unitKey: 'PER_TEST' };
  }

  // Generic Hour / hr (not 12/24/48/72)
  if (/\b(?:per\s+)?(?:hours?|hrs?)\b/.test(s) || /\/(?:hr|hour)\b/.test(s)) {
    const m = raw.match(/(?:per\s+)?(?:hours?|hrs?)|\/(?:hr|hour)/i);
    return { unitLabel: m ? m[0].replace(/^\//, '').trim() : 'hour', unitKey: 'PER_HOUR' };
  }

  // Device / Equipment
  if (/\b(?:per\s+)?(?:devices?|equipments?|machines?)\b/.test(s)) {
    const m = raw.match(/(?:per\s+)?(?:devices?|equipments?|machines?)/i);
    return { unitLabel: m ? m[0].trim() : 'device', unitKey: 'PER_DEVICE' };
  }

  // BD (twice daily) / TDS (thrice daily)
  if (/\bbd\s*[-–—]?\s*twice\s+daily\b/.test(s) || /\bbd\b/.test(s)) {
    return { unitLabel: 'BD – twice daily', unitKey: 'PER_DAY' };
  }
  if (/\btds\s*[-–—]?\s*three\s+times\s+daily\b/.test(s) || /\btds\b/.test(s)) {
    return { unitLabel: 'TDS – three times daily', unitKey: 'PER_DAY' };
  }

  // Flat / Starting / Location based
  if (/\bstarting\s*\/\s*location\s*based\b/.test(s) || /\bflat\b/.test(s) || /\bfixed\b/.test(s)) {
    const m = raw.match(/starting\s*\/\s*location\s*based|flat|fixed/i);
    return { unitLabel: m ? m[0].trim() : 'flat', unitKey: 'FLAT' };
  }

  // Box / Pack / Unit / Piece
  if (/\b(?:per\s+)?(?:box|boxes|pack|packet|packs|units?|pieces?)\b/.test(s)) {
    const m = raw.match(/(?:per\s+)?(?:box|boxes|pack|packet|packs|units?|pieces?)/i);
    return { unitLabel: m ? m[0].trim() : 'unit', unitKey: 'UNIT' };
  }

  return null;
}

/**
 * Extracts a unit from a cell that combines rate and unit, e.g.:
 *   "₹1,200 / 12 hrs" -> parseUnitText("/ 12 hrs") -> 12 hours
 *   "1500 per visit"  -> parseUnitText("per visit") -> visit
 *   "5,000 / month"   -> parseUnitText("/ month") -> month
 */
export function extractUnitFromRateCell(cell: unknown): { unitLabel: string; unitKey: CanonicalUnitKey } | null {
  if (cell == null) return null;
  const str = String(cell).trim();
  if (!str) return null;
  // If the string contains a slash or "per" or "for" or letters that are not currency symbols
  const cleanCurrency = str.replace(/[₹\$,]|\brs\.?\b|\binr\b/gi, '').trim();
  // Check if non-numeric unit words exist in the rate string
  if (/[a-zA-Z]/.test(cleanCurrency)) {
    return parseUnitText(cleanCurrency);
  }
  return null;
}

/**
 * Extracts a unit from a service name, e.g.:
 *   "Nurse (12 hr)" -> "12 hr"
 *   "Trained Patient Attendant / Caretaker (12-Hour)" -> "12-Hour"
 *   "Caretaker / Attendant (24 hrs)" -> "24 hrs"
 *   "Holter Monitoring 24 hours" -> "24 hours"
 *   "Home Physiotherapy (Per session)" -> "Per session"
 */
export function extractUnitFromName(name: unknown): { unitLabel: string; unitKey: CanonicalUnitKey } | null {
  if (!name || typeof name !== 'string') return null;
  // First check bracketed expressions: (...) or [...]
  const bracketMatches = name.match(/[\(\[]([^\)\]]+)[\)\]]/g);
  if (bracketMatches) {
    for (const b of bracketMatches) {
      const inner = b.slice(1, -1).trim();
      const u = parseUnitText(inner);
      if (u) return u;
    }
  }
  // Check if the service name has an explicit unit clause:
  // - "12 hr" / "24 hr" / "48 hours" / "72 hours"
  // - "per day" / "per visit" / "per session" / "per dressing" / "per test" / "per month"
  // - "/ day" / "/ visit"
  // - "daily" / "monthly" / "single session"
  // Note: Avoid matching bare service nouns like "dressing" or "test" in "Wound Dressing" or "Blood Test"
  if (/\b(?:12|24|48|72)\s*(?:hours?|hrs?|h)\b/i.test(name) || /\b(?:12|24)\s*-\s*hours?\b/i.test(name)) {
    return parseUnitText(name);
  }
  if (/\b(?:per|\/)\s*(?:day|daily|visit|session|shift|month|hour|hr|dressing|test|shot|device|unit|piece)\b/i.test(name)) {
    return parseUnitText(name);
  }
  if (/\b(?:daily|monthly|single\s+session|package\s*\/\s*session)\b/i.test(name)) {
    return parseUnitText(name);
  }
  return null;
}

/**
 * 1. Unit Auto-Detection:
 * Checks sources in exact priority order:
 *   1. overrides (learned from DB corrections)
 *   2. unit column
 *   3. rate cell text ("₹1,200 / 12 hrs", "per day", "per visit")
 *   4. rate column header ("Rate per day", "Selling Price per Month")
 *   5. section header ("Per Day Rates")
 *   6. service name text or brackets ("Nurse (12 hr)", "per session")
 *   7. existing catalogue match
 * If no source gives a unit, returns exception "unit not found in file".
 */
export function deriveUnit(
  row: { row?: number | string; unit?: unknown; service_type?: unknown; category?: unknown; b2b?: unknown; b2c?: unknown; service_name?: unknown },
  sheetContext: SheetContext = {},
  catalogue: ServiceCatalogueItem[] = []
): DerivedUnitResult {
  const name = String(row.service_name || '').trim();
  const rowNum = Number(row.row);

  // The latest four-column sheet has a Type column, not a Unit column. Never
  // infer rental periods from old catalogues or incidental words in equipment names.
  const type = String(row.service_type || '').trim();
  if (type) {
    const explicitUnit = String(row.unit || '').trim();
    if (explicitUnit) {
      return { unitLabel: explicitUnit, unitKey: parseUnitText(explicitUnit)?.unitKey || null, source: 'column' };
    }
    // Equipment Hire uses the existing monthly base and SQL short-rental rule.
    if (normText(row.category) === 'equipment hire') {
      return { unitLabel: 'month', unitKey: 'PER_MONTH', source: 'column' };
    }
    if (normText(row.category) === 'diagnostics' && normText(name) === 'telemonitoring') {
      // Confirmed for the latest sheet: telemonitoring is charged per day.
      return { unitLabel: 'day', unitKey: 'PER_DAY', source: 'column' };
    }
    if (normText(row.category) === 'diagnostics') {
      const existing = catalogue.find((service) => service.code === DIAGNOSTIC_CODES[normText(name)]);
      if (existing?.unit) {
        return { unitLabel: existing.unit, unitKey: parseUnitText(existing.unit)?.unitKey || null, source: 'catalogue' };
      }
    }
    const normalized = normText(type);
    const units: Record<string, { unitLabel: string; unitKey: CanonicalUnitKey | null }> = {
      '12 hours': { unitLabel: '12 hours', unitKey: 'PER_12HR' },
      '12 hrs': { unitLabel: '12 hours', unitKey: 'PER_12HR' },
      '12 hr': { unitLabel: '12 hours', unitKey: 'PER_12HR' },
      '24 hours': { unitLabel: '24 hours', unitKey: 'PER_24HR' },
      '24 hrs': { unitLabel: '24 hours', unitKey: 'PER_24HR' },
      '24 hr': { unitLabel: '24 hours', unitKey: 'PER_24HR' },
      '24 hours / 24x7': { unitLabel: '24 hours', unitKey: 'PER_24HR' },
      '48 hours': { unitLabel: '48 hours', unitKey: null },
      '48 hrs': { unitLabel: '48 hours', unitKey: null },
      '72 hours': { unitLabel: '72 hours', unitKey: null },
      '72 hrs': { unitLabel: '72 hours', unitKey: null },
      'daily': { unitLabel: 'day', unitKey: 'PER_DAY' },
      'day': { unitLabel: 'day', unitKey: 'PER_DAY' },
      'per day': { unitLabel: 'day', unitKey: 'PER_DAY' },
      'month': { unitLabel: 'month', unitKey: 'PER_MONTH' },
      'per month': { unitLabel: 'month', unitKey: 'PER_MONTH' },
      'monthly': { unitLabel: 'month', unitKey: 'PER_MONTH' },
      'visit': { unitLabel: 'visit', unitKey: 'PER_VISIT' },
      'per visit': { unitLabel: 'visit', unitKey: 'PER_VISIT' },
      'visit; up to 2 hours': { unitLabel: 'visit', unitKey: 'PER_VISIT' },
      'session': { unitLabel: 'session', unitKey: 'PER_SESSION' },
      'per session': { unitLabel: 'session', unitKey: 'PER_SESSION' },
      'single session': { unitLabel: 'session', unitKey: 'PER_SESSION' },
      'package / session': { unitLabel: 'session', unitKey: 'PER_SESSION' },
      'shift': { unitLabel: 'shift', unitKey: 'PER_SHIFT' },
      'per shift': { unitLabel: 'shift', unitKey: 'PER_SHIFT' },
      'dressing': { unitLabel: 'dressing', unitKey: 'PER_DRESSING' },
      'per dressing': { unitLabel: 'dressing', unitKey: 'PER_DRESSING' },
      'hour': { unitLabel: 'hour', unitKey: 'PER_HOUR' },
      'per hour': { unitLabel: 'hour', unitKey: 'PER_HOUR' },
      'first shot': { unitLabel: 'first shot', unitKey: 'PER_SHOT' },
      'first shoot': { unitLabel: 'first shot', unitKey: 'PER_SHOT' },
      'procedure': { unitLabel: 'procedure', unitKey: null },
    };
    const unit = units[normalized];
    return unit ? { ...unit, source: 'column' }
      : { unitLabel: '', unitKey: null, source: 'none', exception: 'Type is not a billing unit: confirm the rental period or billing unit' };
  }

  // 1. Learned DB Overrides
  if (sheetContext.overrides && name) {
    const norm = normText(name);
    const m = sheetContext.overrides.find((o) => normText(o.service_name) === norm);
    if (m && m.unit) {
      const parsed = parseUnitText(m.unit) || { unitLabel: m.unit, unitKey: (m.unit_key as CanonicalUnitKey) || 'UNIT' };
      return {
        unitLabel: m.unit,
        unitKey: parsed.unitKey,
        source: 'override',
      };
    }
  }

  // 2. Dedicated Unit column
  if (row.unit != null && String(row.unit).trim() !== '') {
    const parsed = parseUnitText(String(row.unit));
    if (parsed) {
      return {
        unitLabel: String(row.unit).trim(),
        unitKey: parsed.unitKey,
        source: 'column',
      };
    }
  }

  // 3. Rate cell text (b2b or b2c cell)
  const fromB2B = extractUnitFromRateCell(row.b2b);
  if (fromB2B) {
    return {
      unitLabel: fromB2B.unitLabel,
      unitKey: fromB2B.unitKey,
      source: 'rate_cell',
    };
  }
  const fromB2C = extractUnitFromRateCell(row.b2c);
  if (fromB2C) {
    return {
      unitLabel: fromB2C.unitLabel,
      unitKey: fromB2C.unitKey,
      source: 'rate_cell',
    };
  }

  // 4. Rate column header
  if (sheetContext.rateColHeaders) {
    for (const h of Object.values(sheetContext.rateColHeaders)) {
      if (h) {
        const parsed = parseUnitText(h);
        if (parsed) {
          return {
            unitLabel: parsed.unitLabel,
            unitKey: parsed.unitKey,
            source: 'rate_header',
          };
        }
      }
    }
  }

  // 5. Section header
  if (sheetContext.sectionHeaders && rowNum != null && sheetContext.sectionHeaders[rowNum]) {
    const sec = sheetContext.sectionHeaders[rowNum];
    const parsed = parseUnitText(sec);
    if (parsed) {
      return {
        unitLabel: parsed.unitLabel,
        unitKey: parsed.unitKey,
        source: 'section_header',
      };
    }
  }

  // 6. Text in service name or brackets
  if (name) {
    const fromName = extractUnitFromName(name);
    if (fromName) {
      return {
        unitLabel: fromName.unitLabel,
        unitKey: fromName.unitKey,
        source: 'service_name',
      };
    }
  }

  // 7. Existing catalogue match
  if (name && catalogue && catalogue.length > 0) {
    const norm = normText(name);
    const matches = catalogue.filter((s) => s.active !== false && normText(s.name) === norm && s.unit);
    if (matches.length > 0) {
      // Check if all active matches have the same unit
      const firstUnit = matches[0].unit!;
      const sameUnit = matches.every((m) => normText(m.unit) === normText(firstUnit));
      if (sameUnit) {
        const parsed = parseUnitText(firstUnit) || { unitLabel: firstUnit, unitKey: 'UNIT' as CanonicalUnitKey };
        return {
          unitLabel: firstUnit,
          unitKey: parsed.unitKey,
          source: 'catalogue',
        };
      }
    }
  }

  // If no source gives a unit, do not guess and do not silently default.
  return {
    unitLabel: '',
    unitKey: null,
    source: 'none',
    exception: 'unit not found in file',
  };
}

/**
 * Cleans service name:
 *   - Removes bracketed alias that repeats or elaborates the name:
 *     "Critical Care Nurse (ICU Nurse)" -> "Critical Care Nurse"
 *   - Removes bracketed unit mentions:
 *     "Attendant / Caretaker (12-Hour)" -> "Attendant / Caretaker"
 *     "Nurse (12 hr)" -> "Nurse"
 *   - Trims extraneous punctuation and spaces.
 */
export function cleanServiceName(name: string): string {
  if (!name || typeof name !== 'string') return '';
  let cleaned = name.trim();

  // Remove bracketed expressions
  cleaned = cleaned.replace(/[\(\[]([^\)\]]+)[\)\]]/g, (match, inner) => {
    const trimmedInner = inner.trim();
    // 1. If it's a unit mention (e.g. 12-Hour, 24 hr, per day, etc.), strip it
    if (parseUnitText(trimmedInner)) return '';

    // 2. If it contains words repeating the outer name (e.g. "Nurse" in "(ICU Nurse)" when name has "Nurse"):
    const innerWords = trimmedInner.toLowerCase().split(/[^a-z0-9]+/);
    const outerWords = cleaned.toLowerCase().replace(match.toLowerCase(), '').split(/[^a-z0-9]+/);
    const repeats = innerWords.some((w: string) => w.length > 2 && outerWords.includes(w));
    if (repeats) return '';

    // 3. Common alias/acronyms repeating the meaning
    if (/^(?:icu\s*nurse|icu|bipap|anm|gnm|bsc)$/i.test(trimmedInner)) return '';

    // Otherwise keep it
    return match;
  });

  // Clean trailing unit words from the name if they exist at the end (e.g. "- 12 hours", "12 hours")
  cleaned = cleaned.replace(/[-–—/]\s*(?:12|24|48|72)\s*(?:hours?|hrs?|h)\b/i, '');
  cleaned = cleaned.replace(/\b(?:12|24|48|72)\s*(?:hours?|hrs?|h)\b/i, '');

  // Clean up punctuation and whitespace
  return cleaned
    .replace(/[–—‑]/g, '-')
    .replace(/[-/,\s]+$/, '')
    .replace(/^[-/,\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Converts a string to uppercase hyphenated slug words */
export function slugWords(s: string): string {
  return String(s || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * 2. Code Auto-Generation:
 * Format: <SLUG_OF_CLEAN_NAME>-<UNIT_KEY>, e.g. GENERAL-NURSE-12HR.
 * - Clean the name first (remove repeating bracketed alias, e.g. "Critical Care Nurse (ICU Nurse)" -> CRITICAL-CARE-NURSE).
 * - Cap the code at 40 characters.
 * - Make it unique against existing catalogue and within the file. Add numeric suffix on clash.
 * - If name and unit match an existing service, reuse its code (update, not new service).
 * - Stable: same input always produces the same code.
 */
export function deriveCode(
  name: string,
  unitKey: CanonicalUnitKey | null,
  existingCatalogue: ServiceCatalogueItem[] = [],
  fileCodes: Set<string> = new Set(),
  unitLabel: string = ''
): { code: string; isExisting: boolean; serviceId?: string; reusedCode?: string } {
  const diagnostic = existingCatalogue.find((service) => service.code === DIAGNOSTIC_CODES[normText(name)]);
  if (diagnostic && unitLabel && normText(diagnostic.unit).replace(/^per\s+/, '') === normText(unitLabel).replace(/^per\s+/, '')) {
    return { code: diagnostic.code, isExisting: true, serviceId: diagnostic.id, reusedCode: diagnostic.code };
  }
  const cleanName = cleanServiceName(name);
  const normClean = normText(cleanName);

  // If name and unit match an existing service in catalogue, reuse its code
  if (unitKey && existingCatalogue && existingCatalogue.length > 0) {
    const normRowUnit = normText(unitLabel || '').replace(/^per\s+/, '');
    const match = existingCatalogue.find((s) => {
      if (!s.code || !s.name || !s.unit) return false;
      const normCatUnit = normText(s.unit).replace(/^per\s+/, '');
      const sUnit = parseUnitText(s.unit);
      const namesMatch = normText(cleanServiceName(s.name)) === normClean;
      if (!namesMatch) return false;
      if (normRowUnit && normCatUnit) {
        return normCatUnit === normRowUnit;
      }
      return sUnit?.unitKey === unitKey;
    });
    if (match) {
      return { code: match.code, isExisting: true, serviceId: match.id, reusedCode: match.code };
    }
  }

  // Suffix from unitKey
  const suffix = unitKey ? (UNIT_CODE_SUFFIX[unitKey] || unitKey.replace(/^PER_/, '')) : '';
  const rawSlug = slugWords(cleanName);

  // Maximum code length is 40 characters
  // If suffix exists: slug + '-' + suffix <= 40 => slug <= 39 - suffix.length
  const maxSlugLen = suffix ? Math.max(1, 39 - suffix.length) : 40;

  // Fit slug at hyphen boundary if possible
  let fittedSlug = rawSlug;
  if (fittedSlug.length > maxSlugLen) {
    const cut = fittedSlug.slice(0, maxSlugLen + 1).lastIndexOf('-');
    fittedSlug = (cut >= Math.floor(maxSlugLen / 2) ? fittedSlug.slice(0, cut) : fittedSlug.slice(0, maxSlugLen)).replace(/-+$/, '');
  }

  const baseCode = suffix ? `${fittedSlug}-${suffix}` : fittedSlug;

  // Ensure uniqueness against existing catalogue codes and codes already assigned in the file
  const catalogueCodes = new Set(existingCatalogue.map((s) => String(s.code || '').toUpperCase()));

  let candidate = baseCode.slice(0, 40).replace(/-+$/, '');
  let counter = 2;

  // If candidate is already taken by a *different* service or in file
  while (catalogueCodes.has(candidate) || fileCodes.has(candidate)) {
    const suffixNum = `-${counter}`;
    const allowedLen = 40 - suffixNum.length;
    const trimmedBase = baseCode.slice(0, allowedLen).replace(/-+$/, '');
    candidate = `${trimmedBase}${suffixNum}`;
    counter++;
  }

  return { code: candidate, isExisting: false };
}

/**
 * Builds sheet context (headers, rate headers, section headers, DB overrides) from grid rows
 */
export function buildSheetContext(
  rows: { n: number; cells: string[] }[],
  headIndex: number,
  colMap: Record<string, string> = {},
  overrides: LearnedMapping[] = []
): SheetContext {
  const headers = rows[headIndex]?.cells || [];
  const rateColHeaders: Record<string, string> = {};
  if (colMap.b2b !== '' && colMap.b2b != null && headers[Number(colMap.b2b)]) {
    rateColHeaders.b2b = headers[Number(colMap.b2b)];
  }
  if (colMap.b2c !== '' && colMap.b2c != null && headers[Number(colMap.b2c)]) {
    rateColHeaders.b2c = headers[Number(colMap.b2c)];
  }

  const sectionHeaders: Record<number, string> = {};
  let currentSection = '';

  for (let i = headIndex + 1; i < rows.length; i++) {
    const r = rows[i];
    const filled = r.cells.filter((c) => c && String(c).trim() !== '');
    // A section header is typically a row with only 1 non-empty cell (or in col 0/1 without rates)
    if (filled.length === 1 && parseUnitText(filled[0])) {
      currentSection = filled[0];
    } else if (currentSection) {
      sectionHeaders[r.n] = currentSection;
    }
  }

  return {
    headers,
    unitColIndex: colMap.unit !== '' && colMap.unit != null ? Number(colMap.unit) : undefined,
    rateColHeaders,
    sectionHeaders,
    overrides,
  };
}
