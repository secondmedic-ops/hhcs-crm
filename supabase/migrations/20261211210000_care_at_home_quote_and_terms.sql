-- Quote and Terms, Care@Home (user decisions, 11 Dec 2026)
--   * The Terms PDF goes out with the patient's details filled in: terms_documents.fill_layout = where they go (found by
--     the browser at upload, src/lib/terms-layout.js; null = the file goes out as uploaded), quote_acceptances.fill_values
--     = the details, a snapshot taken by quote_terms_issue() (quote_terms_fields()) when the quote is sent.
--   * The service is called Care@Home everywhere a customer or user reads it (workspace, templates, messages, sender name).
--   * E-mail template T-12: new wording, acceptance only (no Reject).

alter table terms_documents add column if not exists fill_layout jsonb;
alter table quote_acceptances add column if not exists fill_values jsonb;

create or replace view v_terms_documents with (security_invoker = true) as
  select t.id, t.workspace_id, t.version, t.title, t.file_name, t.size_bytes, t.is_active, t.uploaded_by, t.uploaded_at,
         p.full_name as uploaded_by_name, t.fill_layout is not null as prefills
  from terms_documents t left join profiles p on p.id = t.uploaded_by;

-- The details written on the Terms form of one case. Internal: called by quote_terms_issue() only.
create or replace function quote_terms_fields(p_case uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c cases; p patients; w workspaces; v_diag text; v_rep text; v_rel text; v_rep_mobile text;
begin
  select * into c from cases where id = p_case;
  if not found then return '{}'::jsonb; end if;
  select * into p from patients where id = c.patient_id;
  select * into w from workspaces where id = c.workspace_id;

  -- the latest bedside assessment with a diagnosis, else the coordinator's
  select concat_ws('; ', nullif(trim(a.diagnosis->>'primary'), ''),
           nullif(array_to_string(array(select trim(x) from jsonb_array_elements_text(
             case when jsonb_typeof(a.diagnosis->'secondary') = 'array' then a.diagnosis->'secondary' else '[]'::jsonb end) x where trim(x) <> ''), '; '), ''))
    into v_diag
  from patient_assessments a
  where a.case_id = p_case and coalesce(trim(a.diagnosis->>'primary'), '') <> ''
  order by a.created_at desc limit 1;

  -- the family decision maker, else the caller when someone else called for the patient
  if coalesce(trim(c.decision_maker_name), '') <> '' then
    v_rep := trim(c.decision_maker_name);
    v_rel := coalesce(nullif(nullif(trim(c.decision_maker_relation), ''), 'other'), c.decision_maker_relation_other);
    v_rep_mobile := coalesce(nullif(trim(c.decision_maker_mobile), ''), c.caller_mobile);
  elsif coalesce(c.caller_relation, '') <> 'self' and coalesce(trim(c.caller_name), '') <> ''
    and lower(trim(c.caller_name)) is distinct from lower(trim(p.full_name)) then
    v_rep := trim(c.caller_name);
    v_rel := coalesce(nullif(nullif(trim(c.caller_relation), ''), 'other'), c.caller_relation_other);
    v_rep_mobile := c.caller_mobile;
  end if;

  return jsonb_strip_nulls(jsonb_build_object(
    'patient_name', nullif(trim(p.full_name), ''),
    'uhid', nullif(trim(p.mrn), ''),
    'age_gender', nullif(concat_ws(' / ', p.age || ' years',
      case upper(left(trim(p.gender), 1)) when 'M' then 'Male' when 'F' then 'Female' when 'O' then 'Other' end), ''),
    'diagnosis', coalesce(nullif(v_diag, ''), nullif(trim(c.assessment_diagnosis), '')),
    'address', nullif(concat_ws(', ', coalesce(nullif(trim(c.address), ''), nullif(trim(p.address), '')), nullif(trim(p.landmark), ''),
      nullif(trim(p.locality), ''), nullif(trim(p.city), ''), coalesce(nullif(trim(c.pincode), ''), nullif(trim(p.pincode), ''))), ''),
    'mobile', coalesce(nullif(trim(p.mobile), ''), c.caller_mobile),
    'representative', v_rep || coalesce(' (' || initcap(replace(nullif(trim(v_rel), ''), '_', ' ')) || ')', ''),
    'representative_contact', case when v_rep is not null then nullif(concat_ws(' / ', v_rep_mobile, nullif(trim(p.email), '')), '') end,
    'alternate_contact', nullif(trim(p.alt_mobile), ''),
    'doctor', nullif(trim(c.treating_doctor), ''),
    'hcs_phone', nullif(trim(w.support_number), ''),
    'hcs_email', nullif(trim(w.support_email), '')));
end $$;
revoke all on function quote_terms_fields(uuid) from public, caredesk_app;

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
  insert into quote_acceptances(workspace_id, case_id, token_hash, channel, terms_document_id, terms_version, quote_total, expires_at, sent_by, delivery_status, fill_values)
  values (c.workspace_id, p_case, p_hash, p_channel, t.id, t.version, c.total, v_exp, app_uid(), 'sending', quote_terms_fields(p_case))
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'expires_at', v_exp, 'terms_document_id', t.id, 'terms_version', t.version, 'terms_title', t.title,
    'case_no', c.case_no, 'total', c.total);
