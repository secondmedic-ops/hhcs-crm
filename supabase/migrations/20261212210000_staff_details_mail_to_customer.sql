-- Staff details e-mailed to the customer when field staff are chosen (user, 12 Dec 2026).
-- The same moments as the security clearance mail (20261212190000_field_staff_security_mail):
--   * SecondMedic field staff: assign_staff / reassign_staff / backup (a new `assignments` row, status assigned / en_route);
--   * a vendor staff job (`partner_deployments`, resource_type staff, status scheduled / dispatched) once it names a
--     person (assigned_person_name or assigned_staff_id); each part of a day-wise split is its own person and mail.
-- The customer gets the person's name, mobile, role, duty and visit / duty time, from the CareDesk mailbox
-- (Settings > E-mail), to the patient's e-mail address (the one the quote goes to; kept only on the timeline entry, not on the
-- job row, which vendor logins read). A changed person sends a fresh mail.
-- No e-mail address on the patient = one timeline note, no retries (adding the address later and changing nothing else
-- does not send it). The Worker sends after any request that changed assignments / partner_deployments and in the
-- minute cron (cron_minute returns the due list as 'staff_details_mail'); up to 3 tries within a day.

-- People chosen before this change are not mailed: existing rows start at 3 tries (a constant default, so no row is
-- rewritten and no trigger runs), new rows at 0; a later change of person resets it (trigger below).
alter table assignments
  add column if not exists customer_mail_sent_at timestamptz,
  add column if not exists customer_mail_attempts int not null default 3,
  add column if not exists customer_mail_claimed_at timestamptz;
alter table assignments alter column customer_mail_attempts set default 0;
alter table partner_deployments
  add column if not exists customer_mail_sent_at timestamptz,
  add column if not exists customer_mail_attempts int not null default 3,
  add column if not exists customer_mail_claimed_at timestamptz;
alter table partner_deployments alter column customer_mail_attempts set default 0;

-- Chosen people whose details the customer has not been sent yet (system only; the minute cron and after a request).
create or replace function staff_details_mail_due(p_limit int default 10) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not is_service() then raise exception 'Not allowed'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('kind', x.kind, 'id', x.id)) from (
    select 'assignment' as kind, a.id, a.assigned_at as at
      from assignments a
     where a.customer_mail_sent_at is null and a.customer_mail_attempts < 3
       and a.status in ('assigned', 'en_route') and a.assigned_at > now() - interval '1 day'
       and (a.customer_mail_claimed_at is null or a.customer_mail_claimed_at < now() - interval '2 minutes')
    union all
    select 'deployment', d.id, d.updated_at
      from partner_deployments d
     where d.customer_mail_sent_at is null and d.customer_mail_attempts < 3
       and d.resource_type = 'staff' and d.status in ('scheduled', 'dispatched')
       and (nullif(trim(d.assigned_person_name), '') is not null or d.assigned_staff_id is not null)
       and d.updated_at > now() - interval '1 day'
       and (d.customer_mail_claimed_at is null or d.customer_mail_claimed_at < now() - interval '2 minutes')
     order by at
     limit greatest(1, least(coalesce(p_limit, 10), 50))) x), '[]'::jsonb);
end $$;

