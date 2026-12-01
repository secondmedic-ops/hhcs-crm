-- =====================================================================
-- 20261202090000_audit_slim_and_case_purge.sql
-- 1. Slim audit entries: a delete records only which row went (no copy of the row, which used to keep the deleted
--    patient's personal data); an update records only the changed fields, with personal fields shown as
--    '(personal data)' and long values as '(changed)'.
-- 2. Retention: prune_old_logs(p_days) removes record changes (audit_log) and the access log (access_log) older than
--    p_days days. The Worker's daily 08:00 IST cron calls it with 30. System only (not in the RPC map).
-- 3. purge_case(p_case, p_reason): an administrator permanently deletes a case, everything tied to it, its patient
--    when the patient has no other case, and the audit / access log entries of all of those rows. One access_log
--    entry 'purge_case' (case number, reason, counts; no personal data) records who did it.
-- Expand only, idempotent.
-- =====================================================================

create or replace function public.trg_audit()
returns trigger language plpgsql security definer set search_path = public as $$
declare o jsonb; n jsonb; k text; v text; diff jsonb := '{}'::jsonb; v_ws uuid; v_id uuid;
  personal constant text[] := array['full_name','mobile','alt_mobile','email','address','landmark','lat','lng',
    'patient_name','patient_phone','contact_name','contact_phone','caller_number','phone','from_number','to_number',
    'decision_maker_name','decision_maker_mobile','signoff_by_name','treating_doctor','notes','note','body',
    'clinical_notes','diagnosis','exam','additional_info','requirements','subject'];
begin
  if tg_op = 'INSERT' then
    n := to_jsonb(new); v_id := (n->>'id')::uuid; v_ws := (n->>'workspace_id')::uuid;
    insert into audit_log(workspace_id, table_name, record_id, action, changes, actor_id)
    values (v_ws, tg_table_name, v_id, 'insert', null, app_uid());
    return new;
  elsif tg_op = 'DELETE' then
    o := to_jsonb(old); v_id := (o->>'id')::uuid; v_ws := (o->>'workspace_id')::uuid;
    insert into audit_log(workspace_id, table_name, record_id, action, changes, actor_id)
    values (v_ws, tg_table_name, v_id, 'delete', null, app_uid());
    return old;
  end if;
  o := to_jsonb(old); n := to_jsonb(new);
  for k in select jsonb_object_keys(n) loop
    if k in ('updated_at','ai_brief','last_seen_at') then continue; end if;
    if (o->k) is distinct from (n->k) then
      if k = any(personal) then
        diff := diff || jsonb_build_object(k, jsonb_build_object('old', '(personal data)', 'new', '(personal data)'));
      elsif length(coalesce((o->k)::text, '')) > 120 or length(coalesce((n->k)::text, '')) > 120 then
        diff := diff || jsonb_build_object(k, '(changed)');
      else
        diff := diff || jsonb_build_object(k, jsonb_build_object('old', o->k, 'new', n->k));
      end if;
    end if;
  end loop;
  if diff <> '{}'::jsonb then
    v_id := (n->>'id')::uuid; v_ws := (n->>'workspace_id')::uuid;
    insert into audit_log(workspace_id, table_name, record_id, action, changes, actor_id)
    values (v_ws, tg_table_name, v_id, 'update', diff, app_uid());
  end if;
  return new;
end $$;

-- ---------------------------------------------------------------------
create or replace function public.prune_old_logs(p_days int default 30)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_before timestamptz; a int; b int;
begin
  if p_days is null or p_days < 1 then raise exception 'p_days must be at least 1'; end if;
  v_before := now() - make_interval(days => p_days);
  delete from audit_log where at < v_before; get diagnostics a = row_count;
  delete from access_log where at < v_before; get diagnostics b = row_count;
  return jsonb_build_object('audit_log', a, 'access_log', b, 'before', v_before);
end $$;
revoke all on function public.prune_old_logs(int) from public;
revoke all on function public.prune_old_logs(int) from caredesk_app;

comment on function public.prune_old_logs(int) is
  'Log retention: removes audit_log and access_log entries older than p_days days (daily cron, 30). System only.';

-- ---------------------------------------------------------------------
create or replace function public.purge_case(p_case uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_ws uuid := me_ws(); v_case_no text; v_patient uuid; v_ids uuid[] := '{}'; v_more uuid[];
  v_calls uuid[]; v_refs uuid[]; v_cmps uuid[]; v_reqs uuid[]; v_deps uuid[];
  v_with_patient boolean; t record; a int := 0; b int := 0;
begin
  if not exists (select 1 from profiles where id = app_uid() and active and role::text = 'administrator') then
    raise exception 'Only an administrator can permanently delete a case';
  end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for deleting the case'; end if;
  select case_no, patient_id into v_case_no, v_patient from cases where id = p_case and workspace_id = v_ws for update;
  if not found then raise exception 'Case not found'; end if;
  v_with_patient := v_patient is not null and not exists (select 1 from cases where patient_id = v_patient and id <> p_case);

  -- every row tied to the case (or to its patient when the patient goes too), for the deletes and the log cleanup
  select coalesce(array_agg(id), '{}') into v_calls from calls
   where case_id = p_case or (v_with_patient and patient_id = v_patient);
  select coalesce(array_agg(id), '{}') into v_refs from case_referrals where case_id = p_case;
  select coalesce(array_agg(id), '{}') into v_cmps from complaints
   where case_id = p_case or (v_with_patient and patient_id = v_patient);
  select coalesce(array_agg(id), '{}') into v_reqs from feedback_requests
   where case_id = p_case or call_id = any(v_calls) or (v_with_patient and patient_id = v_patient);
  select coalesce(array_agg(id), '{}') into v_deps from partner_deployments where case_id = p_case or referral_id = any(v_refs);

  v_ids := array[p_case] || v_calls || v_refs || v_cmps || v_reqs || v_deps;
  if v_with_patient then v_ids := v_ids || v_patient; end if;
  for t in
    select c.table_name from information_schema.columns c
    join information_schema.columns i on i.table_schema = c.table_schema and i.table_name = c.table_name and i.column_name = 'id' and i.data_type = 'uuid'
    join information_schema.tables tb on tb.table_schema = c.table_schema and tb.table_name = c.table_name and tb.table_type = 'BASE TABLE'
    where c.table_schema = 'public' and c.column_name = 'case_id'
  loop
    execute format('select coalesce(array_agg(id::uuid), ''{}'') from public.%I where case_id = $1', t.table_name) into v_more using p_case;
    v_ids := v_ids || v_more;
  end loop;
  if v_with_patient then
    for t in
      select c.table_name from information_schema.columns c
      join information_schema.columns i on i.table_schema = c.table_schema and i.table_name = c.table_name and i.column_name = 'id' and i.data_type = 'uuid'
      join information_schema.tables tb on tb.table_schema = c.table_schema and tb.table_name = c.table_name and tb.table_type = 'BASE TABLE'
      where c.table_schema = 'public' and c.column_name = 'patient_id'
    loop
      execute format('select coalesce(array_agg(id::uuid), ''{}'') from public.%I where patient_id = $1', t.table_name) into v_more using v_patient;
      v_ids := v_ids || v_more;
    end loop;
  end if;

  -- children whose foreign keys do not cascade, then the case (its other rows cascade), then the patient
  delete from feedback_responses where request_id = any(v_reqs);
  delete from feedback_requests where id = any(v_reqs);
  delete from escalations where case_id = p_case or complaint_id = any(v_cmps);
  delete from complaints where id = any(v_cmps);
  delete from inbound_emails where case_id = p_case or (v_with_patient and patient_id = v_patient);
  delete from interactions where case_id = p_case or call_id = any(v_calls) or (v_with_patient and patient_id = v_patient);
  delete from callbacks where case_id = p_case or call_id = any(v_calls) or (v_with_patient and patient_id = v_patient);
  delete from calls where id = any(v_calls);
  delete from provider_fulfilment_events where deployment_id = any(v_deps);
  delete from bmm_status_events where referral_id = any(v_refs);
  delete from cases where id = p_case;
  if v_with_patient then delete from patients where id = v_patient; end if;

  -- their logs, including the delete entries written just now
  delete from audit_log where record_id = any(v_ids); get diagnostics a = row_count;
  delete from access_log where entity_id = any(array(select x::text from unnest(v_ids) x)); get diagnostics b = row_count;

  insert into access_log(workspace_id, user_id, action, entity, entity_id, meta)
  values (v_ws, app_uid(), 'purge_case', 'case', null, jsonb_build_object('case_no', v_case_no, 'reason', left(p_reason, 300),
    'patient_deleted', v_with_patient, 'audit_entries_removed', a, 'access_entries_removed', b));
  return jsonb_build_object('case_no', v_case_no, 'patient_deleted', v_with_patient, 'audit_entries_removed', a, 'access_entries_removed', b);
end $$;
revoke all on function public.purge_case(uuid, text) from public;
grant execute on function public.purge_case(uuid, text) to caredesk_app;

comment on function public.purge_case(uuid, text) is
  'Administrator only: permanently deletes a case, all its rows, its patient when no other case remains, and their audit / access log entries.';
