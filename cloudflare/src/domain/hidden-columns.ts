// Columns some roles may not read in full through the generic data API (POST /api/v1/batch, /api/v1/data/{table}).
// The screens read views that already apply these rules; the API also serves some base tables, so they apply here too.
//  - Agents get customers' phone numbers masked, exactly like the views (mask_mobile() when has_role('agent')). The
//    call console still checks "is this caller already a patient?" with the full number, so an exact lookup stays
//    allowed; patterns, ranges, lists and sorting on these columns are refused, so numbers cannot be worked out.
//  - Provider and field_staff logins get selling prices blanked (runSelect in services/data.ts). Filters on those
//    columns are refused, so a hidden price cannot be narrowed down with range filters. Sorting stays allowed (the
//    case screen lists services by price): it gives an order, not an amount.
import { QueryError, splitOr, type QuerySpec } from './query';

/** Phone columns the views mask for agents, on the base tables the agent role may query directly. */
export const AGENT_PHONE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  patients: ['mobile', 'alt_mobile'],
  cases: ['caller_mobile', 'decision_maker_mobile'],
};

/** Selling-price columns blanked for provider / field_staff logins. */
export const PARTNER_PRICE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  services: ['price', 'tax_basis'],
  v_services: ['price', 'tax_basis'],
  case_items: ['unit_price', 'line_total', 'surcharge'],
  cases: ['total', 'discount_total', 'net_total', 'discount_pct', 'tax_amount'],
  v_cases: ['total', 'discount_total', 'net_total', 'discount_pct', 'tax_amount'],
};

/** Same as SQL mask_mobile(): the first 5 characters, 'XXX XX', the last 3. */
export const maskMobile = (v: unknown): unknown => (v == null ? v : String(v).slice(0, 5) + 'XXX XX' + String(v).slice(-3));

const columnsFor = (map: Readonly<Record<string, readonly string[]>>, table: string | undefined): readonly string[] =>
  (table && Object.prototype.hasOwnProperty.call(map, table) ? map[table] : []);

/** [column, operator] of every condition of a query: its filters and each part of its or() groups. */
function conditions(spec: QuerySpec): [string, string][] {
  const out: [string, string][] = (spec.filters ?? []).map((f) => [String(f?.col), String(f?.op)]);
  for (const expr of spec.or ?? []) {
    for (const part of splitOr(String(expr))) {
      const [col, op] = part.split('.');
      out.push([col, op]);
    }
  }
  return out;
}

/** Throws a QueryError (400) when the query filters or sorts on a column this role may not see in full. */
export function checkHiddenColumns(role: string | null | undefined, spec: QuerySpec): void {
  const phones = role === 'agent' ? columnsFor(AGENT_PHONE_COLUMNS, spec?.table) : [];
  if (phones.length) {
    for (const [col, op] of conditions(spec)) {
      if (phones.includes(col) && !['eq', 'is', 'not_is'].includes(op)) throw new QueryError('Phone numbers can only be looked up by the full number.');
    }
    for (const o of spec.orders ?? []) if (phones.includes(o?.col)) throw new QueryError('Lists cannot be sorted by phone number.');
  }
  const prices = role === 'provider' || role === 'field_staff' ? columnsFor(PARTNER_PRICE_COLUMNS, spec?.table) : [];
  if (prices.length) {
    for (const [col, op] of conditions(spec)) {
      if (prices.includes(col) && !['is', 'not_is'].includes(op)) throw new QueryError('Prices are not available to your login.');
    }
  }
}

/** Masks the phone columns in rows an agent reads from (or gets back from a write to) those tables, in place. */
export function maskAgentPhones(role: string | null | undefined, table: string, rows: unknown): void {
  const phones = role === 'agent' ? columnsFor(AGENT_PHONE_COLUMNS, table) : [];
  if (!phones.length || !Array.isArray(rows)) return;
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const row = r as Record<string, unknown>;
    for (const c of phones) if (c in row) row[c] = maskMobile(row[c]);
  }
}