-- Takes one chosen person for sending and returns what the customer mail says, or {skip: reason}.
create or replace function staff_details_mail_claim(p_kind text, p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  a assignments; d partner_deployments; c cases; p patients; w workspaces;
  v_to text; v_staff text; v_phone text; v_role text; v_task text; v_backup boolean := false;
  v_from timestamptz; v_until timestamptz; v_start date;
begin
  if not is_service() then raise exception 'Not allowed'; end if;
  if p_kind = 'assignment' then
    select * into a from assignments where id = p_id for update;
    if not found then return jsonb_build_object('skip', 'not_found'); end if;
    if a.customer_mail_sent_at is not null then return jsonb_build_object('skip', 'sent'); end if;
    if a.status not in ('assigned', 'en_route') then return jsonb_build_object('skip', 'closed'); end if;
    if a.customer_mail_claimed_at > now() - interval '2 minutes' then return jsonb_build_object('skip', 'sending'); end if;
    select full_name, phone, initcap(replace(role::text, '_', ' ')) into v_staff, v_phone, v_role from profiles where id = a.staff_id;
    v_task := initcap(replace(a.task, '_', ' '));
    v_backup := a.role = 'backup' or a.backup_for is not null;
    select * into c from cases where id = a.case_id;
    v_from := coalesce(a.eta, c.booked_slot, a.window_start);
  elsif p_kind = 'deployment' then
    select * into d from partner_deployments where id = p_id for update;
    if not found then return jsonb_build_object('skip', 'not_found'); end if;
    if d.customer_mail_sent_at is not null then return jsonb_build_object('skip', 'sent'); end if;
    if d.resource_type <> 'staff' or d.status not in ('scheduled', 'dispatched') then return jsonb_build_object('skip', 'closed'); end if;
    if d.customer_mail_claimed_at > now() - interval '2 minutes' then return jsonb_build_object('skip', 'sending'); end if;
    select coalesce(nullif(trim(d.assigned_person_name), ''), pr.full_name),
           coalesce(nullif(trim(d.assigned_person_phone), ''), pr.phone),
           coalesce(nullif(trim(d.assigned_person_role), ''), initcap(replace(pr.role::text, '_', ' ')))
      into v_staff, v_phone, v_role
      from (select 1) one left join profiles pr on pr.id = d.assigned_staff_id;
    if v_staff is null then return jsonb_build_object('skip', 'no_person'); end if;
    select * into c from cases where id = d.case_id;
    select s.name into v_task from case_items ci join services s on s.id = ci.service_id where ci.id = d.case_item_id;
    v_from := coalesce(d.scheduled_at, c.booked_slot);
    v_until := d.scheduled_end;
    v_start := d.assigned_person_start;
  else
    raise exception 'Unknown staff details mail kind %', p_kind;
  end if;

  select * into p from patients where id = c.patient_id;
  select * into w from workspaces where id = c.workspace_id;
  v_to := lower(trim(p.email));
  if v_to is null or v_to !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$' then
    -- nowhere to send: one timeline note, no retries
    if p_kind = 'assignment' then update assignments set customer_mail_attempts = 3 where id = a.id;
    else update partner_deployments set customer_mail_attempts = 3 where id = d.id; end if;
    perform log_interaction(c.id, 'system', 'internal',
      'Staff details not e-mailed to the customer for ' || coalesce(v_staff, 'field staff') || ': the patient has no e-mail address');
    return jsonb_build_object('skip', 'no_recipient');
  end if;

  if p_kind = 'assignment' then
    update assignments set customer_mail_claimed_at = now(), customer_mail_attempts = customer_mail_attempts + 1 where id = a.id;
  else
    update partner_deployments set customer_mail_claimed_at = now(), customer_mail_attempts = customer_mail_attempts + 1 where id = d.id;
  end if;

  return jsonb_build_object(
    'kind', p_kind, 'id', p_id, 'case_id', c.id, 'to', v_to,
    'brand', coalesce(nullif(trim(w.brand_name), ''), 'Hinduja Care@Home'),
    'support_number', nullif(trim(w.support_number), ''), 'support_email', nullif(trim(w.support_email), ''),
    'customer_name', coalesce(nullif(trim(c.caller_name), ''), p.full_name), 'patient_name', p.full_name, 'case_no', c.case_no,
    'staff_name', v_staff, 'staff_phone', v_phone, 'staff_role', v_role, 'task', v_task, 'backup', v_backup,
    'from', v_from, 'until', v_until, 'start_date', v_start);
end $$;

-- Records the outcome of one customer mail (system only). p_error null = sent.
create or replace function staff_details_mail_done(p_kind text, p_id uuid, p_to text, p_subject text, p_body text, p_error text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_case uuid; v_staff text;
begin
  if not is_service() then raise exception 'Not allowed'; end if;
  if p_kind = 'assignment' then
    select a.case_id, pr.full_name into v_case, v_staff from assignments a join profiles pr on pr.id = a.staff_id where a.id = p_id;
  else
    select d.case_id, coalesce(nullif(trim(d.assigned_person_name), ''), pr.full_name) into v_case, v_staff
      from partner_deployments d left join profiles pr on pr.id = d.assigned_staff_id where d.id = p_id;
  end if;
  if v_case is null then return; end if;
  if p_error is null then
    if p_kind = 'assignment' then
      update assignments set customer_mail_sent_at = now(), customer_mail_claimed_at = null where id = p_id;
    else
      update partner_deployments set customer_mail_sent_at = now(), customer_mail_claimed_at = null where id = p_id;
    end if;
    perform log_interaction(v_case, 'email', 'outbound', 'Staff details of ' || coalesce(v_staff, 'field staff') || ' e-mailed to the customer (' || p_to || ')',
      p_body, null, jsonb_build_object('subject', p_subject, 'to', p_to));
  else
    if p_kind = 'assignment' then update assignments set customer_mail_claimed_at = null where id = p_id;
    else update partner_deployments set customer_mail_claimed_at = null where id = p_id; end if;
  end if;
end $$;

-- A different person on a vendor job (or an assignment) means the customer gets the new person's details.
create or replace function trg_customer_mail_person_changed() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_table_name = 'partner_deployments' then
    if (new.assigned_person_name, new.assigned_person_phone, new.assigned_staff_id)
       is distinct from (old.assigned_person_name, old.assigned_person_phone, old.assigned_staff_id) then
      new.customer_mail_sent_at := null; new.customer_mail_attempts := 0; new.customer_mail_claimed_at := null;
    end if;
  elsif new.staff_id is distinct from old.staff_id then
    new.customer_mail_sent_at := null; new.customer_mail_attempts := 0; new.customer_mail_claimed_at := null;
  end if;
  return new;
end $$;
drop trigger if exists customer_mail_person_changed on partner_deployments;
create trigger customer_mail_person_changed before update of assigned_person_name, assigned_person_phone, assigned_staff_id on partner_deployments
  for each row execute function trg_customer_mail_person_changed();
drop trigger if exists customer_mail_person_changed on assignments;
create trigger customer_mail_person_changed before update of staff_id on assignments
  for each row execute function trg_customer_mail_person_changed();

-- As 20261212200000_security_mail_in_cron_minute, plus the customer staff-details mails that are due.
create or replace function public.cron_minute(p_autodial boolean, p_feedback_email boolean) returns jsonb
language plpgsql set search_path = public, extensions, pg_temp as $$
declare v_out jsonb := '{}'::jsonb; v_err jsonb := '{}'::jsonb;
begin
  if not is_service() then raise exception 'System only'; end if;
  begin v_out := v_out || jsonb_build_object('swept', sweep_missed_callbacks());
  exception when others then v_err := v_err || jsonb_build_object('sweep', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('silence', webhook_silence_check());
  exception when others then v_err := v_err || jsonb_build_object('silence', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('sla', sla_scan());
  exception when others then v_err := v_err || jsonb_build_object('sla', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('prices', activate_due_prices());
  exception when others then v_err := v_err || jsonb_build_object('prices', sqlerrm); end;
  if p_autodial then
    begin v_out := v_out || jsonb_build_object('claims', coalesce(autodial_claim(), '[]'::jsonb));
    exception when others then v_err := v_err || jsonb_build_object('autodial', sqlerrm); end;
  end if;
  begin
    with s as (update calls set status = case when direction = 'inbound' then 'missed' else 'failed' end,
        ended_at = now(), raw = coalesce(raw, '{}'::jsonb) || '{"sweep":"stale_ringing_expired"}'::jsonb
      where status = 'ringing' and started_at < now() - interval '2 minutes' returning 1)
    select v_out || jsonb_build_object('stale_calls', count(*)) into v_out from s;
  exception when others then v_err := v_err || jsonb_build_object('stale_calls', sqlerrm); end;
  if p_feedback_email then
    begin v_out := v_out || jsonb_build_object('feedback_email', feedback_email_claim());
    exception when others then v_err := v_err || jsonb_build_object('feedback_email', 'Feedback claim failed'); end;
  end if;
  begin v_out := v_out || jsonb_build_object('patient_followup', case when patient_followup_hours() then patient_followup_claim() end);
  exception when others then v_err := v_err || jsonb_build_object('patient_followup', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('service_end', case when patient_followup_hours() then service_end_scan() end);
  exception when others then v_err := v_err || jsonb_build_object('service_end', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('renewal', case when patient_followup_hours() then service_renewal_scan() end);
  exception when others then v_err := v_err || jsonb_build_object('renewal', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('late_arrival', late_arrival_scan());
  exception when others then v_err := v_err || jsonb_build_object('late_arrival', sqlerrm); end;
  begin v_out := v_out || jsonb_build_object('equipment_escalation', equipment_escalation_scan());
  exception when others then v_err := v_err || jsonb_build_object('equipment_escalation', sqlerrm); end;
  -- security clearance mails due (field_staff_security_mail): the Worker sends them without opening another transaction
  begin v_out := v_out || jsonb_build_object('security_mail', security_mail_due(10));
  exception when others then v_err := v_err || jsonb_build_object('security_mail', sqlerrm); end;
  -- staff details for the customer (staff_details_mail_to_customer), the same way
  begin v_out := v_out || jsonb_build_object('staff_details_mail', staff_details_mail_due(10));
  exception when others then v_err := v_err || jsonb_build_object('staff_details_mail', sqlerrm); end;
  return v_out || jsonb_build_object('claims', coalesce(v_out -> 'claims', '[]'::jsonb), 'errors', v_err);
end $$;

revoke all on function staff_details_mail_due(int) from public;
revoke all on function staff_details_mail_claim(text, uuid) from public;
revoke all on function staff_details_mail_done(text, uuid, text, text, text, text) from public;
revoke all on function public.cron_minute(boolean, boolean) from public;

select public.track_changes();
