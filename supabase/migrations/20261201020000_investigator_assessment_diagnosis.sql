-- Add assessment_diagnosis column to cases and update investigator_complete_review
-- Allows investigator to claim case and save assessment/diagnosis free text

ALTER TABLE public.cases
ADD COLUMN IF NOT EXISTS assessment_diagnosis text;

COMMENT ON COLUMN public.cases.assessment_diagnosis IS 'Free text assessment and diagnosis of the patient by investigator';

-- Update v_cases view to include assessment_diagnosis
DROP VIEW IF EXISTS v_cases;
CREATE VIEW v_cases WITH (security_invoker = true) AS
SELECT c.id, c.workspace_id, c.case_no, c.patient_id, c.caller_name,
  CASE
    WHEN c.caller_relation = 'other' AND NULLIF(TRIM(c.caller_relation_other), '') IS NOT NULL
      THEN TRIM(c.caller_relation_other)
    ELSE c.caller_relation
  END AS caller_relation,
  c.caller_relation_other,
  c.caller_mobile, c.source_channel, c.stage, c.priority,
  c.services_requested, c.clinical_notes, c.preferred_slot, c.booked_slot,
  c.address, c.pincode, c.zone_id, c.owner_id, c.investigator_id, c.intake_agent_id,
  c.subtotal, c.discount_pct, c.discount_amount, c.tax_amount, c.total,
  c.quote_status, c.quote_template_id, c.quote_sent_at, c.booking_confirmed_at,
  c.service_completed_at, c.amount_collected, c.payment_status, c.report_status,
  c.report_delivered_at, c.feedback_rating, c.feedback_text, c.cancel_reason,
  c.reopen_reason, c.closed_at, c.closed_by, c.sla_state, c.ai_brief,
  c.created_by, c.created_at, c.updated_at, c.branch, c.additional_info,
  c.external_ref, c.intake_disposition, c.spoke_with, c.expected_discharge_on,
  c.care_type, c.validation_status, c.signoff_at, c.signoff_by_name, c.signoff_mode, c.signoff_note, c.plan_days, c.assessment_type, c.journey_state, c.journey_at,
  c.requested_service_start_on, c.referral_subtype,
  c.action_taken, c.order_status, c.patient_followup_status, c.patient_followup_due_at,
  c.patient_followup_sent_at, c.patient_followup_callback_id, c.requested_service_end_on, c.billing_type,
  c.payment_override_at, c.payment_override_reason, case_amount_due(c.id) AS amount_due,
  c.hospital_name, c.hospital_building, c.hospital_floor, c.hospital_block, c.hospital_ward, c.hospital_room, c.hospital_bed, c.hospital_location_id,
  c.treating_doctor, c.referring_doctor_id,
  c.deliver_by, c.has_equipment,
  c.service_location,
  c.assessment_diagnosis,
  ia.full_name AS intake_agent_name,
  c.requirements_reviewed_at,
  c.requirements_reviewed_by,
  rb.full_name AS requirements_reviewed_by_name,
  c.review_note,
  (c.investigator_id IS NULL AND c.stage NOT IN ('closed','cancelled')) AS needs_investigator,
  p.full_name   AS patient_name,
  p.age         AS patient_age,
  p.gender      AS patient_gender,
  CASE WHEN has_role('agent') THEN mask_mobile(p.mobile) ELSE p.mobile END AS patient_mobile,
  CASE WHEN has_role('agent') THEN mask_mobile(c.caller_mobile) ELSE c.caller_mobile END AS caller_mobile_display,
  p.locality    AS patient_locality,
  p.landmark    AS patient_landmark,
  p.lat         AS patient_lat,
  p.lng         AS patient_lng,
  p.consent_verbal_at, p.consent_digital_at,
  z.name        AS zone_name,
  o.full_name   AS owner_name,
  o.agent_code  AS owner_code,
  co.full_name  AS investigator_name,
  (SELECT string_agg(i.service_name, ', ' ORDER BY i.created_at) FROM case_items i WHERE i.case_id = c.id AND NOT i.excluded) AS service_names,
  (SELECT string_agg(DISTINCT i.category, ',') FROM case_items i WHERE i.case_id = c.id AND NOT i.excluded) AS service_categories,
  (SELECT min(t.due_at) FROM sla_timers t WHERE t.case_id = c.id AND t.status = 'running') AS next_sla_due,
  (SELECT t.policy_key FROM sla_timers t WHERE t.case_id = c.id AND t.status = 'running' ORDER BY t.due_at LIMIT 1) AS next_sla_key,
  (SELECT count(*) FROM escalations e WHERE e.case_id = c.id AND e.status <> 'resolved') AS open_escalations,
  (SELECT count(*) FROM complaints k WHERE k.case_id = c.id AND k.status IN ('open','acknowledged')) AS open_complaints,
  (SELECT string_agg(pv.name, ', ' ORDER BY pv.code DESC) FROM case_referrals r JOIN providers pv ON pv.id = r.provider_id
    WHERE r.case_id = c.id AND r.status <> 'cancelled') AS provider_names,
  (SELECT jsonb_agg(jsonb_build_object('provider', pv.name, 'code', pv.code, 'status', r.status) ORDER BY pv.code DESC)
     FROM case_referrals r JOIN providers pv ON pv.id = r.provider_id WHERE r.case_id = c.id AND r.status <> 'cancelled') AS providers_status,
  (SELECT count(*) FROM case_items i WHERE i.case_id = c.id AND i.recommended) AS items_recommended,
  (SELECT count(*) FROM case_items i WHERE i.case_id = c.id AND NOT i.excluded) AS items_agreed,
  CASE WHEN has_role('agent') THEN mask_mobile(c.decision_maker_mobile) ELSE c.decision_maker_mobile END AS decision_maker_mobile_display,
  c.decision_maker_name,
  CASE
    WHEN c.decision_maker_relation = 'other' AND NULLIF(TRIM(c.decision_maker_relation_other), '') IS NOT NULL
      THEN TRIM(c.decision_maker_relation_other)
    ELSE c.decision_maker_relation
  END AS decision_maker_relation,
  c.decision_maker_relation_other,
  doc.full_name AS referring_doctor_name
