-- v_case_handoffs was the only view without security_invoker: it ran with its owner's rights, so every role that may
-- read it (READ map: all staff, the platform admin, partners) saw every hand-off (case, staff names, note) of every
-- case and workspace, past the case_handoffs policy (own workspace, cases the login can see, no provider logins).
-- Like every other view, it now runs with the signed-in user's rights. Test: views-security-invoker.test.mjs.
alter view if exists public.v_case_handoffs set (security_invoker = true);
