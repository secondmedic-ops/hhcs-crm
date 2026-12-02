import postgres from 'postgres';
const sql = postgres(process.env.SUPABASE_DB_URL, { prepare: false, max: 1, fetch_types: false, idle_timeout: 5, connect_timeout: 10, ssl: false, onnotice: () => {} });
const id = '4f41d999-9cdc-450c-8f5b-0633672dd02a';

const cols = (await sql`select column_name from information_schema.columns where table_name='callbacks' order by ordinal_position`).map(r=>r.column_name);
console.log('callbacks cols:', cols.join(', '));

const cbs = await sql`select * from callbacks where case_id=${id}::uuid order by created_at`;
console.log('CALLBACKS:', cbs.length);
for (const cb of cbs) console.log('  ', JSON.stringify(cb));

console.log('\n=== investigator_complete_review body ===');
const b = (await sql`select pg_get_functiondef(p.oid) def from pg_proc p where p.proname='investigator_complete_review' limit 1`)[0];
console.log(b?.def || 'not found');
await sql.end();