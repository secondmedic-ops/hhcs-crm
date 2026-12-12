-- Security clearance mail when field staff are chosen (user, 12 Dec 2026).
-- Choosing a person for a case sends the hospital security desk an e-mail from the CareDesk mailbox
-- (Settings > E-mail) with the person's name, phone and role and the case details:
--   * SecondMedic field staff: assign_staff / reassign_staff / backup (a new `assignments` row, status assigned / en_route);
--   * a vendor staff job (`partner_deployments`, resource_type staff, status scheduled / dispatched) once it names a
--     person (assigned_person_name or assigned_staff_id). This replaces the hospital-pickup-only mail, whose Worker query
--     never ran (it read patients.uhid, which does not exist).
-- Recipients: the security e-mail of the hospital location on the case's service line, else the workspace setting
-- `security_mail_to` (Settings > Workspace > Security desk e-mail; several addresses may be separated by commas).
-- A changed person on a vendor job sends a fresh mail. The Worker sends after any request that changed assignments /
-- partner_deployments and in the minute cron (up to 3 tries within a day); no recipient = one failed log row, no retry.

alter table assignments add column if not exists security_mail_sent_at timestamptz;
alter table assignments add column if not exists security_mail_to text;
alter table assignments add column if not exists security_mail_attempts int not null default 0;
alter table assignments add column if not exists security_mail_claimed_at timestamptz;
alter table partner_deployments add column if not exists security_mail_attempts int not null default 0;
alter table partner_deployments add column if not exists security_mail_claimed_at timestamptz;

alter table security_mail_log alter column deployment_id drop not null;
alter table security_mail_log add column if not exists assignment_id uuid references assignments(id) on delete cascade;
create index if not exists security_mail_log_assignment on security_mail_log(assignment_id);

drop policy if exists security_mail_log_read on security_mail_log;
create policy security_mail_log_read on security_mail_log for select using (
  workspace_id = me_ws() and has_role('agent','telecaller','investigator','coordinator','dispatcher','supervisor','medical_desk','client_manager','client_clinical','admin','administrator')
);
-- written by the system only (security_mail_done)
drop policy if exists security_mail_log_insert on security_mail_log;
revoke insert on security_mail_log from caredesk_app;

-- Security desk addresses for a case: the hospital location of the service line (or any line of the case), else the
-- workspace setting security_mail_to.
create or replace function security_mail_recipients(p_case uuid, p_item uuid default null) returns text[]
language plpgsql stable security definer set search_path = public as $$
declare v text[];
begin
  select array_agg(distinct lower(trim(e))) into v
    from case_items ci
    join hospital_locations h on h.id = ci.pickup_hospital_location_id,
         regexp_split_to_table(coalesce(h.security_email, ''), '[,;[:space:]]+') e
   where ci.case_id = p_case and (p_item is null or ci.id = p_item) and trim(e) like '_%@_%';
  if coalesce(array_length(v, 1), 0) = 0 then
    select array_agg(distinct lower(trim(e))) into v
      from cases c
      join workspaces w on w.id = c.workspace_id,
           regexp_split_to_table(coalesce(w.settings->>'security_mail_to', ''), '[,;[:space:]]+') e
     where c.id = p_case and trim(e) like '_%@_%';
  end if;
  return coalesce(v, '{}'::text[]);
end $$;

-- Which chosen people still need a security mail (system only; the minute cron and after a request).
create or replace function security_mail_due(p_limit int default 10) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not is_service() then raise exception 'Not allowed'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('kind', x.kind, 'id', x.id)) from (
    select 'assignment' as kind, a.id, a.assigned_at as at
      from assignments a
     where a.security_mail_sent_at is null and a.security_mail_attempts < 3
       and a.status in ('assigned', 'en_route') and a.assigned_at > now() - interval '1 day'
       and (a.security_mail_claimed_at is null or a.security_mail_claimed_at < now() - interval '2 minutes')
    union all
    select 'deployment', d.id, d.updated_at
      from partner_deployments d
     where d.security_mail_sent_at is null and d.security_mail_attempts < 3
       and d.resource_type = 'staff' and d.status in ('scheduled', 'dispatched')
       and (nullif(trim(d.assigned_person_name), '') is not null or d.assigned_staff_id is not null)
       and d.updated_at > now() - interval '1 day'
       and (d.security_mail_claimed_at is null or d.security_mail_claimed_at < now() - interval '2 minutes')
     order by at
     limit greatest(1, least(coalesce(p_limit, 10), 50))) x), '[]'::jsonb);
