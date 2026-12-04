-- Quote and Terms & Conditions to the customer, with online Accept / Reject (user decision 4 Dec 2026)
--   * terms_documents: the Terms PDF, versioned; the platform admin / administrator uploads a new version
--     (upload_terms_document), the newest upload is the active one, older versions stay for audit.
--   * quote_acceptances: one single-use link per quote sent (only the SHA-256 of the token is stored, like the
--     feedback links), valid 24 hours (workspace setting quote_terms_expiry_hours), older pending links superseded.
--   * quote_terms_issue (agent, in the same transaction as send_quote), quote_terms_open / quote_terms_respond
--     (system only, the public /quote-response page). Accept = the same record_quote_response the agent's
--     "Yes, accepted" button runs (moves the case to Booking); Reject = "No, declined". If the case changed since
--     the quote went out, nothing moves: the answer is kept with needs_review and the agent decides.
--   * The case owner (only) gets a quote_response notification, shown as a popup.
--   * record_signoff accepts the system (the customer's own online acceptance is the sign-off, mode email/whatsapp).
--   * Template T-12 "Quote and Terms" (e-mail), the default for sending the quote and terms.

create table if not exists terms_documents (
  id           uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  version      int not null,
  title        text not null,
  file_name    text not null,
  size_bytes   int not null,
  content      bytea not null,
  mime_b64     text not null,  -- the same file as base64 in 76-character CRLF lines, ready for an e-mail attachment
  is_active    boolean not null default false,
  uploaded_by  uuid references profiles(id) on delete set null,
  uploaded_at  timestamptz not null default now(),
  unique (workspace_id, version)
);
create unique index if not exists terms_documents_one_active on terms_documents(workspace_id) where is_active;
alter table terms_documents enable row level security;
drop policy if exists terms_documents_read on terms_documents;
create policy terms_documents_read on terms_documents for select using (workspace_id = me_ws());

-- screens list the versions without the file itself
create or replace view v_terms_documents with (security_invoker = true) as
  select t.id, t.workspace_id, t.version, t.title, t.file_name, t.size_bytes, t.is_active, t.uploaded_by, t.uploaded_at,
         p.full_name as uploaded_by_name
  from terms_documents t left join profiles p on p.id = t.uploaded_by;

create table if not exists quote_acceptances (
  id                    uuid primary key default gen_random_uuid(),
  workspace_id          uuid not null references workspaces(id) on delete cascade,
  case_id               uuid not null references cases(id) on delete cascade,
  token_hash            text not null unique check (token_hash ~ '^[a-f0-9]{64}$'),
  channel               text not null check (channel in ('email','whatsapp')),
  terms_document_id     uuid references terms_documents(id) on delete set null,
  terms_version         int,
  quote_total           numeric(12,2) not null,
  status                text not null default 'pending' check (status in ('pending','accepted','rejected','superseded')),
  needs_review          boolean not null default false,
  review_reason         text,
  expires_at            timestamptz not null,
  sent_by               uuid references profiles(id) on delete set null,
  sent_at               timestamptz not null default now(),
  delivery_status       text,
  delivery_error        text,
  responded_at          timestamptz,
  accepted_by_name      text,
  accepted_relationship text,
  reject_reason         text,
  reject_note           text
);
create index if not exists quote_acceptances_case on quote_acceptances(case_id, sent_at desc);
alter table quote_acceptances enable row level security;
drop policy if exists quote_acceptances_read on quote_acceptances;
create policy quote_acceptances_read on quote_acceptances for select using (workspace_id = me_ws() and can_see_case(case_id));

-- screens never see the token hash
create or replace view v_quote_acceptances with (security_invoker = true) as
  select id, workspace_id, case_id, channel, terms_document_id, terms_version, quote_total, status, needs_review, review_reason,
         expires_at, expires_at <= now() as expired, sent_by, sent_at, delivery_status, delivery_error, responded_at,
         accepted_by_name, accepted_relationship, reject_reason, reject_note
  from quote_acceptances;

create or replace function quote_terms_expiry_hours(p_ws uuid) returns int
language sql stable security definer set search_path = public as $$
  select greatest(1, least(720, coalesce((select nullif(settings->>'quote_terms_expiry_hours', '')::int from workspaces where id = p_ws), 24)))
$$;

-- Platform admin / administrator: upload a new Terms version (PDF, base64), which becomes the active one.
create or replace function upload_terms_document(p_title text, p_file_name text, p_content_b64 text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_ws uuid := me_ws(); v_bytes bytea; v_ver int; v_id uuid;
begin
  if not has_role('admin', 'administrator') then raise exception 'Only the platform admin or an administrator can upload the Terms'; end if;
  if v_ws is null then raise exception 'Not allowed'; end if;
  if coalesce(trim(p_title), '') = '' or length(trim(p_title)) > 200 then raise exception 'Enter a title (200 characters at most)'; end if;
  if coalesce(trim(p_file_name), '') = '' or length(p_file_name) > 200 then raise exception 'File name is missing'; end if;
  begin
    v_bytes := decode(regexp_replace(coalesce(p_content_b64, ''), '\s', '', 'g'), 'base64');
  exception when others then raise exception 'The file could not be read';
  end;
  if length(v_bytes) < 8 or substring(v_bytes from 1 for 5) <> '\x255044462d'::bytea then raise exception 'Upload a PDF file'; end if;
  if length(v_bytes) > 5 * 1024 * 1024 then raise exception 'The PDF is larger than 5 MB'; end if;
  perform pg_advisory_xact_lock(hashtext('terms_documents:' || v_ws::text));
  select coalesce(max(version), 0) + 1 into v_ver from terms_documents where workspace_id = v_ws;
  update terms_documents set is_active = false where workspace_id = v_ws and is_active;
  insert into terms_documents(workspace_id, version, title, file_name, size_bytes, content, mime_b64, is_active, uploaded_by)
  values (v_ws, v_ver, trim(p_title), trim(p_file_name), length(v_bytes), v_bytes,
          replace(encode(v_bytes, 'base64'), chr(10), chr(13) || chr(10)), true, app_uid())
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'version', v_ver, 'size_bytes', length(v_bytes));
end $$;

-- Agent, right after send_quote in the same transaction: a new single-use link for this quote.
create or replace function quote_terms_issue(p_case uuid, p_hash text, p_channel text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c cases; t record; v_id uuid; v_exp timestamptz;
begin
  if not is_ops() then raise exception 'Not allowed for your role'; end if;
  if p_hash is null or p_hash !~ '^[a-f0-9]{64}$' then raise exception 'Invalid link'; end if;
  if p_channel not in ('email', 'whatsapp') then raise exception 'The quote and terms go by e-mail or WhatsApp'; end if;
  select * into c from cases where id = p_case for update;
  if not found or not can_see_case(p_case) then raise exception 'Case not found'; end if;
  if c.stage <> 'pricing' or c.quote_status <> 'sent' then raise exception 'Send the quote first'; end if;
  select id, version, title into t from terms_documents where workspace_id = c.workspace_id and is_active;
  if not found then raise exception 'No Terms & Conditions uploaded yet: ask the admin to upload them in Settings'; end if;
  update quote_acceptances set status = 'superseded' where case_id = p_case and status = 'pending';
  v_exp := now() + make_interval(hours => quote_terms_expiry_hours(c.workspace_id));
  insert into quote_acceptances(workspace_id, case_id, token_hash, channel, terms_document_id, terms_version, quote_total, expires_at, sent_by, delivery_status)
  values (c.workspace_id, p_case, p_hash, p_channel, t.id, t.version, c.total, v_exp, app_uid(), 'sending')
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'expires_at', v_exp, 'terms_document_id', t.id, 'terms_version', t.version, 'terms_title', t.title,
    'case_no', c.case_no, 'total', c.total);
end $$;

-- System (public page): what the customer sees behind a link. No patient name, address or phone number.
create or replace function quote_terms_open(p_hash text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r quote_acceptances; c cases; v_state text;
begin
  if not is_service() then raise exception 'Not allowed'; end if;
  select * into r from quote_acceptances where token_hash = p_hash;
  if not found then return jsonb_build_object('error', 'invalid'); end if;
  select * into c from cases where id = r.case_id;
  v_state := case when r.status in ('accepted', 'rejected') then r.status
                  when r.status = 'superseded' then 'superseded'
                  when r.expires_at <= now() then 'expired'
                  else 'pending' end;
  return jsonb_build_object(
    'state', v_state, 'case_no', c.case_no, 'expires_at', r.expires_at, 'responded_at', r.responded_at,
    'terms_document_id', r.terms_document_id, 'terms_version', r.terms_version,
    'terms_title', (select title from terms_documents where id = r.terms_document_id),
    'subtotal', c.subtotal, 'discount', c.discount_amount, 'tax', c.tax_amount, 'total', r.quote_total,
    'items', (select coalesce(jsonb_agg(jsonb_build_object('name', coalesce(s.name, 'Service'), 'qty', ci.qty, 'amount', ci.line_total) order by ci.created_at), '[]'::jsonb)
              from case_items ci left join services s on s.id = ci.service_id where ci.case_id = c.id and not ci.excluded));
end $$;

-- System (public page): the customer's answer. Returns {ok, status, needs_review} or {error}.
create or replace function quote_terms_respond(p_hash text, p_response text, p_name text, p_relationship text, p_reason text, p_note text)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare r quote_acceptances; c cases; v_review text; v_who uuid; v_note text; v_title text;
begin
  if not is_service() then raise exception 'Not allowed'; end if;
  if p_response not in ('accepted', 'rejected') then return jsonb_build_object('error', 'bad_request', 'message', 'Choose Accept or Reject'); end if;
  select * into r from quote_acceptances where token_hash = p_hash for update;
  if not found then return jsonb_build_object('error', 'invalid'); end if;
  if r.status in ('accepted', 'rejected') then return jsonb_build_object('error', 'answered', 'status', r.status); end if;
  if r.status = 'superseded' then return jsonb_build_object('error', 'superseded'); end if;
  if r.expires_at <= now() then return jsonb_build_object('error', 'expired'); end if;
  if p_response = 'accepted' then
    if length(coalesce(trim(p_name), '')) < 2 or length(trim(p_name)) > 120 then
      return jsonb_build_object('error', 'bad_request', 'message', 'Enter the full name of the person accepting');
    end if;
    if length(coalesce(trim(p_relationship), '')) < 2 or length(trim(p_relationship)) > 60 then
      return jsonb_build_object('error', 'bad_request', 'message', 'Enter your relationship to the patient (or Self)');
    end if;
  elsif coalesce(p_reason, '') not in ('price', 'timing', 'chose_other_provider', 'not_needed', 'other') then
    return jsonb_build_object('error', 'bad_request', 'message', 'Choose a reason');
  end if;

  select * into c from cases where id = r.case_id for update;
  if c.stage <> 'pricing' then v_review := 'The case is no longer in Pricing';
  elsif c.quote_status not in ('approved', 'sent') then v_review := 'The quote is ' || c.quote_status;
  elsif c.total is distinct from r.quote_total then v_review := 'The quote changed after it was sent';
  end if;

  if p_response = 'accepted' then
    v_note := 'Customer accepted the quotation and Terms v' || coalesce(r.terms_version::text, '?') || ' online · '
      || trim(p_name) || ' (' || trim(p_relationship) || ')';
  else
    v_note := 'Customer declined the quotation online' || coalesce(' · ' || nullif(trim(left(coalesce(p_note, ''), 500)), ''), '');
  end if;

  if v_review is null then
    begin
      if p_response = 'accepted' then
        if c.signoff_at is null then
          perform record_signoff(c.id, jsonb_build_object('signed_by', trim(p_name), 'mode', r.channel, 'note', v_note));
        end if;
        perform record_quote_response(c.id, 'accepted', null, v_note);
      else
        perform record_quote_response(c.id, 'declined', p_reason, v_note);
      end if;
    exception when others then
      v_review := sqlerrm;
    end;
  end if;

  update quote_acceptances set
    status = p_response, responded_at = now(), needs_review = v_review is not null, review_reason = v_review,
    accepted_by_name = case when p_response = 'accepted' then trim(p_name) end,
    accepted_relationship = case when p_response = 'accepted' then trim(p_relationship) end,
    reject_reason = case when p_response = 'rejected' then p_reason end,
    reject_note = case when p_response = 'rejected' then nullif(trim(left(coalesce(p_note, ''), 500)), '') end
  where id = r.id;

  if v_review is not null then
    perform log_interaction(c.id, 'system', 'inbound', v_note || ' · not applied: ' || v_review || ' (agent to review)');
  end if;

  -- popup for the case owner only (the agent handling the case)
  v_who := coalesce(c.owner_id, c.intake_agent_id);
  if v_who is not null then
    v_title := c.case_no || ': customer ' || case when p_response = 'accepted' then 'ACCEPTED' else 'REJECTED' end || ' the quote and terms';
    insert into notifications(workspace_id, user_id, kind, title, body, link)
    values (c.workspace_id, v_who, 'quote_response', v_title,
      case when v_review is not null then 'Needs your review: ' || v_review
           when p_response = 'accepted' then 'Case moved to Booking.'
           else 'Reason: ' || replace(p_reason, '_', ' ') end,
      '/cases/' || c.id);
  end if;
  return jsonb_build_object('ok', true, 'status', p_response, 'needs_review', v_review is not null);
end $$;

-- the customer's own online acceptance is the commercial sign-off (system call from quote_terms_respond)
do $$
declare
  d text;
  pat1 text := '  if not is_ops() then raise exception ''Not allowed for your role''; end if;';
  rep1 text := '  if not (is_ops() or is_service()) then raise exception ''Not allowed for your role''; end if;';
  pat2 text := '  if not found or not can_see_case(p_case) then raise exception ''Case not found''; end if;';
  rep2 text := '  if not found or not (is_service() or can_see_case(p_case)) then raise exception ''Case not found''; end if;';
begin
  d := replace(coalesce(pg_get_functiondef('public.record_signoff(uuid,jsonb)'::regprocedure), ''), chr(13)||chr(10), chr(10));
  if (length(d) - length(replace(d, pat1, ''))) / length(pat1) <> 1 then
    raise exception 'record_signoff: role check not found exactly once; patch not applied';
  end if;
  if (length(d) - length(replace(d, pat2, ''))) / length(pat2) <> 1 then
    raise exception 'record_signoff: case check not found exactly once; patch not applied';
  end if;
  execute replace(replace(d, pat1, rep1), pat2, rep2);
end $$;

revoke all on function quote_terms_expiry_hours(uuid) from public;
revoke all on function upload_terms_document(text, text, text) from public;
revoke all on function quote_terms_issue(uuid, text, text) from public;
revoke all on function quote_terms_open(text) from public;
revoke all on function quote_terms_respond(text, text, text, text, text, text) from public;
revoke all on function record_signoff(uuid, jsonb) from public;
grant execute on function quote_terms_expiry_hours(uuid) to caredesk_app;
grant execute on function upload_terms_document(text, text, text) to caredesk_app;
grant execute on function quote_terms_issue(uuid, text, text) to caredesk_app;
grant execute on function record_signoff(uuid, jsonb) to caredesk_app;
-- system only: the Worker calls these with asSystem, never as a signed-in user
revoke execute on function quote_terms_open(text) from caredesk_app;
revoke execute on function quote_terms_respond(text, text, text, text, text, text) from caredesk_app;
grant select on v_terms_documents, v_quote_acceptances to caredesk_app;

-- E-mail quote template (the default channel for the quote and terms)
insert into templates (workspace_id, code, title, kind, body, status, approved_at)
select w.id, 'T-12', 'Quote and Terms', 'email',
  'Dear {{caller_name}}, thank you for choosing {{brand}}.' || chr(10)
  || 'Reference: {{case_no}}' || chr(10)
  || 'Services: {{services}}' || chr(10)
  || 'Amount: ₹{{subtotal}}  Discount: ₹{{discount}}' || chr(10)
  || 'Total payable: ₹{{total}}' || chr(10) || chr(10)
  || 'Your quotation and our Homecare Terms & Conditions are attached. Please read the Terms and confirm with the Accept or Reject button below.' || chr(10)
  || 'For help call {{support_number}}.',
  'approved', now()
from workspaces w
where not exists (select 1 from templates t where t.workspace_id = w.id and t.code = 'T-12');

select public.track_changes();
