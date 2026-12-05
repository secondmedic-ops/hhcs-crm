-- Ship 3: customer picks a fulfilment vendor per line on the public quote page.
-- The price the customer pays stays locked to the quotation that was sent; the choice only
-- records which vendor fulfils each line (vendor_id / vendor_offer_id) and the internal cost.
-- 1. trg_item_price(): honour app.customer_choice so a customer's vendor pick never re-prices a line.
--    (Based on the latest definition in 20261126200000_service_renewal, keeping app.renewing / app.price_refresh.)
-- 2. quote_terms_open(): return per-line vendor options (offer id + provider name + price) and the current choice.
-- 3. quote_terms_respond(): accept p_choices (array of {item_id, offer_id}) and apply them on acceptance.

-- 1. Price trigger with a customer-choice guard (keeps the quoted price, takes the vendor from NEW).
create or replace function trg_item_price() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  s record;
  c record;
  vo record;
  v_base_rental numeric;
  v_surcharge numeric;
  v_old_service_id uuid;
  v_old_vendor_offer_id uuid;
  v_old_vendor_id uuid;
  v_old_vendor_price numeric;
  v_old_vendor_variant text;
  v_old_vendor_chosen_at timestamptz;
  v_old_vendor_chosen_by uuid;
  v_old_unit_price numeric;
  v_old_service_code text;
  v_old_service_name text;
  v_old_category text;
  v_old_unit text;
  v_old_price_version int;
  v_old_price_tax_basis text;
  v_old_priced_at timestamptz;
  v_customer boolean := coalesce(current_setting('app.customer_choice', true), '') = 'on';
