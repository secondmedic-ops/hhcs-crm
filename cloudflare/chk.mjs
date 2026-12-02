import postgres from 'postgres';
const sql = postgres(process.env.SUPABASE_DB_URL, { prepare: false, max: 1, fetch_types: false, idle_timeout: 5, connect_timeout: 10, ssl: false, onnotice: () => {} });
const c = (await sql`select id, case_no, stage, current_step, pending_with, owner_id, investigator_id, created_by from cases where case_no='HHC-261202-00001'`)[0];
console.log('CASE:', JSON.stringify(c));
if (c) {
  const refs = await sql`select id, provider_id, status, created_at from case_referrals where case_id=${c.id}::uuid order by created_at`;
  console.log('REFERRALS:', refs.length);
  for (const r of refs) console.log('  ', JSON.stringify(r));
  const deps = await sql`select id, status, staff_name, assigned_person_name from partner_deployments where case_id=${c.id}::uuid order by created_at`;
  console.log('DEPLOYMENTS:', deps.length);
  for (const d of deps) console.log('  ', JSON.stringify(d));
}
// list providers
const provs = await sql`select id, code, name from providers order by code`;
console.log('PROVIDERS:', JSON.stringify(provs));
await sql.end();