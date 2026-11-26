-- =====================================================================
-- 20261126190000_audit_log_archive.sql
-- Audit trail retention: the database keeps the last 5 days (today and the 4 days before, IST) of record changes
-- (audit_log) and the access log (access_log). Older entries are downloaded to dated CSV files, then removed here:
--   * Audit trail screen, "Download and clear older" (supervisor / Hinduja management), one log at a time;
--   * scripts/archive-logs.mjs (ARCHIVE-LOGS.bat) on the project PC, both logs into log-archive/<date>/.
-- The CSV files are then the only copy of the older entries. Every clear is itself logged (access_log 'archive').
-- Expand only, idempotent.
-- =====================================================================

-- Start of the oldest IST day that stays in the database.
create or replace function log_archive_cutoff() returns timestamptz
language sql stable set search_path = public as $$
  select (((now() at time zone 'Asia/Kolkata')::date - 4)::timestamp) at time zone 'Asia/Kolkata'
$$;

-- Clears entries the caller has just downloaded: every entry of this workspace older than p_before with id up to
-- p_max_id, and only when that is exactly the p_rows entries in the file (otherwise nothing is removed).
create or replace function purge_archived_logs(p_kind text, p_before timestamptz, p_max_id bigint, p_rows int)
returns int language plpgsql security definer set search_path = public as $$
declare v_ws uuid := me_ws(); n int;
begin
  if not has_role('supervisor', 'client_manager') then raise exception 'Not allowed for your role'; end if;
  if p_kind not in ('changes', 'access') then raise exception 'Unknown log: %', p_kind; end if;
  if p_before is null or p_before > log_archive_cutoff() then
    raise exception 'Only entries older than the last 5 days can be cleared';
  end if;
  if p_kind = 'changes' then
    select count(*) into n from audit_log where workspace_id = v_ws and at < p_before and id <= p_max_id;
  else
    select count(*) into n from access_log where workspace_id = v_ws and at < p_before and id <= p_max_id;
  end if;
  if n is distinct from p_rows then
    raise exception 'The download has % entries but % are waiting to be cleared. Download again.', p_rows, n;
  end if;
  if p_kind = 'changes' then
    delete from audit_log where workspace_id = v_ws and at < p_before and id <= p_max_id;
  else
    delete from access_log where workspace_id = v_ws and at < p_before and id <= p_max_id;
  end if;
  insert into access_log(workspace_id, user_id, action, entity, entity_id, meta)
  values (v_ws, app_uid(), 'archive', 'audit', p_kind, jsonb_build_object('before', p_before, 'rows', n, 'by', 'screen'));
  return n;
end $$;

comment on function purge_archived_logs(text, timestamptz, bigint, int) is
  'Audit trail: removes downloaded record changes / access log entries older than the last 5 days (supervisor, Hinduja management).';