end $$;

-- The upload also takes the positions of the patient details. Kept as its own step after the existing upload function, so
-- that function (and its checks) stays as it is.
create or replace function upload_terms_document(p_title text, p_file_name text, p_content_b64 text, p_fill_layout jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r jsonb := upload_terms_document(p_title, p_file_name, p_content_b64);
begin
  if jsonb_typeof(p_fill_layout) = 'object' and length(p_fill_layout::text) < 50000 then
    update terms_documents set fill_layout = p_fill_layout where id = (r->>'id')::uuid;
  end if;
  return r;
end $$;
revoke all on function upload_terms_document(text, text, text, jsonb) from public;
grant execute on function upload_terms_document(text, text, text, jsonb) to caredesk_app;

-- the version in use today (Patient Consent & Service Agreement, 11 Dec 2026): found with the same src/lib/terms-layout.js
update terms_documents set fill_layout = '{"size":118993,"next":41,"prev":118011,"root":"1 0 R","id":"[<ADD72DAE40BA3DAC0752397D8D39FB43><ADD72DAE40BA3DAC0752397D8D39FB43>]","pages":{"4":"<</Contents 5 0 R /MediaBox[ 0 0 612 792]/Parent 2 0 R /Resources<</ExtGState<</G3 6 0 R /G8 7 0 R >>/Font<</F4 8 0 R /F5 13 0 R /F6 18 0 R /F7 23 0 R /F9 28 0 R >>/ProcSet[/PDF/Text/ImageB/ImageC/ImageI]>>/Tabs/S/Type/Page>>","35":"<</Contents 36 0 R /MediaBox[ 0 0 612 792]/Parent 2 0 R /Resources<</ExtGState<</G3 6 0 R /G8 7 0 R >>/Font<</F4 8 0 R /F5 13 0 R /F6 18 0 R /F7 23 0 R /F9 28 0 R >>/ProcSet[/PDF/Text/ImageB/ImageC/ImageI]>>/Tabs/S/Type/Page>>","37":"<</Contents 38 0 R /MediaBox[ 0 0 612 792]/Parent 2 0 R /Resources<</ExtGState<</G3 6 0 R /G8 7 0 R >>/Font<</F4 8 0 R /F5 13 0 R /F6 18 0 R /F7 23 0 R /F9 28 0 R >>/ProcSet[/PDF/Text/ImageB/ImageC/ImageI]>>/Tabs/S/Type/Page>>","39":"<</Contents 40 0 R /MediaBox[ 0 0 612 792]/Parent 2 0 R /Resources<</ExtGState<</G3 6 0 R /G8 7 0 R >>/Font<</F4 8 0 R /F5 13 0 R /F6 18 0 R /F7 23 0 R >>/ProcSet[/PDF/Text/ImageB/ImageC/ImageI]>>/Tabs/S/Type/Page>>"},"fields":[{"key":"patient_name","page":4,"x":275.8,"y":585.3,"w":276.3},{"key":"uhid","page":4,"x":275.8,"y":573.5,"w":276.3},{"key":"age_gender","page":4,"x":275.8,"y":561.6,"w":276.3},{"key":"diagnosis","page":4,"x":275.8,"y":549.8,"w":276.3},{"key":"address","page":4,"x":275.8,"y":537.9,"w":276.3},{"key":"mobile","page":4,"x":275.8,"y":526.1,"w":276.3},{"key":"representative","page":4,"x":275.8,"y":514.8,"w":276.3},{"key":"representative_contact","page":4,"x":275.8,"y":494.3,"w":276.3},{"key":"alternate_contact","page":4,"x":275.8,"y":482.5,"w":276.3},{"key":"doctor","page":4,"x":275.8,"y":470.6,"w":276.3},{"key":"doctor","page":35,"x":275.8,"y":488.4,"w":276.3},{"key":"representative","page":35,"x":275.8,"y":476.5,"w":276.3},{"key":"hcs_phone","page":37,"x":275.8,"y":326.9,"w":276.3},{"key":"hcs_email","page":37,"x":275.8,"y":315.1,"w":276.3},{"key":"patient_name","page":39,"x":275.8,"y":687.2,"w":276.3},{"key":"representative","page":39,"x":275.8,"y":664.1,"w":276.3}]}'::jsonb
where md5(content) = '732fae77efa8b3c6d96cbf1d84319c7a' and fill_layout is null;

-- ---------- Care@Home ----------
update terms_documents set title = regexp_replace(title, '\mhome[- ]?care\M', 'Care@Home', 'gi') where title ~* '\mhome[- ]?care\M';
update workspaces set name = 'Hinduja Care@Home', brand_name = 'Care@Home' where code = 'HHC';
-- e-mail addresses (homecare@...) keep their spelling
update templates set
  body = regexp_replace(regexp_replace(body, 'Hinduja Home ?Care( Services)?\M', 'Hinduja Care@Home', 'gi'), '\mhome[- ]?care\M(?!@)', 'Care@Home', 'gi'),
  title = regexp_replace(title, '\mhome[- ]?care\M', 'Care@Home', 'gi')
where body ~* '\mhome[- ]?care\M' or title ~* '\mhome[- ]?care\M';
update integration_settings set settings = jsonb_set(settings, '{from_name}', '"Hinduja Care@Home"')
where provider = 'smtp' and settings->>'from_name' ~* 'home ?care';

-- The quote e-mail (the services become a table in the e-mail itself)
update templates set body =
  'Dear {{patient_name}}' || chr(10) || chr(10)
  || 'Thank you for choosing {{brand}}.' || chr(10)
  || 'Reference: {{case_no}}' || chr(10)
  || 'Services:' || chr(10)
  || '{{services}}' || chr(10) || chr(10)
  || 'Amount: ₹{{subtotal}} Discount: ₹{{discount}}' || chr(10)
  || 'Total payable: ₹{{total}}' || chr(10) || chr(10)
  || 'Your quotation and our Care@Home Terms & Conditions are attached. Please read the Terms and confirm with the Acceptance.' || chr(10)
  || 'For help call {{support_number}}.'
where code = 'T-12' and kind = 'email';

do $$
declare f record;
begin
  for f in select oid, proname from pg_proc where pronamespace = 'public'::regnamespace
    and proname in ('render_template', 'enquiry_open_case', 'patient_followup_claim') loop
    execute replace(replace(replace(pg_get_functiondef(f.oid), 'Hinduja Home Care', 'Hinduja Care@Home'),
      'The homecare team', 'The Care@Home team'), 'Homecare Patient Coordinator', 'Care@Home Patient Coordinator');
  end loop;
end $$;

select public.track_changes();
