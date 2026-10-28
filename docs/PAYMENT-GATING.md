# Payment Gating & Live Amount Due

## Overview
CareDesk CRM enforces that field visits cannot be completed while payment is still outstanding for a case. The amount due is calculated strictly in SQL from the same authoritative commercial sources as the tax invoice.

## Rules & Server Gate
1. **Completion Gate (`field_update`)**:
   - When field staff trigger `field_update` with `p_action = 'complete'`, SQL calculates `case_amount_due(a.case_id)`.
   - If `amount_due > 0`, the transaction is blocked with:
     `"Payment pending: Rs X due. Collect payment before completing."`
   - The browser UI also disables the "Complete visit" button while `due > 0`, but the PostgreSQL RPC is the definitive security and operational gate.

2. **Amount Due Calculation (`case_amount_due`)**:
   - Formula: `greatest(0, round(cases.total - cases.amount_collected, 2))`.
   - `cases.total` is calculated server-side from non-excluded case items after approved discounts via `recalc_case`.
   - `cases.amount_collected` tracks recorded receipts via `refresh_payment_status`.
   - Exposed directly as a column `amount_due` on `v_cases`.

3. **Exceptions (SQL-enforced)**:
   - **Settled / Waived**: If `cases.payment_status` is `'paid'`, `'reconciled'`, or `'waived'`, or `cases.total = 0`, `amount_due` is 0.
   - **Billing Type**: If `cases.billing_type` is `'prepaid'`, `'credit'`, or `'corporate'`, doorstep payment is not required and `amount_due` is 0.
   - **Supervisor Override (`override_payment_guard`)**:
     - Restricted to `supervisor` and `administrator` roles.
     - Requires a non-empty business justification (`p_reason`).
     - Sets `payment_override_at = now()`, `payment_override_by = app_uid()`, and `payment_override_reason = p_reason`.
     - Automatically written to `audit_log` via `trg_audit()` and stamped on the patient timeline.
     - Bypasses the doorstep collection requirement for that case.

4. **Live Synchronization**:
   - `MyVisits.jsx` listens to changes on `['cases', 'payments', 'case_items', 'approvals']`.
   - When a payment is recorded via `record_payment`, or totals change, the field screen receives a WebSocket notification from `LiveHub` and silently refreshes amount due and button state without full page reload.
