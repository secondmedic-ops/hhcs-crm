-- Fix investigator_complete_review to accept patient_assessments with exam data as valid on-site assessment
-- Investigators record vitals (exam) during home visits via save_patient_assessment
-- This should count as "on-site assessment logged" alongside discharge_assessments

CREATE OR REPLACE FUNCTION public.investigator_complete_review(p_case uuid, p jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c       RECORD;
  v_agent UUID;
  v_agent_name TEXT;
  v_has_call BOOLEAN;
  v_has_visit BOOLEAN;
  v_has_assessment BOOLEAN;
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

  -- Check for calls (MyOperator calls - agent activity)
  SELECT EXISTS (
    SELECT 1 FROM calls WHERE case_id = p_case
  ) INTO v_has_call;

  -- Check for discharge assessments (hospital bedside validation visits)
  SELECT EXISTS (
    SELECT 1 FROM discharge_assessments WHERE case_id = p_case AND visited_at IS NOT NULL
  ) INTO v_has_visit;

  -- Check for patient assessments with exam data (investigator home visit with vitals recorded)
  SELECT EXISTS (
    SELECT 1 FROM patient_assessments
    WHERE case_id = p_case
      AND exam IS NOT NULL
      AND exam <> '{}'::jsonb
      AND (exam->>'bp_sys' IS NOT NULL
           OR exam->>'bp_dia' IS NOT NULL
           OR exam->>'pulse' IS NOT NULL
           OR exam->>'spo2' IS NOT NULL
           OR exam->>'temp_f' IS NOT NULL
           OR exam->>'resp_rate' IS NOT NULL
           OR exam->>'sugar' IS NOT NULL
           OR exam->>'consciousness' IS NOT NULL
           OR exam->>'mobility' IS NOT NULL
           OR exam->>'pressure_sores' IS NOT NULL
           OR exam->>'lines' IS NOT NULL)
  ) INTO v_has_assessment;

  IF NOT (v_has_call OR v_has_visit OR v_has_assessment) THEN
    RAISE EXCEPTION 'Review requires at least one call, on-site assessment, or home visit with vitals logged for this case';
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

  RETURN JSONB_BUILD_OBJECT('ok', TRUE, 'case_id', p_case, 'outcome', v_outcome);
END $$;
GRANT EXECUTE ON FUNCTION investigator_complete_review(uuid, jsonb) TO caredesk_app;
REVOKE EXECUTE ON FUNCTION investigator_complete_review(uuid, jsonb) FROM PUBLIC;