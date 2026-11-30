-- Ensure BMM supervisor profile for Arvind Paul (Arvind.paul@secondmedic.com) exists
do $$
declare
  v_ws uuid;
  v_prov uuid;
begin
  select id into v_ws from workspaces where code = 'HHC' limit 1;
  if v_ws is not null then
    select id into v_prov from providers where workspace_id = v_ws and code = 'BMM' limit 1;
    if v_prov is not null then
      if exists (select 1 from profiles where workspace_id = v_ws and email = 'Arvind.paul@secondmedic.com') then
        update profiles set provider_id = v_prov, role = 'provider', active = true
        where workspace_id = v_ws and email = 'Arvind.paul@secondmedic.com';
      else
        insert into profiles (id, workspace_id, full_name, email, role, provider_id, active, on_duty)
        values (gen_random_uuid(), v_ws, 'Arvind Paul', 'Arvind.paul@secondmedic.com', 'provider', v_prov, true, true);
      end if;
    end if;
  end if;
end $$;

select public.track_changes();
