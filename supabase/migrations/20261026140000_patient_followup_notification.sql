-- =====================================================================
-- CareDesk CRM  |  Post-service Patient Follow-up Notification & Callback
-- Milestone: Service completion (cases.service_completed_at)
-- Timing: 3 days by default (workspaces.settings->>'patient_followup_days')
-- Channels:
--   1. Internal Care Coordinator follow-up callback task (callbacks table, reason='followup')
--   2. Automated recovery check-in communication (WhatsApp template T-11 / Email)
-- =====================================================================

-- 1. Schema extensions on cases
alter table cases add column if not exists patient_followup_due_at timestamptz;
alter table cases add column if not exists patient_followup_sent_at timestamptz;
alter table cases add column if not exists patient_followup_status text not null default 'na' check (patient_followup_status in ('na', 'pending', 'triggered', 'cancelled'));
alter table cases add column if not exists patient_followup_callback_id uuid references callbacks(id) on delete set null;

create index if not exists idx_cases_patient_followup_pending on cases (patient_followup_due_at) where patient_followup_status = 'pending';

-- 2. Extend v_cases view with patient_followup columns
do $$ declare v_def text; begin
  if not exists (select 1 from pg_attribute where attrelid = 'v_cases'::regclass and attname = 'patient_followup_status' and not attisdropped) then
    v_def := rtrim(trim(pg_get_viewdef('v_cases'::regclass, true)), ';');
    execute 'create or replace view v_cases with (security_invoker = true) as select previous.*, x.patient_followup_status, x.patient_followup_due_at, x.patient_followup_sent_at from ('
      || v_def || ') previous left join lateral (select c.patient_followup_status, c.patient_followup_due_at, c.patient_followup_sent_at from cases c where c.id = previous.id) x on true';
  end if;
end $$;

grant select on v_cases to caredesk_app;

-- 3. Communication Template T-11: Post-Service Patient Follow-up & Recovery Check
with w as (select id from workspaces where code = 'HHC')
insert into templates (workspace_id, code, title, kind, body, status, approved_at)
select w.id, 'T-11', 'Post-Service Patient Follow-up & Recovery Check', 'whatsapp',
  E'Namaste {{caller_name}}, we hope {{patient_name}} is recovering well following your recent Hinduja Home Care service (Case Ref: *{{case_no}}*).\nOur Care Coordinator will connect with you today to check on patient vitals and recovery. If you need any assistance, doctor OPD follow-up, or investigations, please call {{support_number}} or reply to this message.',
  'approved', now()
from w
on conflict (workspace_id, code, version) do update
set title = excluded.title, kind = excluded.kind, body = excluded.body, status = 'approved', approved_at = now();

