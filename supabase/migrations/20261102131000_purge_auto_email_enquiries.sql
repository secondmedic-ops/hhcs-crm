-- Migration: 20261102131000_purge_auto_email_enquiries.sql
-- Job 1: Purge auto-created email enquiries made from the test mailbox, preserving staff-created cases
-- Job 2: Email intake settings, inbound_emails intake columns, and email_intake_decide RPC

-- ============================================================================
-- 1. Job 1: Purge auto-created junk email enquiries
-- ============================================================================

do $$
declare
  v_t_count int;
  v_deleted_cases int := 0;
  v_deleted_emails int := 0;
  v_deleted_patients int := 0;
begin
  -- 1. Define target set T
  create temp table _target_cases on commit drop as
  select c.id, c.case_no, c.patient_id
  from cases c
  where c.source_channel = 'email'
    and c.created_by is null
    and c.stage = 'enquiry'
    and c.owner_id is null
    and not exists (select 1 from case_items where case_id = c.id)
    and not exists (select 1 from payments where case_id = c.id)
    and not exists (select 1 from calls where case_id = c.id)
    and not exists (select 1 from complaints where case_id = c.id)
    and not exists (select 1 from escalations where case_id = c.id)
    and not exists (select 1 from feedback_requests where case_id = c.id)
    and not exists (select 1 from partner_deployments where case_id = c.id)
    and not exists (select 1 from case_referrals where case_id = c.id);

  -- 2. Assertion: staff-created cases must NEVER be in T
  if exists (select 1 from _target_cases where case_no in ('HHC-261019-00001', 'HHC-261023-00001')) then
    raise exception 'Safety guard violated: staff-created case found in target purge set';
  end if;

  select count(*) into v_t_count from _target_cases;

  -- Safety guard: maximum 1200 rows
  if v_t_count > 1200 then
    raise exception 'Safety guard violated: target purge set has % rows (exceeds safety limit of 1200)', v_t_count;
  end if;

  if v_t_count > 0 then
    -- 3. Back up first: archive schema
    create schema if not exists archive;
    revoke all on schema archive from caredesk_app, public, anon, authenticated;

    create table if not exists archive.email_purge_20261102_cases as select * from cases where false;
    alter table archive.email_purge_20261102_cases enable row level security;
    comment on table archive.email_purge_20261102_cases is 'Temporary backup of purged auto-created email enquiries. Safe to drop after 30 days (DPDP).';

    create table if not exists archive.email_purge_20261102_inbound_emails as select * from inbound_emails where false;
    alter table archive.email_purge_20261102_inbound_emails enable row level security;
    comment on table archive.email_purge_20261102_inbound_emails is 'Temporary backup of inbound_emails of purged enquiries. Safe to drop after 30 days (DPDP).';

    create table if not exists archive.email_purge_20261102_interactions as select * from interactions where false;
    alter table archive.email_purge_20261102_interactions enable row level security;
    comment on table archive.email_purge_20261102_interactions is 'Temporary backup of interactions of purged enquiries. Safe to drop after 30 days (DPDP).';

    create table if not exists archive.email_purge_20261102_patients as select * from patients where false;
    alter table archive.email_purge_20261102_patients enable row level security;
    comment on table archive.email_purge_20261102_patients is 'Temporary backup of patients of purged enquiries. Safe to drop after 30 days (DPDP).';

    revoke all on all tables in schema archive from caredesk_app, public, anon, authenticated;

    -- Copy target cases, inbound_emails, interactions to archive
    insert into archive.email_purge_20261102_cases
    select c.* from cases c join _target_cases t on c.id = t.id;

    insert into archive.email_purge_20261102_inbound_emails
    select e.* from inbound_emails e join _target_cases t on e.case_id = t.id;

    insert into archive.email_purge_20261102_interactions
    select i.* from interactions i join _target_cases t on i.case_id = t.id;

    -- 4. Delete inbound_emails for cases in T
    delete from inbound_emails where case_id in (select id from _target_cases);
    get diagnostics v_deleted_emails = row_count;

    -- 5. Delete cases in T (cascades remove interactions, SLA timers, histories, etc.)
    delete from cases where id in (select id from _target_cases);
    get diagnostics v_deleted_cases = row_count;

    -- 6. Identify patients P who now have no remaining cases, calls, callbacks, complaints, feedback_requests or inbound_emails
    create temp table _target_patients on commit drop as
    select p.id
    from patients p
    where p.id in (select distinct patient_id from _target_cases where patient_id is not null)
      and not exists (select 1 from cases where patient_id = p.id)
      and not exists (select 1 from calls where patient_id = p.id)
      and not exists (select 1 from callbacks where patient_id = p.id)
      and not exists (select 1 from complaints where patient_id = p.id)
      and not exists (select 1 from feedback_requests where patient_id = p.id)
      and not exists (select 1 from inbound_emails where patient_id = p.id);

    insert into archive.email_purge_20261102_patients
    select p.* from patients p join _target_patients tp on p.id = tp.id;

    delete from patients where id in (select id from _target_patients);
    get diagnostics v_deleted_patients = row_count;

    raise notice 'Purged auto-created email enquiries: % cases, % inbound_emails, % patients',
      v_deleted_cases, v_deleted_emails, v_deleted_patients;
  else
    raise notice 'Purge auto-created email enquiries: 0 target cases found (no-op).';
  end if;