begin
  select * into c from cases where id = new.case_id;
  if c.stage not in ('enquiry','pricing')
     and not is_service()
     and coalesce(current_setting('app.vendor_select', true), '') <> 'on'
     and coalesce(current_setting('app.renewing', true), '') <> 'on'
     and not v_customer then
    raise exception 'Services can only be changed during Enquiry or Pricing';
  end if;

  if tg_op = 'UPDATE' then
    v_old_service_id := old.service_id;
    v_old_vendor_offer_id := old.vendor_offer_id;
    v_old_vendor_id := old.vendor_id;
    v_old_vendor_price := old.vendor_price;
    v_old_vendor_variant := old.vendor_variant;
    v_old_vendor_chosen_at := old.vendor_chosen_at;
    v_old_vendor_chosen_by := old.vendor_chosen_by;
    v_old_unit_price := old.unit_price;
    v_old_service_code := old.service_code;
    v_old_service_name := old.service_name;
    v_old_category := old.category;
    v_old_unit := old.unit;
    v_old_price_version := old.price_version;
    v_old_price_tax_basis := old.price_tax_basis;
    v_old_priced_at := old.priced_at;
  end if;

  if v_customer then
    -- Customer's fulfilment-vendor pick: keep every pricing field from the sent quote, take the vendor from NEW.
    new.unit_price := v_old_unit_price;
    new.price_tax_basis := v_old_price_tax_basis;
    new.service_code := v_old_service_code; new.service_name := v_old_service_name;
    new.category := v_old_category; new.unit := v_old_unit;
    new.price_version := v_old_price_version; new.priced_at := v_old_priced_at;
  elsif tg_op = 'INSERT'
     or new.service_id is distinct from v_old_service_id
     or new.vendor_offer_id is distinct from v_old_vendor_offer_id
     or new.vendor_id is distinct from v_old_vendor_id
     or coalesce(current_setting('app.price_refresh', true), '') = 'on' then

    select * into s from services where id = new.service_id and workspace_id = c.workspace_id and active;
    if not found then raise exception 'Service is not on the approved rate card'; end if;

    if new.vendor_offer_id is not null then
      select * into vo from vendor_offers where id = new.vendor_offer_id and workspace_id = c.workspace_id;
      if not found then raise exception 'Vendor offer not found'; end if;
      new.unit_price := vo.price;
      new.price_tax_basis := vo.tax_basis;
      new.vendor_price := vo.price;
      new.vendor_id := vo.provider_id;
      new.vendor_variant := vo.variant;
    elsif (new.vendor_id is not null or v_old_vendor_id is not null)
       and coalesce(current_setting('app.price_refresh', true), '') = 'on' then
      select * into vo from vendor_offers
      where workspace_id = c.workspace_id
        and provider_id = coalesce(new.vendor_id, v_old_vendor_id)
        and service_id = new.service_id
        and status = 'active'
        and ws_today(c.workspace_id) >= effective_from
        and (effective_to is null or ws_today(c.workspace_id) < effective_to)
        and (c.zone_id is null or zone_ids is null or c.zone_id = any(zone_ids))
        and (coalesce(new.vendor_variant, v_old_vendor_variant) is null
             or variant is not distinct from coalesce(new.vendor_variant, v_old_vendor_variant))
      order by price asc limit 1;
      if found then
        new.vendor_offer_id := vo.id;
        new.unit_price := vo.price;
        new.price_tax_basis := vo.tax_basis;
        new.vendor_price := vo.price;
        new.vendor_id := vo.provider_id;
        new.vendor_variant := vo.variant;
      else
        new.vendor_offer_id := null;
        new.unit_price := coalesce(v_old_vendor_price, v_old_unit_price, s.price);
        new.price_tax_basis := coalesce(v_old_price_tax_basis, s.tax_basis);
      end if;
    else
      new.unit_price := s.price;
      new.price_tax_basis := s.tax_basis;
      new.vendor_price := null;
      new.vendor_id := null;
      new.vendor_offer_id := null;
      new.vendor_variant := null;
      new.vendor_chosen_at := null;
      new.vendor_chosen_by := null;
    end if;

    new.service_code := s.code; new.service_name := s.name; new.category := s.category;
    new.unit := coalesce(new.unit, s.unit); new.price_version := s.version; new.priced_at := now();
  else
    new.unit_price := v_old_unit_price; new.service_code := v_old_service_code; new.service_name := v_old_service_name;
    new.category := v_old_category; new.unit := v_old_unit; new.price_version := v_old_price_version;
    new.price_tax_basis := v_old_price_tax_basis; new.priced_at := v_old_priced_at;
    new.vendor_offer_id := v_old_vendor_offer_id; new.vendor_id := v_old_vendor_id;
    new.vendor_price := v_old_vendor_price; new.vendor_variant := v_old_vendor_variant;
    new.vendor_chosen_at := v_old_vendor_chosen_at; new.vendor_chosen_by := v_old_vendor_chosen_by;
  end if;

  new.staff_count := greatest(1, coalesce(new.staff_count, 1));

  if new.category in ('equipment','beds') and new.period_days is not null then
    if new.service_start_on is null then
      new.service_start_on := coalesce(c.requested_service_start_on, c.expected_discharge_on, ws_today(c.workspace_id));
    end if;
    new.qty := greatest(1, coalesce(new.staff_count * period_qty(new.unit, new.category, new.period_days, new.cover_per_day), 1));
    if unit_key(new.unit) = 'day' then
      v_base_rental := new.unit_price * new.qty;
    else
      v_base_rental := round((new.unit_price / 30.0) * new.period_days, 2) * new.staff_count;
    end if;
    if new.period_days < 30 then
      v_surcharge := round(v_base_rental * 0.15, 2);
    else
      v_surcharge := 0;
    end if;
    new.surcharge := v_surcharge;
    new.line_total := v_base_rental + v_surcharge;
  else
    new.surcharge := 0;
    if new.period_days is not null then
      if new.service_start_on is null then
        new.service_start_on := coalesce(c.requested_service_start_on, c.expected_discharge_on, ws_today(c.workspace_id));
      end if;
      new.qty := new.staff_count * period_qty(new.unit, new.category, new.period_days, new.cover_per_day);
      if new.qty is null then
        raise exception '% is not charged by time: enter a quantity instead of a service period', new.service_name;
      end if;
    else
      new.service_start_on := null;
      new.qty := coalesce(new.qty, new.staff_count, 1);
    end if;
    new.line_total := new.unit_price * new.qty;
  end if;
  return new;