-- 4. Scheduler helper function
create or replace function schedule_case_patient_followup(p_case uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  c cases;
  v_days int;
begin
  select * into c from cases where id = p_case;
  if c.id is null or c.service_completed_at is null or c.stage = 'cancelled' then
    return;
  end if;
  if c.patient_followup_status in ('pending', 'triggered') then
    return;
  end if;

  select coalesce((settings->>'patient_followup_days')::int, 3)
  into v_days
  from workspaces
  where id = c.workspace_id;

  if v_days is null or v_days <= 0 then v_days := 3; end if;

  update cases
  set patient_followup_due_at = c.service_completed_at + (v_days || ' days')::interval,
      patient_followup_status = 'pending'
  where id = c.id;
end $$;
revoke all on function schedule_case_patient_followup(uuid) from public, caredesk_app;

-- 5. Trigger on service completion & stage update
create or replace function case_patient_followup_completed() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_table_name = 'cases' then
    if new.stage = 'cancelled' and old.stage <> 'cancelled' then
      update cases set patient_followup_status = 'cancelled' where id = new.id and patient_followup_status = 'pending';
    elsif new.service_completed_at is not null then
      perform schedule_case_patient_followup(new.id);
    end if;
  else
    -- case_referrals
    perform schedule_case_patient_followup(new.case_id);
  end if;
  return new;
end $$;
revoke all on function case_patient_followup_completed() from public, caredesk_app;

drop trigger if exists case_patient_followup_trigger on cases;
create trigger case_patient_followup_trigger after update of service_completed_at, stage on cases for each row execute function case_patient_followup_completed();

drop trigger if exists referral_patient_followup_trigger on case_referrals;
create trigger referral_patient_followup_trigger after update of status on case_referrals for each row execute function case_patient_followup_completed();

-- 6. Claim function executed by cron_minute
create or replace function patient_followup_claim(p_case_id uuid default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_case record;
  p record;
  v_cb_id uuid;
  v_tpl_id uuid;
  v_text text;
  v_coord_id uuid;
begin
  if not (is_service() or is_ops()) then raise exception 'Not allowed'; end if;

  select * into v_case
  from cases
  where (p_case_id is null or id = p_case_id)
    and patient_followup_status = 'pending'
    and (p_case_id is not null or patient_followup_due_at <= now())
    and stage <> 'cancelled'
  order by patient_followup_due_at asc
  limit 1
  for update skip locked;

  if not found then return null; end if;

  select * into p from patients where id = v_case.patient_id;

  v_coord_id := coalesce(v_case.coordinator_id, v_case.owner_id);

  -- 1. Create coordinator callback task
  insert into callbacks (
    workspace_id,
    number,
    patient_id,
    reason,
    due_at,
    status,
    assigned_to,
    notes
  ) values (
    v_case.workspace_id,
    coalesce(v_case.caller_mobile, p.mobile),
    v_case.patient_id,
    'followup',
    now(),
    'pending',
    v_coord_id,
    '3-day post-service patient follow-up for Case ' || v_case.case_no || ' (' || coalesce(p.full_name, 'Patient') || ') · Check recovery and doctor OPD status'
  ) returning id into v_cb_id;

  -- 2. Render approved template T-11
  select id into v_tpl_id from templates
  where workspace_id = v_case.workspace_id and code = 'T-11' and status = 'approved'
  order by version desc limit 1;

  if v_tpl_id is not null then
    v_text := render_template(v_tpl_id, v_case.id);
  else
    v_text := 'Namaste ' || coalesce(v_case.caller_name, p.full_name, 'Patient') || ', we hope ' || coalesce(p.full_name, 'the patient') || ' is recovering well following your recent Hinduja Home Care service (Case Ref: ' || v_case.case_no || '). Our Care Coordinator will connect with you today to check on patient recovery and doctor OPD visits. For assistance call ' || coalesce((select support_number from workspaces where id = v_case.workspace_id), 'Hinduja Home Care') || '.';
  end if;

  -- 3. Log timeline interaction
  insert into interactions (
    workspace_id,
    case_id,
    patient_id,
    channel,
    direction,
    actor_id,
    actor_label,
    summary,
    body,
    template_id
  ) values (
    v_case.workspace_id,
    v_case.id,
    v_case.patient_id,
    'system',
    'internal',
    v_coord_id,
    'Follow-up Automation',
    'Post-service follow-up triggered · Coordinator callback assigned',
    v_text,
    v_tpl_id
  );

  -- 4. Update case status
  update cases set
    patient_followup_status = 'triggered',
    patient_followup_sent_at = now(),
    patient_followup_callback_id = v_cb_id
  where id = v_case.id;

  -- 5. Return payload for Worker outbound message dispatch
  return jsonb_build_object(
    'case_id', v_case.id,
    'case_no', v_case.case_no,
    'patient_id', v_case.patient_id,
    'patient_name', p.full_name,
    'caller_name', coalesce(v_case.caller_name, p.full_name),
    'mobile', coalesce(v_case.caller_mobile, p.mobile),
    'email', p.email,
    'callback_id', v_cb_id,
    'message_text', v_text,
    'workspace_id', v_case.workspace_id,
    'template_id', v_tpl_id
  );
end $$;
revoke all on function patient_followup_claim(uuid) from public, caredesk_app;

-- 7. On-demand manual trigger for coordinator / supervisor
create or replace function trigger_patient_followup(p_case uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c cases;
  v_res jsonb;
begin
  if not (is_ops() or is_service()) then raise exception 'Not allowed for your role'; end if;
  select * into c from cases where id = p_case for update;
  if not found then raise exception 'Case not found'; end if;
  if c.service_completed_at is null then
    raise exception 'Cannot trigger follow-up: Service has not been marked completed yet';
  end if;
  if c.patient_followup_status = 'triggered' then
    raise exception 'Patient follow-up has already been triggered for this case';
  end if;

  update cases set patient_followup_due_at = now(), patient_followup_status = 'pending' where id = p_case;
  v_res := patient_followup_claim(p_case);
  return coalesce(v_res, jsonb_build_object('ok', true));
end $$;
revoke all on function trigger_patient_followup(uuid) from public;
grant execute on function trigger_patient_followup(uuid) to caredesk_app;

-- 8. Incorporate into cron_minute(boolean, boolean)
create or replace function public.cron_minute(p_autodial boolean, p_feedback_email boolean) returns jsonb
language plpgsql as $$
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
  if p_feedback_email then
    begin v_out := v_out || jsonb_build_object('feedback_email', feedback_email_claim());
    exception when others then v_err := v_err || jsonb_build_object('feedback_email', 'Feedback claim failed'); end;
  end if;
  begin v_out := v_out || jsonb_build_object('patient_followup', patient_followup_claim());
  exception when others then v_err := v_err || jsonb_build_object('patient_followup', sqlerrm); end;
  return v_out || jsonb_build_object('claims', coalesce(v_out -> 'claims', '[]'::jsonb), 'errors', v_err);
end $$;
revoke all on function public.cron_minute(boolean,boolean) from public;

create or replace function public.cron_minute(p_autodial boolean default true) returns jsonb
language sql as $$ select public.cron_minute(p_autodial, false) $$;
revoke all on function public.cron_minute(boolean) from public;

select public.track_changes();