end $$;

-- ============================================================================
-- 2. Schema changes on inbound_emails (expand only)
-- ============================================================================

alter table inbound_emails add column if not exists intake_status text;
alter table inbound_emails add column if not exists intake_reason text;
alter table inbound_emails add column if not exists decided_by uuid references profiles(id);
alter table inbound_emails add column if not exists decided_at timestamptz;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'inbound_emails_intake_status_check') then
    alter table inbound_emails add constraint inbound_emails_intake_status_check
      check (intake_status in ('held', 'converted', 'discarded'));
  end if;
end $$;

-- ============================================================================
-- 3. Seed integration_settings for email_intake (default mode = 'off')
-- ============================================================================

insert into integration_settings (provider, settings)
values ('email_intake', jsonb_build_object(
  'mode', 'off',
  'mailbox', 'customer.support@secondmedic.com',
  'own_domains', jsonb_build_array('secondmedic.com'),
  'blocked_senders', '[]'::jsonb,
  'blocked_domains', jsonb_build_array(
    'sbigeneral.in', 'googlemail.com', 'justdial.com', 'microsoft.com',
    'tiktok.com', 'zoom.us', '10times.com', 'medprone.com',
    'indiahealth-exhibition.com', 'medboundtimes.com', 'makemytrip.com',
    'airindia.com', 'tataaig.com', 'trendmicro.com', 'alibaba.com',
    'foundit.ai', 'brandshield.com', 'redpoints.com', 'accounts.google.com',
    'getvisitapp.com', 'internationalsos.com'
  )
))
on conflict (provider) do nothing;

-- ============================================================================
-- 4. RPC email_intake_decide
-- ============================================================================

create or replace function email_intake_decide(p_email uuid, p_action text, p_block text default null)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_mail record;
  v_enq jsonb;
  v_case_id uuid;
  v_pat_id uuid;
  v_block_val text;
  v_domain text;
