// Audit trail archive (20261126210000_audit_log_archive): the database keeps the last 5 days (IST) of record changes
// and access log; purge_archived_logs clears only what was downloaded, only older than that, only for supervisors /
// Hinduja management, and logs the clear. CSV layout shared with scripts/archive-logs.mjs (src/lib/log-archive.js).
// Real migrations on PGlite, requests as caredesk_app with the user id set.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { cutoffIso, fileName, ist, toCsv } from '../../src/lib/log-archive.js';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('log archive files: IST cutoff, dated names, CSV escaping', () => {
  const now = Date.parse('2026-11-26T20:00:00Z'); // 27 Nov 01:30 IST
  expect(cutoffIso(now)).toBe('2026-11-22T18:30:00.000Z'); // 23 Nov 00:00 IST: 23..27 Nov kept
  expect(fileName('changes', now)).toBe('HHCS-record-changes-before-2026-11-23-saved-2026-11-27.csv');
  expect(ist('2026-11-26T08:35:09Z')).toBe('2026-11-26 14:05:09');
  const csv = toCsv('changes', [{ id: 7, at: '2026-11-01T00:00:00Z', actor_name: null, actor_role: null, table_name: 'cases', record_id: null, action: 'update', changes: { stage: { old: 'a', new: 'b,"c"' } } }]);
  const lines = csv.replace('﻿', '').trim().split('\r\n');
  expect(lines[0]).toBe('id,at_utc,at_ist,changed_by,role,table,record_id,action,changes_json');
  expect(lines[1]).toBe('7,2026-11-01T00:00:00.000Z,2026-11-01 05:30:00,System,,cases,,update,"{""stage"":{""old"":""a"",""new"":""b,\\""c\\""""}}"');
});

test('purge_archived_logs: only downloaded entries older than 5 days, managers only, logged', async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
    const sup = 'a4444444-4444-4444-8444-444444444444';
    const agent = 'a3333333-3333-4333-8333-333333333333';
    await db.query(`insert into profiles(id, workspace_id, full_name, role) values ($1,$3,'sup user','supervisor'), ($2,$3,'agent user','agent')`, [sup, agent, ws]);
    await db.exec('delete from audit_log; delete from access_log;');
    await db.query(`insert into audit_log(workspace_id, table_name, action, at) values
      ($1,'cases','update', now() - interval '9 days'), ($1,'cases','update', now() - interval '7 days'), ($1,'cases','insert', now() - interval '1 hour')`, [ws]);
    await db.query(`insert into access_log(workspace_id, action, at) values ($1,'login', now() - interval '8 days'), ($1,'login', now())`, [ws]);
    const as = async (uid, sql, params = []) => {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [uid]);
      await db.exec('set role caredesk_app');
      try { return await db.transaction(async (tx) => (await tx.query(sql, params)).rows); } finally { await db.exec('reset role'); }
    };
    const refused = async (uid, sql, params, match) => {
      let msg = '';
      try { await as(uid, sql, params); } catch (e) { msg = e.message; }
      expect(msg).toContain(match);
    };
    const cut = (await db.query(`select log_archive_cutoff() as c`)).rows[0].c;
    const maxOld = (await db.query(`select max(id)::int as m from audit_log where at < $1`, [cut])).rows[0].m;
    const purge = `select purge_archived_logs($1, $2, $3, $4) as n`;

    await refused(agent, purge, ['changes', cut, maxOld, 2], 'Not allowed');
    await refused(sup, purge, ['changes', new Date().toISOString(), 999, 3], 'older than the last 5 days');
    await refused(sup, purge, ['changes', cut, maxOld, 5], 'Download again');
    await refused(sup, purge, ['other', cut, maxOld, 2], 'Unknown log');
    expect((await db.query(`select count(*)::int as n from audit_log`)).rows[0].n).toBe(3);

    expect((await as(sup, purge, ['changes', cut, maxOld, 2]))[0].n).toBe(2);
    expect((await db.query(`select action from audit_log`)).rows).toEqual([{ action: 'insert' }]);
    const accMax = (await db.query(`select max(id)::int as m from access_log where at < $1`, [cut])).rows[0].m;
    expect((await as(sup, purge, ['access', cut, accMax, 1]))[0].n).toBe(1);
    const left = (await db.query(`select action, entity_id, meta->>'rows' as rows from access_log order by id`)).rows;
    expect(left).toEqual([
      { action: 'login', entity_id: null, rows: null },
      { action: 'archive', entity_id: 'changes', rows: '2' },
      { action: 'archive', entity_id: 'access', rows: '1' },
    ]);
  } finally {
    await db.close();
  }
}, 120000);
