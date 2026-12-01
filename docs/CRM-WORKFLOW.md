# CareDesk CRM – Case Workflow

> This document grows with each ship. Ship 1 covers the intake and investigator review path.

---

## Ship 1 – Intake, investigator Forwarding, Review and Hand-back

### Roles involved

| Role | Responsibility |
|------|----------------|
| **Agent** | First contact; captures the enquiry, prices the case, sends the quote |
| **investigator** | Reviews requirements after enquiry; hands back to agent for pricing |
| **Supervisor / Admin** | Override payment guard; approve rate changes |

---

### Workflow steps

**1. Agent creates enquiry** (`create_enquiry`)
- Agent takes the inbound call and fills the Agent console.
- Home address is **optional at enquiry** (required at pricing stage via stage gates).
- `cases.intake_agent_id` is set to the calling agent (never changes).
- `cases.investigator_id` starts as `null`.
- After routing, `assign_case_investigator` runs automatically.

**2. investigator assignment** (`assign_case_investigator`)

Priority order (first match wins):
1. `hospital_locations.investigator_id` — explicit override for a hospital ward/location.
2. `workspaces.settings.branch_investigators->>branch` — branch-level investigator setting.
3. `workspaces.settings.default_investigator_id` — workspace-wide fallback.
4. Active investigator with fewest open cases (load-balanced).

- Sets `cases.investigator_id` and `cases.owner_id` to the chosen investigator.
- Sends a notification to the investigator: *"New case X forwarded for review"*.
- If no investigator is found: logs *"No investigator available – case flagged"* on the timeline; `owner_id` stays as the agent, `v_cases.needs_investigator` is `true`, and any investigator can claim it via `claim_case_investigator`.

