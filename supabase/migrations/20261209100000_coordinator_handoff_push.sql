-- Coordinator hand-off notice and mobile push (9 Dec 2026).
-- 1. A case that becomes pending with the coordinator (cases.pending_with = 'coordinator', set by refresh_case_step()
--    from case_step_of(), set_case_task() or any hand-off) notifies that coordinator at once: pending_with_user when it is
--    an active coordinator, else the case's coordinator_id, else every coordinator of the workspace (role notice). Nobody is told about a case they
--    passed to themself, and an explicit notice already written for that person and case in the same moment (send back,
--    reassign, new enquiry for review, service change) is not repeated.
-- 2. push_devices: the phones (Android app, Firebase Cloud Messaging) that receive a push for the user's notifications,
--    registered by the app after sign-in and removed on sign-out. Only the Worker's minute job and request path read
--    them (system), as notifications.pushed_at marks a notice that was handed to Firebase.

-- ---------- 1. coordinator hand-off notice ----------
create or replace function trg_case_pending_coordinator_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_to uuid;
  v_me uuid := coalesce(app_uid(), '00000000-0000-0000-0000-000000000000'::uuid);
  v_link text := '/cases/' || new.id;
begin
  if new.pending_with is distinct from 'coordinator' then return null; end if;
  if old.pending_with is not distinct from 'coordinator' and new.pending_with_user is not distinct from old.pending_with_user then
    return null;
  end if;
  if new.stage::text in ('closed', 'cancelled') then return null; end if;
  -- set_case_task() hands over without a user and keeps the previous holder's id (often the agent's): that id counts
  -- only when it is an active coordinator
  select p.id into v_to from profiles p
   where p.id = new.pending_with_user and p.active and p.role = 'coordinator';
  if v_to is null then
    select p.id into v_to from profiles p where p.id = new.coordinator_id and p.active;
  end if;
  if v_to = v_me then return null; end if;
  if v_to is not null then
    if exists (select 1 from notifications n where n.user_id = v_to and n.link = v_link and n.created_at >= now() - interval '2 minutes') then
      return null;
    end if;
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (new.workspace_id, v_to, 'case_handoff', 'Case passed to you · ' || new.case_no,
            'The case is now with you, the coordinator. Open it to continue.', v_link);
  else
    if exists (select 1 from notifications n where n.workspace_id = new.workspace_id and n.user_id is null
                 and n.role = 'coordinator' and n.link = v_link and n.created_at >= now() - interval '2 minutes') then
      return null;
    end if;
    insert into notifications(workspace_id, role, kind, title, body, link)
    values (new.workspace_id, 'coordinator', 'case_handoff', 'Case waiting for a coordinator · ' || new.case_no,
            'The case has no coordinator yet. Open it to take it.', v_link);
  end if;
  return null;
end $$;

drop trigger if exists case_pending_coordinator_notify on cases;
create trigger case_pending_coordinator_notify after update of pending_with, pending_with_user on cases
  for each row execute function trg_case_pending_coordinator_notify();

-- ---------- 2. mobile push ----------
alter table notifications add column if not exists pushed_at timestamptz;
create index if not exists idx_notifications_push_queue on notifications(created_at) where pushed_at is null;

create table if not exists push_devices (
  id           uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  user_id      uuid not null references profiles(id) on delete cascade,
  token        text not null unique check (length(token) between 20 and 4096),
  platform     text not null default 'android' check (platform in ('android', 'ios', 'web')),
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);
create index if not exists idx_push_devices_user on push_devices(user_id);

alter table push_devices enable row level security;
drop policy if exists push_devices_own on push_devices;
create policy push_devices_own on push_devices for select using (workspace_id = me_ws() and user_id = app_uid());
grant select on push_devices to caredesk_app;

select public.track_changes();

-- The app calls this after sign-in with the token Firebase gave the phone. A token moves to whoever signed in last on
-- that phone, so a shared phone never shows the previous user's notices.
create or replace function register_push_device(p_token text, p_platform text default 'android') returns void
language plpgsql security definer set search_path = public as $$
declare v_ws uuid;
begin
  if app_uid() is null then raise exception 'Please log in again'; end if;
  if p_token is null or length(trim(p_token)) < 20 or length(p_token) > 4096 then raise exception 'Invalid device token'; end if;
  if coalesce(p_platform, 'android') not in ('android', 'ios', 'web') then raise exception 'Invalid platform'; end if;
  select workspace_id into v_ws from profiles where id = app_uid() and active;
  if v_ws is null then raise exception 'Your login has no active CareDesk profile'; end if;
  insert into push_devices(workspace_id, user_id, token, platform)
  values (v_ws, app_uid(), trim(p_token), coalesce(p_platform, 'android'))
  on conflict (token) do update set workspace_id = excluded.workspace_id, user_id = excluded.user_id,
    platform = excluded.platform, last_seen_at = now();
end $$;

-- Sign-out: the phone stops receiving this user's notices.
create or replace function unregister_push_device(p_token text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if app_uid() is null then return; end if;
  delete from push_devices where token = trim(coalesce(p_token, '')) and user_id = app_uid();
end $$;