FROM cases c
JOIN patients p ON p.id = c.patient_id
LEFT JOIN zones z ON z.id = c.zone_id
LEFT JOIN profiles o ON o.id = c.owner_id
LEFT JOIN profiles co ON co.id = c.investigator_id
LEFT JOIN profiles doc ON doc.id = c.referring_doctor_id
LEFT JOIN profiles ia ON ia.id = c.intake_agent_id
LEFT JOIN profiles rb ON rb.id = c.requirements_reviewed_by;

GRANT SELECT ON v_cases TO caredesk_app;

-- Update investigator_complete_review to accept and save assessment_diagnosis
CREATE OR REPLACE FUNCTION public.investigator_complete_review(p_case uuid, p jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c RECORD;
  v_agent UUID;
  v_agent_name TEXT;
  v_has_call BOOLEAN;
  v_has_visit BOOLEAN;
  v_note TEXT;
  v_assessment_diagnosis TEXT;
  v_outcome TEXT;
  v_cb UUID;
BEGIN
  IF NOT has_role('investigator') THEN
    RAISE EXCEPTION 'Only investigators can complete a case review';
  END IF;

  v_note := NULLIF(TRIM(p->>'note'), '');
  IF v_note IS NOT NULL AND LENGTH(v_note) > 2000 THEN
    RAISE EXCEPTION 'Clinical notes / review note cannot exceed 2000 characters';
  END IF;

  v_assessment_diagnosis := NULLIF(TRIM(p->>'assessment_diagnosis'), '');
  IF v_assessment_diagnosis IS NOT NULL AND LENGTH(v_assessment_diagnosis) > 2000 THEN
    RAISE EXCEPTION 'Assessment & diagnosis cannot exceed 2000 characters';
  END IF;

  v_outcome := p->>'outcome';
  IF v_outcome IS NULL OR v_outcome NOT IN ('recheck_with_patient', 'confirm_service') THEN
    RAISE EXCEPTION 'Outcome must be recheck_with_patient or confirm_service';
  END IF;

  SELECT * INTO c FROM cases WHERE id = p_case FOR UPDATE;
  IF NOT FOUND OR NOT can_see_case(p_case) THEN
    RAISE EXCEPTION 'Case not found';
  END IF;

  -- Auto-claim if no investigator assigned yet
  IF c.investigator_id IS NULL THEN
    SELECT full_name INTO v_agent_name FROM profiles WHERE id = app_uid() AND workspace_id = c.workspace_id AND active;
    PERFORM rpc_on();
    UPDATE cases SET investigator_id = app_uid() WHERE id = p_case;
    PERFORM log_interaction(p_case, 'system', 'internal',
      'Investigator auto-claimed on review: ' || COALESCE(v_agent_name, 'Investigator'), NULL, NULL,
      JSONB_BUILD_OBJECT('investigator_id', app_uid(), 'investigator_name', v_agent_name));
  ELSIF c.investigator_id IS DISTINCT FROM app_uid() THEN
    RAISE EXCEPTION 'You are not the investigator for this case';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM calls WHERE case_id = p_case
  ) INTO v_has_call;

  SELECT EXISTS (
    SELECT 1 FROM discharge_assessments WHERE case_id = p_case AND visited_at IS NOT NULL
  ) INTO v_has_visit;

  IF NOT (v_has_call OR v_has_visit) THEN
    RAISE EXCEPTION 'Review requires at least one call or on-site assessment logged for this case';
  END IF;

  IF c.intake_agent_id IS NOT NULL THEN
    SELECT id, full_name INTO v_agent, v_agent_name
    FROM profiles
    WHERE id = c.intake_agent_id
      AND workspace_id = c.workspace_id
      AND active = TRUE
      AND role = 'agent';
  END IF;

  IF v_agent IS NULL THEN
    SELECT p.id, p.full_name INTO v_agent, v_agent_name
    FROM profiles p
    WHERE p.workspace_id = c.workspace_id AND p.role = 'agent' AND p.active
    ORDER BY (
      SELECT COUNT(*) FROM cases x WHERE x.owner_id = p.id AND x.stage NOT IN ('closed','cancelled')
    ), p.full_name, p.id
    LIMIT 1;
  END IF;

  PERFORM rpc_on();
  UPDATE cases SET
    requirements_reviewed_at = NOW(),
    requirements_reviewed_by = app_uid(),
    review_note = v_note,
    clinical_notes = COALESCE(v_note, clinical_notes),
    assessment_diagnosis = COALESCE(v_assessment_diagnosis, assessment_diagnosis),
    review_outcome = v_outcome,
    owner_id = v_agent
  WHERE id = p_case;

  INSERT INTO case_handoffs(workspace_id, case_id, kind, from_user, to_user, note)
  VALUES (c.workspace_id, p_case, 'review_outcome', app_uid(), v_agent,
    'Outcome: ' || v_outcome || COALESCE(' · ' || v_note, ''));

  PERFORM log_interaction(p_case, 'system', 'internal',
    'Investigator review complete · outcome: ' || v_outcome || COALESCE(' · ' || v_agent_name, ''), NULL);

  -- If recheck_with_patient, create high-priority callback for the agent due now
  IF v_outcome = 'recheck_with_patient' AND v_agent IS NOT NULL THEN
    SELECT COALESCE(NULLIF(c.decision_maker_mobile, ''), NULLIF(c.caller_mobile, ''), p.mobile)
    INTO v_cb
    FROM patients p WHERE p.id = c.patient_id;

    IF v_cb IS NOT NULL THEN
      INSERT INTO callbacks(workspace_id, case_id, number, patient_id, reason, due_at, assigned_to, notes)
      VALUES (c.workspace_id, p_case, v_cb, c.patient_id, 'recheck_with_patient', NOW(), v_agent,
        'Re-check with patient · ' || c.case_no || ' · Investigator needs agent to re-confirm with patient')
      RETURNING id INTO v_cb;

      PERFORM log_interaction(p_case, 'system', 'internal',
        'Re-check with patient callback created for agent', NULL, NULL,
        JSONB_BUILD_OBJECT('callback_id', v_cb));

      PERFORM notify_user(v_agent, 'Re-check with patient · ' || c.case_no,
        'Investigator requested re-confirmation with patient. Please call now.',
        '/cases/' || p_case, 'warning');
    ELSE
      PERFORM log_interaction(p_case, 'system', 'internal',
        'Re-check with patient callback NOT created · no mobile number on case', NULL);
    END IF;
  END IF;

  -- If confirm_service, no callback needed; timeline says "Investigator confirmed with patient, no re-call needed"
  IF v_outcome = 'confirm_service' THEN
    PERFORM log_interaction(p_case, 'system', 'internal',
      'Investigator confirmed with patient, no re-call needed', NULL);
  END IF;

  IF v_agent IS NOT NULL THEN
    PERFORM notify_user(v_agent, 'Case ' || c.case_no || ' ready for pricing',
      'Investigator review complete – outcome: ' || v_outcome || COALESCE(' · ' || v_note, ''),
      '/cases/' || p_case, 'info');
  END IF;

  RETURN JSONB_BUILD_OBJECT('ok', TRUE, 'owner_id', v_agent, 'reviewed_at', NOW(), 'outcome', v_outcome);
END $$;

REVOKE ALL ON FUNCTION public.investigator_complete_review(UUID, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.investigator_complete_review(UUID, JSONB) TO caredesk_app;