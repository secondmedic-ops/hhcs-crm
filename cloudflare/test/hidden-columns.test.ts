// Agents get masked phone numbers from the base tables too (not only from the views), with an exact-number lookup only;
// provider / field_staff logins cannot filter on the selling prices that are blanked for them.
import { test, expect } from 'vitest';
import { checkHiddenColumns, maskAgentPhones, maskMobile } from '../src/domain/hidden-columns';
import { QueryError, type QuerySpec } from '../src/domain/query';

const spec = (table: string, extra: Partial<QuerySpec> = {}): QuerySpec => ({ table, op: 'select', cols: 'id', ...extra });

test('maskMobile matches SQL mask_mobile()', () => {
  expect(maskMobile('+919820098200')).toBe('+9198XXX XX200');
  expect(maskMobile('9820098200')).toBe('98200XXX XX200');
  expect(maskMobile(null)).toBeNull();
  expect(maskMobile(undefined)).toBeUndefined();
});

test('agents: exact phone lookups pass; patterns, ranges, lists and sorting are refused', () => {
  const ok = (s: QuerySpec) => expect(() => checkHiddenColumns('agent', s)).not.toThrow();
  const no = (s: QuerySpec) => expect(() => checkHiddenColumns('agent', s)).toThrow(QueryError);
  ok(spec('patients', { filters: [{ col: 'mobile', op: 'eq', val: '+919820098200' }] })); // the call console's lookup
  ok(spec('patients', { filters: [{ col: 'alt_mobile', op: 'is', val: null }] }));
  ok(spec('patients', { or: ['mobile.eq.+919820098200,alt_mobile.eq.+919820098200'] }));
  ok(spec('patients', { filters: [{ col: 'full_name', op: 'ilike', val: '%ram%' }], orders: [{ col: 'created_at' }] }));
  no(spec('patients', { filters: [{ col: 'mobile', op: 'ilike', val: '%98200%' }] }));
  no(spec('patients', { filters: [{ col: 'mobile', op: 'gte', val: '+9198' }] }));
  no(spec('patients', { filters: [{ col: 'mobile', op: 'in', val: ['+919820098200', '+919820098201'] }] }));
  no(spec('patients', { or: ['full_name.ilike.*a*,mobile.ilike.*98*'] }));
  no(spec('patients', { orders: [{ col: 'alt_mobile' }] }));
  no(spec('cases', { filters: [{ col: 'caller_mobile', op: 'like', val: '+9198%' }] }));
  no(spec('cases', { orders: [{ col: 'decision_maker_mobile', asc: false }] }));
  // updates are checked the same way (an agent may update patients)
  no({ table: 'patients', op: 'update', patch: { email: 'x@y.z' }, filters: [{ col: 'mobile', op: 'like', val: '+91%' }] });
  // other roles and other tables are untouched
  expect(() => checkHiddenColumns('telecaller', spec('patients', { filters: [{ col: 'mobile', op: 'ilike', val: '%98%' }] }))).not.toThrow();
  expect(() => checkHiddenColumns('coordinator', spec('patients', { orders: [{ col: 'mobile' }] }))).not.toThrow();
  expect(() => checkHiddenColumns('agent', spec('v_patients', { filters: [{ col: 'mobile', op: 'ilike', val: '%98%' }] }))).not.toThrow();
});

test('agents get masked phone columns; other roles get them as stored', () => {
  const rows = () => [{ id: 1, mobile: '+919820098200', alt_mobile: null, full_name: 'A' }, { id: 2, email: 'x@y.z' }];
  const agent = rows();
  maskAgentPhones('agent', 'patients', agent);
  expect(agent[0]).toEqual({ id: 1, mobile: '+9198XXX XX200', alt_mobile: null, full_name: 'A' });
  expect(agent[1]).toEqual({ id: 2, email: 'x@y.z' });
  const c = [{ caller_mobile: '+919820011111', decision_maker_mobile: '+919820022222', total: '10' }];
  maskAgentPhones('agent', 'cases', c);
  expect(c[0]).toEqual({ caller_mobile: '+9198XXX XX111', decision_maker_mobile: '+9198XXX XX222', total: '10' });
  const coord = rows();
  maskAgentPhones('coordinator', 'patients', coord);
  expect(coord[0].mobile).toBe('+919820098200');
  maskAgentPhones('agent', 'patients', null); // write without returned rows
});

test('provider and field_staff logins cannot filter on hidden prices; sorting stays', () => {
  for (const role of ['provider', 'field_staff']) {
    expect(() => checkHiddenColumns(role, spec('services', { filters: [{ col: 'price', op: 'gte', val: 1000 }] }))).toThrow(QueryError);
    expect(() => checkHiddenColumns(role, spec('case_items', { filters: [{ col: 'unit_price', op: 'lt', val: 500 }] }))).toThrow(QueryError);
    expect(() => checkHiddenColumns(role, spec('v_cases', { or: ['net_total.gte.1000,stage.eq.booking'] }))).toThrow(QueryError);
    expect(() => checkHiddenColumns(role, spec('cases', { filters: [{ col: 'total', op: 'eq', val: 1200 }] }))).toThrow(QueryError);
    // the case screen lists services ordered by category, then price
    expect(() => checkHiddenColumns(role, spec('services', { orders: [{ col: 'category' }, { col: 'price' }] }))).not.toThrow();
    expect(() => checkHiddenColumns(role, spec('services', { filters: [{ col: 'price', op: 'is', val: null }] }))).not.toThrow();
  }
  expect(() => checkHiddenColumns('coordinator', spec('services', { filters: [{ col: 'price', op: 'gte', val: 1000 }] }))).not.toThrow();
});