end $$;

-- Takes one chosen person for sending and returns what the mail says, or {skip: reason}.
create or replace function security_mail_claim(p_kind text, p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  a assignments; d partner_deployments; c cases; p patients;
  v_to text[]; v_staff text; v_phone text; v_role text; v_task text; v_backup boolean := false;
  v_from timestamptz; v_until timestamptz; v_start date; v_vendor text; v_item uuid; v_service text;
  v_hosp text; v_ward text; v_room text; v_bed text; v_brand text;
begin
  if not is_service() then raise exception 'Not allowed'; end if;
  if p_kind = 'assignment' then
    select * into a from assignments where id = p_id for update;
    if not found then return jsonb_build_object('skip', 'not_found'); end if;
    if a.security_mail_sent_at is not null then return jsonb_build_object('skip', 'sent'); end if;
    if a.status not in ('assigned', 'en_route') then return jsonb_build_object('skip', 'closed'); end if;
    if a.security_mail_claimed_at > now() - interval '2 minutes' then return jsonb_build_object('skip', 'sending'); end if;
    update assignments set security_mail_claimed_at = now(), security_mail_attempts = security_mail_attempts + 1 where id = a.id;
    select full_name, phone, initcap(replace(role::text, '_', ' ')) into v_staff, v_phone, v_role from profiles where id = a.staff_id;
    v_task := initcap(replace(a.task, '_', ' '));
    v_backup := a.role = 'backup' or a.backup_for is not null;
    select * into c from cases where id = a.case_id;
    v_from := coalesce(a.eta, c.booked_slot, a.window_start);
  elsif p_kind = 'deployment' then
    select * into d from partner_deployments where id = p_id for update;
    if not found then return jsonb_build_object('skip', 'not_found'); end if;
    if d.security_mail_sent_at is not null then return jsonb_build_object('skip', 'sent'); end if;
    if d.resource_type <> 'staff' or d.status not in ('scheduled', 'dispatched') then return jsonb_build_object('skip', 'closed'); end if;
    if d.security_mail_claimed_at > now() - interval '2 minutes' then return jsonb_build_object('skip', 'sending'); end if;
    select coalesce(nullif(trim(d.assigned_person_name), ''), pr.full_name),
           coalesce(nullif(trim(d.assigned_person_phone), ''), pr.phone),
           coalesce(nullif(trim(d.assigned_person_role), ''), initcap(replace(pr.role::text, '_', ' ')))
      into v_staff, v_phone, v_role
      from (select 1) one left join profiles pr on pr.id = d.assigned_staff_id;
    if v_staff is null then return jsonb_build_object('skip', 'no_person'); end if;
    update partner_deployments set security_mail_claimed_at = now(), security_mail_attempts = security_mail_attempts + 1 where id = d.id;
    select * into c from cases where id = d.case_id;
    select pv.name into v_vendor from case_referrals r join providers pv on pv.id = r.provider_id where r.id = d.referral_id;
    select s.name into v_service from case_items ci join services s on s.id = ci.service_id where ci.id = d.case_item_id;
    v_task := coalesce(v_service, 'Staff');
    v_item := d.case_item_id;
    v_from := coalesce(d.scheduled_at, c.booked_slot);
    v_until := d.scheduled_end;
    v_start := d.assigned_person_start;
  else
    raise exception 'Unknown security mail kind %', p_kind;
  end if;

  select * into p from patients where id = c.patient_id;
  select coalesce(nullif(trim(w.brand_name), ''), 'Hinduja Care@Home') into v_brand from workspaces w where w.id = c.workspace_id;
  -- the hospital: the service line's hospital location, else the hospital typed on the case
  select h.branch || ' · ' || h.building, coalesce(nullif(trim(ci.pickup_ward), ''), h.floor || ' · ' || h.ward), ci.pickup_room, ci.pickup_bed
    into v_hosp, v_ward, v_room, v_bed
    from case_items ci join hospital_locations h on h.id = ci.pickup_hospital_location_id
   where ci.case_id = c.id and (v_item is null or ci.id = v_item)
   order by (ci.id = v_item) desc nulls last limit 1;
  if v_hosp is null then
    v_hosp := nullif(concat_ws(' · ', nullif(trim(c.hospital_name), ''), nullif(trim(c.hospital_building), ''), nullif(trim(c.hospital_block), '')), '');
    v_ward := nullif(concat_ws(' · ', nullif(trim(c.hospital_floor), ''), nullif(trim(c.hospital_ward), '')), '');
    v_room := nullif(trim(c.hospital_room), '');
    v_bed := nullif(trim(c.hospital_bed), '');
  end if;

  v_to := security_mail_recipients(c.id, v_item);
  if coalesce(array_length(v_to, 1), 0) = 0 then
    -- nothing to send to: one failed log row, no retries (a resend after the address is set tries again)
    insert into security_mail_log(workspace_id, case_id, deployment_id, assignment_id, to_address, subject, body, status, error)
    values (c.workspace_id, c.id, d.id, a.id, 'none', 'Security clearance mail not sent', 'No security desk e-mail is set.', 'failed',
            'No security desk e-mail set (Settings > Workspace > Security desk e-mail)');
    if p_kind = 'assignment' then update assignments set security_mail_attempts = 3 where id = a.id;
    else update partner_deployments set security_mail_attempts = 3 where id = d.id; end if;
    return jsonb_build_object('skip', 'no_recipient');
  end if;

  return jsonb_build_object(
    'kind', p_kind, 'id', p_id, 'case_id', c.id, 'workspace_id', c.workspace_id, 'to', to_jsonb(v_to), 'brand', v_brand,
    'staff_name', v_staff, 'staff_phone', v_phone, 'staff_role', v_role, 'task', v_task, 'backup', v_backup, 'vendor', v_vendor,
    'from', v_from, 'until', v_until, 'start_date', v_start,
    'case_no', c.case_no, 'patient_name', p.full_name, 'uhid', nullif(trim(p.mrn), ''), 'age', p.age, 'gender', p.gender,
    'branch', c.branch, 'address', nullif(concat_ws(', ', nullif(trim(c.address), ''), nullif(trim(c.pincode), '')), ''),
    'hospital', v_hosp, 'ward', v_ward, 'room', v_room, 'bed', v_bed,
    'services', (select string_agg(s.name, ', ' order by ci.created_at) from case_items ci join services s on s.id = ci.service_id where ci.case_id = c.id));
end $$;

-- Records the outcome of one security mail (system only). p_error null = sent.
create or replace function security_mail_done(p_kind text, p_id uuid, p_to text, p_subject text, p_body text, p_error text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_case uuid; v_ws uuid; v_staff text;
begin
  if not is_service() then raise exception 'Not allowed'; end if;
  if p_kind = 'assignment' then
    select a.case_id, a.workspace_id, pr.full_name into v_case, v_ws, v_staff from assignments a join profiles pr on pr.id = a.staff_id where a.id = p_id;
  else
    select d.case_id, d.workspace_id, coalesce(nullif(trim(d.assigned_person_name), ''), pr.full_name) into v_case, v_ws, v_staff
      from partner_deployments d left join profiles pr on pr.id = d.assigned_staff_id where d.id = p_id;
  end if;
  if v_case is null then return; end if;
  insert into security_mail_log(workspace_id, case_id, deployment_id, assignment_id, to_address, subject, body, status, error)
  values (v_ws, v_case, case when p_kind = 'deployment' then p_id end, case when p_kind = 'assignment' then p_id end,
          coalesce(nullif(p_to, ''), 'none'), p_subject, p_body, case when p_error is null then 'sent' else 'failed' end, p_error);
  if p_error is null then
    if p_kind = 'assignment' then
      update assignments set security_mail_sent_at = now(), security_mail_to = p_to, security_mail_claimed_at = null where id = p_id;
    else
      update partner_deployments set security_mail_sent_at = now(), security_mail_to = p_to, security_mail_claimed_at = null where id = p_id;
    end if;
    perform log_interaction(v_case, 'email', 'outbound', 'Security clearance mail sent for ' || coalesce(v_staff, 'field staff') || ' to ' || p_to, p_body);
  else
    if p_kind = 'assignment' then update assignments set security_mail_claimed_at = null where id = p_id;
    else update partner_deployments set security_mail_claimed_at = null where id = p_id; end if;
  end if;
end $$;

-- A different person on a vendor job (or an assignment) needs a fresh clearance mail.
create or replace function trg_security_mail_person_changed() returns trigger
language plpgsql as $$
begin
  if tg_table_name = 'partner_deployments' then
    if (new.assigned_person_name, new.assigned_person_phone, new.assigned_staff_id)
       is distinct from (old.assigned_person_name, old.assigned_person_phone, old.assigned_staff_id) then
      new.security_mail_sent_at := null; new.security_mail_to := null; new.security_mail_attempts := 0; new.security_mail_claimed_at := null;
    end if;
  elsif new.staff_id is distinct from old.staff_id then
    new.security_mail_sent_at := null; new.security_mail_to := null; new.security_mail_attempts := 0; new.security_mail_claimed_at := null;
  end if;
  return new;
end $$;
drop trigger if exists security_mail_person_changed on partner_deployments;
create trigger security_mail_person_changed before update of assigned_person_name, assigned_person_phone, assigned_staff_id on partner_deployments
  for each row execute function trg_security_mail_person_changed();
drop trigger if exists security_mail_person_changed on assignments;
create trigger security_mail_person_changed before update of staff_id on assignments
  for each row execute function trg_security_mail_person_changed();

-- "Send security mail again" on the case screen (SecondMedic field staff).
create or replace function resend_field_staff_security_mail(p_assignment uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare a assignments;
begin
  if not has_role('agent', 'coordinator', 'dispatcher', 'supervisor') then raise exception 'Not allowed for your role'; end if;
  select * into a from assignments where id = p_assignment and workspace_id = me_ws() for update;
  if not found or not can_see_case(a.case_id) then raise exception 'Assignment not found'; end if;
  if a.status not in ('assigned', 'en_route') then raise exception 'The visit is already under way or closed'; end if;
  update assignments set security_mail_sent_at = null, security_mail_to = null, security_mail_attempts = 0, security_mail_claimed_at = null where id = a.id;
  return jsonb_build_object('ok', true, 'assignment_id', a.id);
end $$;

-- vendor jobs: any staff job with a named person (was hospital-pickup lines only)
create or replace function resend_security_mail(p_deployment uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare d partner_deployments;
begin
  if not has_role('agent', 'coordinator', 'dispatcher', 'supervisor') then raise exception 'Not allowed for your role'; end if;
  select * into d from partner_deployments where id = p_deployment and workspace_id = me_ws() for update;
  if not found or not can_see_case(d.case_id) then raise exception 'Deployment not found'; end if;
  if d.resource_type <> 'staff' then raise exception 'Only staff jobs get a security mail'; end if;
  if d.status not in ('scheduled', 'dispatched') then raise exception 'The job is already at the patient or closed'; end if;
  update partner_deployments set security_mail_sent_at = null, security_mail_to = null, security_mail_attempts = 0, security_mail_claimed_at = null, updated_at = now()
   where id = d.id;
  return jsonb_build_object('ok', true, 'deployment_id', d.id, 'case_id', d.case_id);
end $$;

revoke all on function security_mail_recipients(uuid, uuid) from public;
revoke all on function security_mail_due(int) from public;
revoke all on function security_mail_claim(text, uuid) from public;
revoke all on function security_mail_done(text, uuid, text, text, text, text) from public;
revoke all on function resend_field_staff_security_mail(uuid) from public;
revoke all on function resend_security_mail(uuid) from public;
grant execute on function resend_field_staff_security_mail(uuid) to caredesk_app;
grant execute on function resend_security_mail(uuid) to caredesk_app;

select public.track_changes();
