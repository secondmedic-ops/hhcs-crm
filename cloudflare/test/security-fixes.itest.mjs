// API checks for the security fixes of 8 Dec 2026, run by the rehearsal (api.itest.mjs) against the real Worker:
// agents get masked phone numbers from the base tables too, partner logins cannot narrow hidden prices with filters,
// a login with a verified authenticator needs a token that passed the second step (aal2), and the platform admin sees
// webhook events without their values.
export async function securityFixApiTests({ call, sql, check, U, ws, token }) {
  const batch = (who, ops) => call(who, 'POST', '/api/v1/batch', { ops });
  const sel = (table, extra = {}) => ({ kind: 'select', spec: { table, op: 'select', cols: 'id', filters: [], ...extra } });
  const show = (r) => JSON.stringify(r?.body ?? r).slice(0, 300);

  // ---- 1. agents: masked numbers from the patients table, exact lookup only (the call console's check)
  const [p] = await sql`select id::text, mobile, email from patients where workspace_id = ${ws}::uuid and mobile is not null order by created_at limit 1`;
  check(!!p, 'security: a patient with a mobile number exists for the masking checks');
  if (p) {
    const coordRow = await batch('coord', [sel('patients', { cols: 'id,mobile', filters: [{ col: 'id', op: 'eq', val: p.id }] })]);
    check(coordRow.body?.results?.[0]?.data?.[0]?.mobile === p.mobile, 'security: a coordinator reads the full number', show(coordRow));
    const agentRows = await batch('agent', [sel('patients', { cols: 'id,mobile,alt_mobile', limit: 50 })]);
    const rows = agentRows.body?.results?.[0]?.data || [];
    check(rows.length > 0 && rows.every((r) => (r.mobile == null || r.mobile.includes('XXX XX')) && (r.alt_mobile == null || r.alt_mobile.includes('XXX XX'))),
      'security: an agent reading the patients table gets masked numbers', show(agentRows));
    const lookup = await batch('agent', [sel('patients', { filters: [{ col: 'mobile', op: 'eq', val: p.mobile }] })]);
    check((lookup.body?.results?.[0]?.data || []).some((r) => r.id === p.id), 'security: an agent still finds a caller by the full number', show(lookup));
    const partial = await batch('agent', [sel('patients', { filters: [{ col: 'mobile', op: 'ilike', val: '%' + p.mobile.slice(-4) }] })]);
    check(/full number/.test(partial.body?.results?.[0]?.error || ''), 'security: an agent cannot search the patients table by part of a number', show(partial));
    const sorted = await batch('agent', [sel('patients', { orders: [{ col: 'mobile' }] })]);
    check(/sorted by phone/.test(sorted.body?.results?.[0]?.error || ''), 'security: an agent cannot sort patients by number', show(sorted));
    const upd = await call('agent', 'POST', '/api/v1/data/patients', { table: 'patients', op: 'update', patch: { email: p.email }, filters: [{ col: 'id', op: 'eq', val: p.id }], returning: true });
    check(upd.status === 200 && (upd.body?.data || []).length === 1 && upd.body.data[0].mobile.includes('XXX XX'),
      'security: an agent updating a patient gets the number back masked', show(upd));
  }

  // ---- 2. agents read calls and callbacks only through the views that mask the number
  const callsRead = await batch('agent', [sel('calls'), sel('callbacks'), sel('v_calls'), sel('v_callbacks')]);
  const [c1, c2, c3, c4] = callsRead.body?.results || [];
  check(/does not allow/.test(c1?.error || '') && /does not allow/.test(c2?.error || '') && !c3?.error && !c4?.error,
    'security: agents read calls and callbacks only through v_calls / v_callbacks', show(callsRead));
  const coordCalls = await batch('coord', [sel('calls'), sel('callbacks')]);
  check((coordCalls.body?.results || []).every((r) => !r.error), 'security: coordinators still read the calls and callbacks tables', show(coordCalls));

  // ---- 3. partner logins: no filters on the prices hidden from them; sorting by price still loads (case screen)
  const priced = await batch('bmm', [sel('services', { filters: [{ col: 'price', op: 'gte', val: 1 }] }), sel('services', { cols: 'id,price', orders: [{ col: 'category' }, { col: 'price' }], limit: 5 })]);
  const [pf, ps] = priced.body?.results || [];
  check(/Prices are not available/.test(pf?.error || '') && !ps?.error && (ps?.data || []).every((r) => r.price == null),
    'security: a partner cannot narrow hidden prices with filters; a list sorted by price still loads without prices', show(priced));

  // ---- 4. two-step sign-in: a login with a verified authenticator (TOTP) needs an aal2 token
  // A real Supabase database (GitHub's rehearsal) already has auth.mfa_factors, owned by Supabase: creating anything in
  // its auth schema is refused, and a factor needs its auth.users row. PGlite (the PC rehearsal) has neither: make a stand-in.
  const realAuth = (await sql`select to_regclass('auth.mfa_factors') is not null as ok`)[0].ok;
  if (!realAuth) {
    await sql.unsafe('create schema if not exists auth');
    await sql.unsafe(`create table if not exists auth.mfa_factors (id uuid primary key default gen_random_uuid(), user_id uuid not null,
      factor_type text not null, status text not null, created_at timestamptz, updated_at timestamptz)`);
  }
  const mfaUser = 'b0000000-0000-4000-8000-0000000000f2';
  if (realAuth) await sql`insert into auth.users (id, email, aud, role) values (${mfaUser}::uuid, 'mfa@rehearsal.test', 'authenticated', 'authenticated') on conflict (id) do nothing`;
  await sql`insert into profiles (id, workspace_id, full_name, email, role) values (${mfaUser}, ${ws}, 'MFA user', 'mfa@rehearsal.test', 'supervisor') on conflict (id) do nothing`;
  await sql`insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at)
            values (gen_random_uuid(), ${mfaUser}::uuid, 'totp', 'verified', now(), now())`;
  const me = async (sub, email, claims) => call(await token(sub, email, claims ? { claims } : {}), 'GET', '/api/v1/me');
  const pwOnly = await me(mfaUser, 'mfa@rehearsal.test', { aal: 'aal1' });
  check(pwOnly.status === 401 && /authenticator/.test(pwOnly.body?.message || ''), 'security: a password-only token (aal1) is refused for a login with an authenticator', show(pwOnly));
  check((await me(mfaUser, 'mfa@rehearsal.test')).status === 401, 'security: a token without an assurance level is refused for that login too');
  const twoStep = await me(mfaUser, 'mfa@rehearsal.test', { aal: 'aal2' });
  check(twoStep.status === 200 && twoStep.body?.role === 'supervisor', 'security: the same login gets in after the second step (aal2)', show(twoStep));
  const plain = await me(U.coord, 'coord@rehearsal.test', { aal: 'aal1' });
  check(plain.status === 200, 'security: logins without an authenticator still sign in with their password', show(plain));
  await sql`delete from auth.mfa_factors where user_id = ${mfaUser}::uuid`;
  if (realAuth) await sql`delete from auth.users where id = ${mfaUser}::uuid`;

  // ---- 5. the platform admin sees webhook events as field names only (no caller numbers or message text)
  const whAdm = await call('admin', 'GET', '/api/v1/admin/webhooks');
  const admRows = Array.isArray(whAdm.body) ? whAdm.body : [];
  check(whAdm.status === 200 && admRows.length > 0 && admRows.every((r) => typeof r.payload?.values_hidden === 'string'
    && Array.isArray(r.payload.fields) && !/\d{8,}/.test(JSON.stringify(r.payload) + (r.error || ''))),
    'security: the platform admin sees webhook events as field names only', show(whAdm));
  const whSup = await call('sup', 'GET', '/api/v1/admin/webhooks');
  check(whSup.status === 200 && (whSup.body || []).length > 0 && whSup.body.every((r) => !r.payload?.values_hidden),
    'security: supervisors still get the full webhook events', show(whSup));
}