begin
  if not (has_role('agent', 'telecaller', 'coordinator', 'supervisor', 'admin') or has_role('administrator')) then
    raise exception 'Not allowed for your role';
  end if;

  select * into v_mail
  from inbound_emails
  where id = p_email and workspace_id = me_ws();

  if not found then
    raise exception 'Email not found';
  end if;

  if p_action = 'create' then
    if v_mail.intake_status is distinct from 'held' then
      raise exception 'Only held emails can be converted to an enquiry';
    end if;

    v_enq := create_enquiry(jsonb_build_object(
      'workspace_id', v_mail.workspace_id,
      'source_channel', 'email',
      'services_requested', substring(coalesce(v_mail.subject, '') || E'\n' || coalesce(v_mail.text_body, '') from 1 for 500),
      'patient', jsonb_build_object(
        'full_name', coalesce(v_mail.from_address, 'Email Sender'),
        'email', v_mail.from_address
      )
    ));

    v_case_id := (v_enq->>'case_id')::uuid;
    v_pat_id := (v_enq->>'patient_id')::uuid;

    update inbound_emails
    set case_id = v_case_id,
        patient_id = v_pat_id,
        intake_status = 'converted',
        decided_by = app_uid(),
        decided_at = now()
    where id = p_email;

    insert into interactions (workspace_id, case_id, patient_id, channel, direction, actor_label, summary, body, evidence)
    values (
      v_mail.workspace_id, v_case_id, v_pat_id, 'email', 'inbound',
      coalesce(v_mail.from_address, 'Email'),
      'Email: ' || coalesce(v_mail.subject, '(no subject)'),
      coalesce(v_mail.text_body, ''),
      'Held email converted to enquiry'
    );

    return jsonb_build_object('ok', true, 'action', 'create', 'case_id', v_case_id, 'patient_id', v_pat_id);

  elsif p_action = 'discard' then
    update inbound_emails
    set intake_status = 'discarded',
        decided_by = app_uid(),
        decided_at = now()
    where id = p_email;

    return jsonb_build_object('ok', true, 'action', 'discard');

  elsif p_action in ('block_sender', 'block_domain') then
    if p_action = 'block_sender' then
      v_block_val := lower(trim(coalesce(nullif(p_block, ''), v_mail.from_address)));
      if v_block_val is null or v_block_val = '' then
        raise exception 'No sender address to block';
      end if;

      insert into integration_settings (provider, settings, updated_at, updated_by)
      values ('email_intake', jsonb_build_object(
        'mode', 'off',
        'mailbox', 'customer.support@secondmedic.com',
        'own_domains', jsonb_build_array('secondmedic.com'),
        'blocked_senders', jsonb_build_array(v_block_val),
        'blocked_domains', '[]'::jsonb
      ), now(), app_uid())
      on conflict (provider) do update
      set settings = jsonb_set(
        integration_settings.settings,
        '{blocked_senders}',
        case when not (coalesce(integration_settings.settings->'blocked_senders', '[]'::jsonb) ? v_block_val)
             then coalesce(integration_settings.settings->'blocked_senders', '[]'::jsonb) || to_jsonb(v_block_val)
             else coalesce(integration_settings.settings->'blocked_senders', '[]'::jsonb) end
      ),
      updated_at = now(),
      updated_by = app_uid();

    else -- block_domain
      v_domain := lower(trim(coalesce(nullif(p_block, ''), split_part(v_mail.from_address, '@', 2))));
      if v_domain is null or v_domain = '' then
        raise exception 'No domain to block';
      end if;

      insert into integration_settings (provider, settings, updated_at, updated_by)
      values ('email_intake', jsonb_build_object(
        'mode', 'off',
        'mailbox', 'customer.support@secondmedic.com',
        'own_domains', jsonb_build_array('secondmedic.com'),
        'blocked_senders', '[]'::jsonb,
        'blocked_domains', jsonb_build_array(v_domain)
      ), now(), app_uid())
      on conflict (provider) do update
      set settings = jsonb_set(
        integration_settings.settings,
        '{blocked_domains}',
        case when not (coalesce(integration_settings.settings->'blocked_domains', '[]'::jsonb) ? v_domain)
             then coalesce(integration_settings.settings->'blocked_domains', '[]'::jsonb) || to_jsonb(v_domain)
             else coalesce(integration_settings.settings->'blocked_domains', '[]'::jsonb) end
      ),
      updated_at = now(),
      updated_by = app_uid();
    end if;

    update inbound_emails
    set intake_status = 'discarded',
        decided_by = app_uid(),
        decided_at = now()
    where id = p_email;

    return jsonb_build_object('ok', true, 'action', p_action, 'blocked', coalesce(v_block_val, v_domain));

  else
    raise exception 'Unknown action: %', p_action;
  end if;
end $$;

grant execute on function email_intake_decide(uuid, text, text) to caredesk_app;

-- ============================================================================
-- 5. RPC email_intake_settings_get & email_intake_settings_set (for Settings > Workspace)
-- ============================================================================

create or replace function email_intake_settings_get()
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_s jsonb;
begin
  if not (has_role('admin', 'supervisor', 'client_manager') or has_role('administrator')) then
    raise exception 'Not allowed for your role';
  end if;

  select settings into v_s
  from integration_settings
  where provider = 'email_intake';

  return coalesce(v_s, jsonb_build_object(
    'mode', 'off',
    'mailbox', 'customer.support@secondmedic.com',
    'own_domains', jsonb_build_array('secondmedic.com'),
    'blocked_senders', '[]'::jsonb,
    'blocked_domains', '[]'::jsonb
  ));
end $$;

create or replace function email_intake_settings_set(p_settings jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_mode text;
  v_mailbox text;
begin
  if not (has_role('admin') or has_role('administrator')) then
    raise exception 'Not allowed for your role';
  end if;

  v_mode := p_settings->>'mode';
  if v_mode not in ('off', 'attach_only', 'on') then
    raise exception 'Invalid intake mode: %', v_mode;
  end if;

  v_mailbox := trim(coalesce(p_settings->>'mailbox', ''));
  if v_mailbox = '' then
    raise exception 'Mailbox address cannot be empty';
  end if;

  insert into integration_settings(provider, settings, updated_at, updated_by)
  values ('email_intake', p_settings, now(), app_uid())
  on conflict (provider) do update
  set settings = p_settings,
      updated_at = now(),
      updated_by = app_uid();

  perform log_access('update', 'integration_settings', 'email_intake', p_settings);

  return jsonb_build_object('ok', true, 'settings', p_settings);
end $$;

grant execute on function email_intake_settings_get() to caredesk_app;
grant execute on function email_intake_settings_set(jsonb) to caredesk_app;
