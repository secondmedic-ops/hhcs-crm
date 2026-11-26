#!/usr/bin/env node
// Audit trail archive (ARCHIVE-LOGS.bat): saves record changes (audit_log) and the access log (access_log) older than
// the last 5 days (today and the 4 days before, IST) to log-archive/<YYYY-MM-DD>/ in this project folder, then removes
// exactly those entries from the database. The CSV files are then the only copy: keep them safe for at least 180 days.
// Same file layout as the Audit trail screen's "Download and clear older" (src/lib/log-archive.js).
//
// Needs SUPABASE_DB_URL (the Supabase connection string) in the environment or in the project's .env file
// (git-ignored). Nothing is removed unless its CSV file was written in full first.
//
//   node scripts/archive-logs.mjs --dry-run   counts only, writes and removes nothing
//   node scripts/archive-logs.mjs             save and clear both logs

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dryRun = process.argv.includes('--dry-run');
const { LOGS, istDay, toCsv } = await import(pathToFileURL(join(root, 'src', 'lib', 'log-archive.js')).href);

function dbUrl() {
  if (process.env.SUPABASE_DB_URL) return process.env.SUPABASE_DB_URL.trim();
  const env = join(root, '.env');
  if (existsSync(env)) {
    const line = readFileSync(env, 'utf8').split(/\r?\n/).find((l) => /^\s*SUPABASE_DB_URL\s*=/.test(l));
    if (line) return line.replace(/^\s*SUPABASE_DB_URL\s*=\s*/, '').replace(/^["']|["']$/g, '').trim();
  }
  return '';
}

async function postgresLib() {
  for (const p of [join(root, 'node_modules', 'postgres', 'src', 'index.js'), join(root, 'cloudflare', 'node_modules', 'postgres', 'src', 'index.js')]) {
    if (existsSync(p)) return (await import(pathToFileURL(p).href)).default;
  }
  throw new Error('The postgres library is missing: run "npm install" in the project folder (or in cloudflare/) first.');
}

// rows of one log older than the cutoff, with the same names the Audit trail screen shows
const SELECT = {
  changes: (sql, before) => sql`
    select l.id, l.workspace_id, l.at, p.full_name as actor_name, p.role::text as actor_role, l.table_name, l.record_id, l.action, l.changes
    from audit_log l left join profiles p on p.id = l.actor_id where l.at < ${before} order by l.id`,
  access: (sql, before) => sql`
    select l.id, l.workspace_id, l.at, p.full_name as user_name, p.role::text as user_role, l.action, l.entity, l.entity_id, l.meta
    from access_log l left join profiles p on p.id = l.user_id where l.at < ${before} order by l.id`,
};

function freePath(dir, base) {
  let path = join(dir, `${base}.csv`);
  for (let i = 2; existsSync(path); i += 1) path = join(dir, `${base}-${i}.csv`);
  return path;
}

async function main() {
  const url = dbUrl();
  if (!url) {
    console.error('SUPABASE_DB_URL is not set. Add this line to the .env file in the project folder (it is never committed):');
    console.error('  SUPABASE_DB_URL=postgresql://postgres.<project>:<password>@<host>:5432/postgres');
    console.error('Supabase > Project settings > Database > Connection string (Session pooler).');
    process.exit(1);
  }
  const postgres = await postgresLib();
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  try {
    const [{ before, today }] = await sql`select log_archive_cutoff() as before, (now() at time zone 'Asia/Kolkata')::date::text as today`;
    const dir = join(root, 'log-archive', today || istDay(0));
    console.log(`Keeping entries from ${new Date(before).toISOString()} (00:00 IST, ${LOGS.changes.label} and ${LOGS.access.label}).`);
    for (const kind of ['changes', 'access']) {
      const L = LOGS[kind];
      if (dryRun) {
        const [{ n }] = await sql`select count(*)::int as n from ${sql(L.table)} where at < ${before}`;
        console.log(`${L.label}: ${n} entries older than 5 days (dry run, nothing saved or removed).`);
        continue;
      }
      const result = await sql.begin(async (tx) => {
        const rows = await SELECT[kind](tx, before);
        if (!rows.length) return { n: 0 };
        mkdirSync(dir, { recursive: true });
        const path = freePath(dir, L.file);
        writeFileSync(`${path}.part`, toCsv(kind, rows), 'utf8');
        renameSync(`${path}.part`, path);
        const maxId = rows.reduce((m, r) => (BigInt(r.id) > m ? BigInt(r.id) : m), 0n).toString();
        const gone = await tx`delete from ${tx(L.table)} where at < ${before} and id <= ${maxId}`;
        if (gone.count !== rows.length) throw new Error(`${L.label}: saved ${rows.length} entries but ${gone.count} matched; nothing removed (the file stays).`);
        const perWs = {};
        rows.forEach((r) => { if (r.workspace_id) perWs[r.workspace_id] = (perWs[r.workspace_id] || 0) + 1; });
        for (const [ws, n] of Object.entries(perWs)) {
          await tx`insert into access_log(workspace_id, action, entity, entity_id, meta)
                   values (${ws}, 'archive', 'audit', ${kind}, ${tx.json({ before, rows: n, by: 'script' })})`;
        }
        return { n: rows.length, path };
      });
      console.log(result.n ? `${L.label}: ${result.n} entries saved to ${result.path} and cleared.` : `${L.label}: nothing older than 5 days.`);
    }
    if (!dryRun) console.log('Keep the log-archive folder safe for at least 180 days: it is the only copy of these entries.');
  } finally {
    await sql.end();
  }
}

main().catch((e) => { console.error(`Archive stopped: ${e.message}`); process.exit(1); });