**3. investigator reviews the case** (`investigator_complete_review`)
- The investigator (and only that case's investigator) may call this RPC.
- **Gate:** at least one call logged for this case **OR** a discharge assessment with `visited_at` set.
- Sets `cases.requirements_reviewed_at`, `requirements_reviewed_by`, `review_note`.
- Hands `owner_id` back to the intake agent (if still active), or to the active agent with fewest open cases.
- `investigator_id` stays — investigator remains responsible throughout.
- Logs *"investigator review complete · handing back to agent"* on timeline.
- Notifies the agent.

**4. Agent prices and sends quote**
- Stage gate at **Enquiry -> Pricing** now checks:
  - Patient name and mobile
  - Services requested noted
  - Consent recorded
  - `requirements_reviewed_at is not null` (Requirements reviewed by investigator)
- Stage gate at **Pricing -> Booking** checks:
  - At least one rate-card service
  - Address and pincode filled (`send_quote` also enforces address and pincode before sending)
  - Discount approved (if above band)
  - Quote sent on approved template
- `record_signoff` now works for **all** care types (not just post-discharge).
- `set_discount`: discount-approval notification goes to the investigator (`investigator_id`, else `investigator` role); `decide_approval` allows the case's investigator (or `client_manager`) to decide discount approvals, and blocks self-approval (`requested_by = app_uid()`).

**5. Payment and override**
- `override_payment_guard`: investigators may override payment on their own cases; supervisors may override any case.
- `service_renewal_scan`: renewal callbacks assigned to `owner_id` first (agent after hand-back), then `investigator_id`.

---

### Notifications & approvals rerouted (Ship 1)

| Event | Before | After |
|-------|--------|-------|
| Discount approval needed | `notify_role(client_manager)` | `notify_user(investigator_id)` if set, else `notify_role(investigator)` |
| Discount approval decision | `client_manager` only | Case `investigator` (or `client_manager`), self-approval blocked |
| New complaint | `notify_role(supervisor)` + `notify_role(client_manager)` | `notify_user(investigator_id)` if case set, else `notify_role(investigator)` |
| Escalation inserted & level-ups | `notify_role(supervisor/client_manager/client_clinical/medical_desk)` | `notify_user(investigator_id)` + `notify_user(owner_id)` if different; fallback to `notify_role(investigator)` |
| Service end reminder fallback | `supervisor` role | `investigator` role |
| Renewal callback assigned | `coalesce(investigator_id, owner_id)` | `coalesce(owner_id, investigator_id)` — owner first |
| Provider issue / declined lead | `notify_role(supervisor)` | `notify_user(investigator_id)` (else `notify_role(investigator)`) + `owner_id` |
| Incoming call notifications | Included `supervisor`, `administrator`, `admin` | Only case owner/investigator (existing) or `agent`/`telecaller`/`investigator` (new caller) |
| Ward request fallback | `investigator` + `supervisor` | `investigator` only |

---

### Review Rounds and Send-Back Workflow

- **Rounds & Limits:** After a investigator review is complete, the intake agent or owner can send the case back to the investigator using `send_back_to_investigator(p_case, p_note)` (note required). Each send-back increments `investigator_rounds` and resets `requirements_reviewed_at` to null.
- **Round Limit:** Configured via `workspaces.settings.investigator_round_limit` (default 3). When `investigator_rounds >= limit + extra_rounds`, further send-backs are refused unless a supervisor or admin allows an extra round via `allow_extra_investigator_round(p_case, p_reason)`.
- **Service Start Block:** Once a case moves to booking/deployment or partner deployment reaches the patient, send-back is refused.
- **Quote Gating:** While a case is sent back (`requirements_reviewed_at` is null after round 1), `send_quote` and `record_quote_response` refuse with `'Waiting for investigator review'`, and `stage gates` show it.
- **Audit & Handoffs:** Every send-back and extra round request is recorded in `case_handoffs` and visible on the case timeline.

---

### Stage gate changes (Ship 1)

| Stage | Removed | Added |
|-------|---------|-------|
| **Enquiry** | Address and pincode | Requirements reviewed by investigator |
| **Pricing** | — | Address and pincode (also enforced in `send_quote`) |

---

### New columns

| Table | Column | Purpose |
|-------|--------|---------|
| `cases` | `intake_agent_id uuid` | Agent who created the enquiry (immutable) |
| `cases` | `requirements_reviewed_at timestamptz` | When investigator completed review |
| `cases` | `requirements_reviewed_by uuid` | Which investigator reviewed |
| `cases` | `review_note text` | Optional investigator note |
| `hospital_locations` | `investigator_id uuid` | Optional investigator override per location |

### New workspace settings keys

| Key | Type | Meaning |
|-----|------|---------|
| `branch_investigators` | JSONB object | Maps branch name → investigator profile UUID |
| `default_investigator_id` | text (UUID) | Fallback investigator for all cases |

---

## Ship 2 – Customer Yes / No and Persuade

- **RPC `record_quote_response(p_case, p_response, p_reason, p_note)`**: callable by the owning agent (`owner_id`) or the case investigator (`investigator_id`) while the case is in `pricing`.
- **Yes (`accepted`)**: records `quote_response = 'accepted'`, runs commercial `record_signoff` (generalised across every care type), moves the case directly to `booking`, closes any open persuade callbacks on the case, and runs `route_case` to the chosen providers.
- **No (`declined`)**: requires a reason (`price`, `timing`, `chose_other_provider`, `not_needed`, `no_reply`, `other`), increments `cases.persuade_count`, and queues a `'persuade'` callback to the owning agent after `workspaces.settings.persuade_gap_hours` (default `24`). Once declines reach `workspaces.settings.persuade_attempts` (default `3`), `cancel_case` cancels the case with `'Lost: <reason>'`.
- **Closing persuade callbacks (`callback_close`)**: `'persuade'` callbacks ask `'accepted'` (moves to `booking` via `record_quote_response`) or `'still_declined'` (queues next persuade callback or cancels as `'Lost: <reason>'`).
- **Pricing stage gate (`case_gates`)**: adds `"Customer accepted"`.

---

## Ship 3 – Nearby Vendors

- **Service zones (`provider_zones`)**: maps each provider to active zones (`Settings > Providers`).
- **Automatic case zone resolution**: inserting or updating `cases.pincode` automatically resolves `cases.zone_id` via `zone_for_pincode`.
- **Quotation matrix (`case_vendor_matrix`)**: returns `serves_area` per vendor offer and package, listing nearby vendors first.
- **Zone enforcement (`choose_item_vendor`)**: refuses out-of-zone vendors for agents; only the case investigator may assign an outside-area vendor.

---

## Ship 4 – Assigned Person Confirmation & Reached Patient

- **Provider fulfilment without field-staff logins (`Leads.jsx`, `ProviderFulfilment.jsx`)**:
  - Equipment deployments capture the delivery person's name and phone.
  - Manpower lines (`nursing`, `physio`, `caretaker_attendant`, `eldercare`, `icu`, `homecare`) capture `assigned_person_name`, `assigned_person_phone`, `assigned_person_role`, and `assigned_person_start` on `partner_deployments`.
  - No live GPS tracking is run for provider logins.
- **Confirmation (`confirm_assigned_person` & `POST /api/v1/deployments/{id}/confirm-person`)**:
  - Owning agent or case investigator confirms the assigned caregiver/person.
  - Notifies owning agent and investigator, and sends the patient WhatsApp template `"caregiver_assigned"` (`[name, role, vendor desk number]`) via AuthKey/WABA; if missing/unconfigured, logs `"not sent"` on the timeline and succeeds cleanly.
- **Booking gate (`case_gates`)**: requires `"Assigned person confirmed"` for manpower lines before leaving Booking.
- **Reached patient (`provider_mark_reached`, `confirm_reached_patient`)**: provider marks arrival time per deployment line; owning agent or investigator confirms arrival with the family.

---

## Ship 5 – Pending Payment Before Service End

- **Cron scan (`cron_minute()` → `service_end_scan()`)**: within the existing `service_end_scan` step (no extra DB query round trip), active cases with `case_amount_due(case) > 0` within `workspaces.settings.payment_due_alert_days` (default `[2, 1, 0]`) notify the owning agent and investigator (`kind = 'payment_due'`), log once per `(case_id, end_on, lead_days)` in `service_payment_alerts`, and queue a `'payment'` callback assigned to the owning agent.
- **Collection (`record_payment`)**: allowed for the case's owning agent (`owner_id`) and investigator (blocked for non-owning agents, providers, and admins).
- **Closure & renewal guard (`case_gates`, `override_payment_guard`)**: closure requires `case_amount_due(case) = 0` unless overridden by the case's investigator via `override_payment_guard(p_case, p_reason)` (audited in `audit_log` and timeline).
- **Callbacks (`Callbacks.jsx`, `callback_close`)**: `'payment'` callbacks support `collected`, `follow_up`, `override_requested` (notifies the case investigator), `not_needed`, and `wrong_number`.

---

## Ship 6 – Service Renewal & Equipment Pickup

- **RPC `renew_service(p_case, p_items uuid[], p_days int)`**: callable by the owning agent (`owner_id`) or case investigator (`investigator_id`) on booked/active cases (`booking` through `closure`).
- **Payment guard**: blocked while `case_amount_due(case) > 0`; settled payment or investigator `override_payment_guard` unblocks renewal.
- **Renewal pricing & routing**: creates new time-based `case_items` rows starting `(old.service_end_on + 1)` for `p_days`, preserving the chosen vendor at today's active `vendor_offers` price and buying cost (`case_item_costs`), recalculating SQL totals (`recalc_case`), and keeping existing provider `case_referrals` carrying on.
- **Renewal callbacks (`Callbacks.jsx`, `callback_close`)**: closing a `'renewal'` callback as `'renewing'` notifies owner/investigator and opens the case; `'not_renewing'` sets `return_required = true` and `pickup_requested_at` on open equipment `partner_deployments`, notifying the equipment provider Desk and investigator through the existing returns step.

---

## Ship 8 – Stage vs Task (Sub-steps and "Pending with")

### Problem
Previously, `case_stage` enum included task values (`agent_task`, `investigator_task`, `bmm_task`, `doctor_task`, `field_task`). This conflated lifecycle stages with sub-steps and holder roles, breaking stage gates, visibility, and audit.

### Solution
**Stage** = lifecycle (7 values: `enquiry`, `pricing`, `booking`, `deployment`, `completion`, `payment`, `closure` + `closed`, `cancelled`).
**Task/Sub-step** = granular step inside a stage with a **holder role** (`agent`, `investigator`, `bmm`, `doctor`, `field`).

### Sub-step Table (derived by `case_step_of()`)

| Stage | Sub-step | Code | Holder | Trigger |
|-------|----------|------|--------|---------|
| **Enquiry** | Created, with agent | E1 | agent | `create_enquiry` |
| Enquiry | Forwarded to investigator | E2 | investigator | `assign_case_investigator` |
| Enquiry | Review complete, back to agent | E3_done | agent | `investigator_complete_review` |
| **Pricing** | Requirements + services ready | P1 | agent | address, services, items added |
| Pricing | Discount requested | P2 | investigator | `set_discount` > band |
| Pricing | Discount approved/rejected | P3 | investigator | `decide_approval` |
| Pricing | Quote sent / awaiting response | P4 | agent | `send_quote` |
| Pricing | Customer accepted | P5_done | agent | `record_quote_response('accepted')` → advances to booking |
| **Booking** | Lead routed, awaiting vendor | B1 | field | `route_case` not run |
| Booking | Vendor chosen, awaiting person | B2 | field | `choose_item_vendor` |
| Booking | Person assigned, awaiting confirm | B3 | agent | `partner_deployments` insert |
| Booking | Person confirmed | B3_done | agent | `confirm_assigned_person` |
| **Deployment** | Assigned person, awaiting reach | D1 | field | `advance_case('to deployment')` |
| Deployment | Vendor marked reached | D2 | field | `provider_mark_reached` |
| Deployment | Arrival confirmed | D3 | agent | `confirm_reached_patient` |
| **Completion** | Service active | C1 | agent | `advance_case('to completion')` |
| Completion | Service ending, payment check | C2 | agent | `service_end_scan` |
| **Payment** | Payment pending | Y1 | agent | `advance_case('to payment')` |
| Payment | Payment received | Y1_done | agent | `record_payment` |
| **Closure** | Feedback pending | Z1 | agent | `advance_case('to closure')` |
| Closure | Feedback received | Z2 | agent | `callback_close` with `experience` |
| Closure | Ready to close | Z3 | agent | all done |

### New Columns on `cases`

| Column | Type | Purpose |
|--------|------|---------|
| `current_step` | `text` | Derived sub-step code (E1, P2, B3_done, etc.) |
| `pending_with` | `text` | Holder role: `agent`, `investigator`, `bmm`, `doctor`, `field` |
| `pending_with_user` | `uuid` | Specific user (for manual hand-off visibility) |
| `pending_since` | `timestamptz` | When the hand-off occurred |
| `pending_manual` | `boolean` | True if set via `set_case_task` (manual) vs derived |

### Key Changes

1. **`case_step_of(p_case)`** – SQL function returning `{step, holder, holder_user}` derived from existing data (stage, items, deployments, referrals, approvals, callbacks). Recomputed by triggers on relevant table changes and `cron_minute`.

2. **`set_case_task(p_case, p_task, p_note)`** – Rewritten to **never touch `cases.stage`**. Only sets `pending_with`, `pending_with_user`, `pending_since`, `pending_manual = true`, and logs to `case_handoffs`. The case's lifecycle stage stays exactly where it is.

3. **Stage Guard** – `CHECK (stage NOT IN ('agent_task','investigator_task','bmm_task','doctor_task','field_task'))` prevents any write from setting stage to a task value again.

4. **`can_see_case()` / RLS** – Restored to normal role rules + `pending_with_user` clause. Manual hand-off to a specific user gives only that user extra visibility; **no role-wide widening**.

5. **Data Repair** – Migration includes a one-time `DO` block that finds all cases with task stages, restores the last real stage, sets `pending_with` from the task holder, and logs the repair in `case_stage_history`.

6. **Cases List (`Cases.jsx`)** – Table gains "Pending with" column (role badge + manual tag), filter select by `pending_with`, and quick-view button "Pending with me" (filters `pending_with_user = me`).

7. **Case Detail (`CaseDetail.jsx`)** – Header shows sub-step badge + "Pending with <Role> · <person>" + "(manual)" badge. "Change task" replaced with "Hand off to…" button opening a modal (holder dropdown + person picker + note). Stepper shows 7 stages only; current stage expands to sub-steps with holder chips.

8. **Removed** – `/task` route, `Task.jsx`, `TaskBoard.jsx` (redirect to Cases list with `pending_with` filter).

### Frontend

| File | Change |
|------|--------|
| `src/lib/fmt.js` | `STAGES` = 7 lifecycle stages; added `HOLDER_LABEL`, `STEP_LABEL` maps |
| `src/pages/CaseDetail.jsx` | Sub-step badge, "Pending with", HandOffModal, 7-stage stepper with expanded sub-steps |
| `src/pages/Cases.jsx` | "Pending with" column, filter, quick view; Board card shows pending badge |
| `src/App.jsx` | Removed `/task` route and preload |

### Tests

`cloudflare/test/ship8-stage-vs-task.test.mjs` covers:
- New enquiry flow through all stages → sub-steps
- `set_case_task` leaves `stage` unchanged
- Stage guard rejects task value writes
- Data repair restores real stage + `pending_with`
- `can_see_case` with `pending_with_user`
- Cases list filter by `pending_with`
   
    
 