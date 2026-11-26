// Audit trail archive files: the same CSV layout from the Audit trail screen ("Download and clear older") and from
// scripts/archive-logs.mjs, so files saved either way read the same. Plain functions, no browser APIs (Node imports this).
// Rule: the database keeps the last 5 days (today and the 4 days before, IST); older entries live only in these files.

export const KEEP_DAYS = 5;

export const LOGS = {
  changes: { table: 'audit_log', view: 'v_audit', file: 'record-changes', label: 'Record changes',
    cols: 'id,at,actor_name,actor_role,table_name,record_id,action,changes',
    head: ['id', 'at_utc', 'at_ist', 'changed_by', 'role', 'table', 'record_id', 'action', 'changes_json'],
    row: (r) => [r.id, utc(r.at), ist(r.at), r.actor_name || 'System', r.actor_role || '', r.table_name, r.record_id || '', r.action, json(r.changes)] },
  access: { table: 'access_log', view: 'v_access', file: 'access-log', label: 'Access log',
    cols: 'id,at,user_name,user_role,action,entity,entity_id,meta',
    head: ['id', 'at_utc', 'at_ist', 'user', 'role', 'action', 'entity', 'entity_id', 'meta_json'],
    row: (r) => [r.id, utc(r.at), ist(r.at), r.user_name || '', r.user_role || '', r.action, r.entity || '', r.entity_id || '', json(r.meta)] },
};

const pad = (n) => String(n).padStart(2, '0');
const utc = (at) => new Date(at).toISOString();
const json = (v) => (v == null ? '' : JSON.stringify(v));

// 2026-11-26 14:05:09 in India time
export function ist(at) {
  const d = new Date(new Date(at).getTime() + 330 * 60000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

// IST calendar day (YYYY-MM-DD), offset in days from today
export function istDay(offset = 0, now = Date.now()) {
  return ist(now + offset * 86400e3).slice(0, 10);
}

// first moment kept in the database: 00:00 IST, KEEP_DAYS - 1 days ago (matches log_archive_cutoff() in SQL)
export function cutoffIso(now = Date.now()) {
  return new Date(`${istDay(-(KEEP_DAYS - 1), now)}T00:00:00+05:30`).toISOString();
}

export function toCsv(kind, rows) {
  const { head, row } = LOGS[kind];
  const esc = (v) => { const s = String(v ?? ''); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return '﻿' + [head, ...rows.map(row)].map((l) => l.map(esc).join(',')).join('\r\n') + '\r\n';
}

// HHCS-record-changes-before-2026-11-22-saved-2026-11-26.csv
export function fileName(kind, now = Date.now()) {
  return `HHCS-${LOGS[kind].file}-before-${istDay(-(KEEP_DAYS - 1), now)}-saved-${istDay(0, now)}.csv`;
}