end $$;

-- 2. What the customer sees: per-line vendor options and the current choice (no patient identifiers).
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
    'items', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', ci.id,
        'name', coalesce(s.name, 'Service'),
        'qty', ci.qty,
        'amount', ci.line_total,
        'vendor_id', ci.vendor_id,
        'vendor_offer_id', ci.vendor_offer_id,
        'options', coalesce((
          select jsonb_agg(jsonb_build_object('offer_id', o.id, 'provider_name', pr.name, 'price', o.price)
                           order by o.price asc, pr.name asc)
          from vendor_offers o
          join providers pr on pr.id = o.provider_id and pr.active
          where o.workspace_id = c.workspace_id and o.service_id = ci.service_id and o.status = 'active'
            and o.effective_from <= ws_today(c.workspace_id)
            and (o.effective_to is null or o.effective_to > ws_today(c.workspace_id))
            and lower(trim(o.unit)) = lower(trim(ci.unit))
            and (c.zone_id is null or o.zone_ids is null or cardinality(o.zone_ids) = 0 or c.zone_id = any(o.zone_ids))
        ), '[]'::jsonb)
      ) order by ci.created_at), '[]'::jsonb)
      from case_items ci left join services s on s.id = ci.service_id
      where ci.case_id = c.id and not ci.excluded
    )
  );
end $$;

-- 3. The customer's answer, now with an optional per-line vendor choice (applied only on acceptance).
drop function if exists quote_terms_respond(text, text, text, text, text, text);

create or replace function quote_terms_respond(p_hash text, p_response text, p_name text, p_relationship text, p_reason text, p_note text, p_choices jsonb default '[]'::jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r quote_acceptances; c cases; v_review text; v_who uuid; v_note text; v_title text;
  v_choice jsonb; v_item uuid; v_offer uuid; v_off vendor_offers; v_it case_items;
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
      -- Apply the customer's per-line fulfilment vendor choice first (price stays locked to the quote).
      if p_response = 'accepted' and p_choices is not null and jsonb_typeof(p_choices) = 'array' then
        for v_choice in select value from jsonb_array_elements(p_choices) loop
          v_item := (v_choice->>'item_id')::uuid;
          v_offer := (v_choice->>'offer_id')::uuid;
          select * into v_it from case_items where id = v_item and case_id = c.id and not excluded;
          if v_it.id is null then continue; end if;
          select * into v_off from vendor_offers
            where id = v_offer and workspace_id = c.workspace_id and service_id = v_it.service_id and status = 'active'
              and effective_from <= ws_today(c.workspace_id)
              and (effective_to is null or effective_to > ws_today(c.workspace_id))
              and lower(trim(unit)) = lower(trim(v_it.unit))
              and (c.zone_id is null or zone_ids is null or cardinality(zone_ids) = 0 or c.zone_id = any(zone_ids));
          if v_off.id is null then continue; end if;
          perform set_config('app.customer_choice', 'on', true);
          update case_items set
            vendor_offer_id = v_off.id,
            vendor_id = v_off.provider_id,
            vendor_price = v_off.price,
            vendor_variant = v_off.variant,
            vendor_chosen_at = now(),
            vendor_chosen_by = app_uid()
          where id = v_item;
          perform set_config('app.customer_choice', 'off', true);
          perform capture_item_cost(v_item, v_off.provider_id, 'selected', 'customer_choice');
          insert into audit_log(workspace_id, table_name, record_id, action, changes, actor_id)
          values (c.workspace_id, 'case_items', v_item, 'customer_choose_vendor',
            jsonb_build_object('case_id', c.id, 'offer_id', v_off.id, 'vendor_id', v_off.provider_id, 'price', v_off.price),
            app_uid());
        end loop;
      end if;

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

revoke all on function quote_terms_open(text) from public;
revoke all on function quote_terms_respond(text, text, text, text, text, text, jsonb) from public;
revoke execute on function quote_terms_open(text) from caredesk_app;
revoke execute on function quote_terms_respond(text, text, text, text, text, text, jsonb) from caredesk_app;

select public.track_changes();