-- Access log: stop recording logins.
-- The app logged a 'login' row every time a user's profile loaded (each page refresh / tab), which
-- filled the access log with low-value rows. log_access now ignores 'login' (so older cached copies
-- of the app that still send it write nothing), and the existing login rows are removed.

create or replace function log_access(p_action text, p_entity text default null, p_entity_id text default null, p_meta jsonb default '{}'::jsonb)
returns void language sql security definer set search_path = public as $$
  insert into access_log(workspace_id, user_id, action, entity, entity_id, meta)
  select me_ws(), app_uid(), p_action, p_entity, p_entity_id, p_meta
  where p_action is distinct from 'login'
$$;

delete from access_log where action = 'login';
