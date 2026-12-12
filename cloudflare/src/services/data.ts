// Screen data: reads, writes and business actions (RPCs), always as the signed-in user (db.asUser), so the
// database's Row Level Security and the role checks inside every RPC apply on top of the rules below.
//   POST /api/v1/batch          several reads in ONE transaction (a screen's loaders, sent together)
//   POST /api/v1/data/{table}   one write (insert / update / upsert / delete) on an allowed table
//   POST /api/v1/rpc/{fn}       one business action (advance a case, approve a discount, record a payment ...)
import type { Ctx } from '../api/context';
import { allows, type Role } from '../api/auth';
import { ApiError, PHONE_TOO_LONG } from '../domain/errors';
import { buildQuery, QueryError, shape, type QuerySpec, ident, toParam } from '../domain/query';
import { checkHiddenColumns, maskAgentPhones } from '../domain/hidden-columns';
import { asUser, readAsUser, type Tx } from '../db';
import { missingCallingSettings, moEnv } from './myoperator-config';
import {
  deriveUnit,
  deriveCode,
  parseUnitText,
  type ServiceCatalogueItem,
  type LearnedMapping,
} from '../domain/rate-parser';

const FIELD_ROLES: readonly Role[] = ['field_staff', 'phlebotomist', 'nurse', 'physiotherapist', 'icu_nurse', 'eldercare_attendant', 'delivery_executive', 'doctor'];
const ALL: readonly Role[] = [
  'agent', 'telecaller', 'coordinator', 'dispatcher', 'supervisor', 'medical_desk',
  'client_manager', 'client_clinical', 'admin', 'accounts', 'lab_staff',
  ...FIELD_ROLES,
];
const OPS: readonly Role[] = ['agent', 'telecaller', 'coordinator', 'dispatcher', 'supervisor', 'medical_desk'];
const MANAGERS: readonly Role[] = ['supervisor', 'client_manager'];
/** Manage the rate card and buying rates (platform admin: configuration only, no case data). */
const RATE_MANAGERS: readonly Role[] = ['supervisor', 'admin', 'dispatcher'];
/** SecondMedic commercial staff: buying costs and margins of the cases they can see. Not Hinduja, agents, field, medical, partners. */
const COMMERCIAL: readonly Role[] = ['supervisor', 'coordinator'];
const COMMERCIAL_RATES: readonly Role[] = ['supervisor', 'coordinator', 'admin', 'dispatcher'];
/** ALL staff plus service-provider logins (Book My Medicare): only what a provider needs for its leads. */
const WITH_PROVIDER: readonly Role[] = [...ALL, 'provider'];
/** Agents read calls and callbacks only through v_calls / v_callbacks; the
 *  tables also hold more (calls.raw: the provider's whole event). Patients and cases: domain/hidden-columns.ts. */
const NOT_AGENT = (roles: readonly Role[]): readonly Role[] => roles.filter((r) => r !== 'agent');

/** Who may read a table / view (rows are then filtered by RLS per role). Not listed = nobody. Provider logins may query the
 *  case-page tables; calls and clinical assessments are denied here, with RLS as a second wall. */
export const READ: Record<string, readonly Role[]> = {
  v_customer_feedback: ['agent', 'coordinator', 'supervisor', 'medical_desk', 'client_manager', 'client_clinical'],
  v_terms_documents: ALL,
  v_quote_acceptances: ['agent', 'telecaller', 'coordinator', 'dispatcher', 'supervisor', 'medical_desk', 'client_manager', 'client_clinical'],
  // hospital doctors: own workspace and own profile only (RLS profiles_ward_doctor_self), needed to sign in
  workspaces: [...WITH_PROVIDER, 'ward_doctor'], zones: WITH_PROVIDER, profiles: [...WITH_PROVIDER, 'ward_doctor'], services: WITH_PROVIDER, v_services: WITH_PROVIDER, templates: WITH_PROVIDER, sla_policies: WITH_PROVIDER, escalation_matrix: WITH_PROVIDER,
  patients: WITH_PROVIDER, cases: WITH_PROVIDER, case_items: WITH_PROVIDER, case_stage_history: WITH_PROVIDER, calls: NOT_AGENT(ALL), interactions: WITH_PROVIDER, callbacks: NOT_AGENT(WITH_PROVIDER),
  approvals: ALL, sla_timers: WITH_PROVIDER, complaints: WITH_PROVIDER, escalations: WITH_PROVIDER, assignments: WITH_PROVIDER, samples: WITH_PROVIDER, payments: WITH_PROVIDER, staff_locations: WITH_PROVIDER,
  qa_reviews: WITH_PROVIDER, notifications: [...WITH_PROVIDER, 'ward_doctor'], inbound_emails: WITH_PROVIDER,
  service_payment_alerts: [...OPS, 'supervisor'],
  hospital_locations: [...OPS, 'admin', 'supervisor', 'client_manager', 'client_clinical'],
  providers: WITH_PROVIDER, provider_zones: WITH_PROVIDER, case_referrals: WITH_PROVIDER, v_referrals: WITH_PROVIDER,
  discharge_assessments: ALL, v_assessments: ALL,
  patient_assessments: WITH_PROVIDER,
  patient_observations: ALL,
  case_handoffs: ALL,
  v_case_handoffs: ALL,
  payment_schedule: ALL, v_payment_schedule: ALL, partner_deployments: WITH_PROVIDER, v_deployments: WITH_PROVIDER, case_journey_history: WITH_PROVIDER,
  service_extension_reminders: [...OPS, 'supervisor'],
  mis_snapshots: ['supervisor', 'coordinator', 'client_manager', 'client_clinical'],
  audit_log: MANAGERS, access_log: MANAGERS, v_audit: MANAGERS, v_access: MANAGERS,
  // buying rates and imports: SecondMedic rate managers (and coordinators for the buying card); RLS narrows again.
  // Booking costs and margins are not tables here: only case_margins / margin_report return them.
  provider_rates: COMMERCIAL_RATES, rate_imports: RATE_MANAGERS, rate_unit_mappings: RATE_MANAGERS, service_price_history: ALL,
  vendor_offers: WITH_PROVIDER, vendor_price_imports: ['dispatcher', 'administrator'],
  // product details: staff see all; provider logins (Book My Medicare) only their categories (RLS, provider_product_knowledge)
  service_knowledge: WITH_PROVIDER,
  staff_reporting: ['admin', 'supervisor', 'coordinator'], v_staff_hierarchy: ['admin', 'supervisor', 'coordinator'],
  v_cases: WITH_PROVIDER, v_patients: WITH_PROVIDER, v_calls: ALL, v_callbacks: WITH_PROVIDER, v_assignments: WITH_PROVIDER, v_staff_locations: WITH_PROVIDER, v_escalations: WITH_PROVIDER, v_approvals: ALL, v_complaints: WITH_PROVIDER, v_whatsapp_chats: WITH_PROVIDER, v_email_threads: WITH_PROVIDER,
};

/** Who may write which table, by operation. Everything else changes only through RPCs (stage gates, pricing ...). */
export const WRITE: Record<string, Partial<Record<'insert' | 'update' | 'upsert' | 'delete', readonly Role[]>>> = {
  case_items: { insert: OPS, update: OPS, delete: OPS },
  partner_deployments: { update: ['agent', 'coordinator', 'supervisor', 'provider'] },
  security_mail_log: { insert: ['agent', 'coordinator', 'supervisor', 'admin'] },
  complaints: { insert: [...OPS, 'client_manager'], update: ['supervisor', 'coordinator', 'client_manager'] },
  escalations: { insert: [...OPS, ...FIELD_ROLES, 'client_manager', 'client_clinical', 'provider'], update: ['supervisor', 'coordinator', 'medical_desk', 'client_manager', 'client_clinical'] },
  escalation_matrix: { update: ['admin', 'supervisor', 'client_manager'], insert: ['admin', 'supervisor', 'client_manager'] },
  interactions: { insert: [...OPS, ...FIELD_ROLES, 'provider'] },
  notifications: { update: [...WITH_PROVIDER, 'ward_doctor'] },
  hospital_locations: { insert: ['admin', 'supervisor', 'client_manager'], update: ['admin', 'supervisor', 'client_manager'] },
  providers: { update: ['admin', 'client_manager'] },
  provider_zones: { insert: ['admin', 'coordinator', 'supervisor'], update: ['admin', 'coordinator', 'supervisor'], delete: ['admin', 'coordinator', 'supervisor'] },
  patients: { update: OPS },
  profiles: { update: WITH_PROVIDER },
  qa_reviews: { insert: ['supervisor'] },
  staff_locations: { insert: [...FIELD_ROLES, 'coordinator', 'supervisor'] },
  sla_policies: { update: ['admin', 'supervisor', 'client_manager'], insert: ['admin', 'supervisor', 'client_manager'] },
  templates: { insert: ['admin', 'supervisor'], update: ['admin', 'supervisor'] },
  workspaces: { update: ['admin', 'client_manager'] },
  zones: { insert: ['admin', 'supervisor'], update: ['admin', 'supervisor'], delete: ['admin', 'supervisor'] },
  callbacks: { insert: OPS },
  rate_unit_mappings: { insert: RATE_MANAGERS, update: RATE_MANAGERS, upsert: RATE_MANAGERS, delete: RATE_MANAGERS },
  vendor_offers: { insert: ['coordinator', 'supervisor', 'admin', 'dispatcher'], update: ['coordinator', 'supervisor', 'admin', 'dispatcher'], delete: ['coordinator', 'supervisor', 'admin', 'dispatcher'] },
};

/** Business actions and who may call them (each function checks again inside the database). */
export const RPC: Record<string, readonly Role[]> = {
  my_live_calls: [...OPS, 'admin'],
  customer_feedback_summary: ['agent', 'coordinator', 'supervisor', 'medical_desk', 'client_manager', 'client_clinical'],
  create_enquiry: OPS, advance_case: OPS, advance_stage: OPS, cancel_case: OPS, reopen_case: OPS, set_discount: OPS, confirm_booking: OPS,
  record_consent: OPS, callback_update: OPS, callback_close: OPS, set_my_availability: OPS,
  set_autodial: ['supervisor', 'admin', 'client_manager'], set_webhook_alert_hours: ['supervisor'], autodial_settings: [...OPS, 'admin', 'client_manager'], capture_feedback: OPS, trigger_patient_followup: OPS, set_report_status: [...OPS, 'lab_staff'],
  cleanup_whatsapp_autogen: ['admin', 'supervisor'],
  assign_staff: ['agent', 'supervisor', 'dispatcher'],
  reassign_staff: ['agent', 'supervisor', 'dispatcher'],
  field_update: [...FIELD_ROLES, 'coordinator', 'supervisor', 'dispatcher'],
  upsert_sample: [...OPS, 'lab_staff', ...FIELD_ROLES],
  record_payment: [...OPS, ...FIELD_ROLES, 'accounts'],
  record_refund: [...OPS],
  reconcile_payment: ['supervisor', 'coordinator', 'accounts'],
  override_payment_guard: ['supervisor', 'coordinator'],
  renew_service: ['agent', 'coordinator', 'supervisor'],
  case_amount_due: [...OPS, ...FIELD_ROLES],
  assign_reporting: ['admin', 'supervisor'],
  unassign_reporting: ['admin', 'supervisor'],
  set_nav_preset: ['admin'],
  set_business_dashboard_share: ['admin'],
  purge_archived_logs: MANAGERS,
  my_team: ['admin', 'supervisor', 'coordinator', 'dispatcher'],
  decide_approval: ['client_manager', 'client_clinical', 'supervisor', 'coordinator', 'admin'],
  request_rate_change: ['admin', 'supervisor'],
  submit_template: ['admin', 'supervisor'],
  update_referral: ['provider', 'field_staff', 'dispatcher', 'supervisor', 'client_manager', 'coordinator'],
  refer_case: ['agent', 'dispatcher'], // agent or dispatcher submits a case to a vendor (administrator passes)
  import_cases: ['supervisor', 'client_manager'],
  set_intake: OPS, set_item_scope: OPS, set_item_period: OPS, set_item_schedule: OPS, record_signoff: OPS, set_case_requirements: OPS, wrap_up_call: OPS, my_pending_wrapup: OPS, assign_coordinator: ['coordinator', 'supervisor'],
  schedule_validation: ['coordinator', 'supervisor', 'medical_desk'],
  record_validation: ['coordinator', 'supervisor', 'medical_desk', ...FIELD_ROLES],
  import_referral_updates: ['provider', 'field_staff', 'dispatcher', 'supervisor', 'client_manager'],
  provider_portal: ['provider','field_staff','dispatcher','supervisor','coordinator','agent','client_manager','client_clinical','medical_desk'],
  accept_provider_lead: ['provider','field_staff','dispatcher','supervisor','coordinator'],
  plan_provider_job: ['provider','field_staff','dispatcher','supervisor','coordinator'], update_provider_job: ['provider','field_staff','dispatcher','supervisor','coordinator'],
  set_location_sharing: ['provider', 'field_staff', 'dispatcher', 'supervisor', 'admin'],
  log_deployment: ['provider', 'field_staff', 'dispatcher', 'supervisor', 'client_manager'], set_payment_schedule: OPS,
  transition_metrics: ['supervisor', 'coordinator', 'client_manager', 'client_clinical'],
  care_plan_sheet: ['coordinator', 'field_staff', 'supervisor', 'medical_desk', 'client_manager', 'client_clinical'],
  case_gates: WITH_PROVIDER, render_template: ALL, log_access: WITH_PROVIDER,
  dashboard_kpis: ALL,
  // SQL mis_report aggregates collections.by_account by destination_account; pass through unchanged.
  mis_report: ['supervisor', 'coordinator', 'client_manager', 'client_clinical'],
  rate_import_check: RATE_MANAGERS, submit_rate_import: RATE_MANAGERS, set_provider_rate: RATE_MANAGERS, end_provider_rate: RATE_MANAGERS,
  save_rate_unit_mapping: RATE_MANAGERS,
  save_service_knowledge: RATE_MANAGERS, import_service_knowledge: RATE_MANAGERS,
  doctor_raise_requirement: ['ward_doctor'],
  doctor_form_options: ['ward_doctor'],
  my_ward_requests: ['ward_doctor'],
  ward_request_note: ['ward_doctor'],
  ward_request_move: ['ward_doctor'],
  refresh_case_prices: OPS, set_item_provider: COMMERCIAL, case_margins: COMMERCIAL, margin_report: COMMERCIAL,
  activated_cases_dashboard: ['coordinator', 'supervisor', 'administrator', 'client_manager', 'client_clinical', 'admin'],
  // who of these may open it is the admin's per-login switch, checked in can_view_business_dashboard()
  business_dashboard: ['supervisor', 'client_manager', 'client_clinical'],
  email_intake_decide: [...OPS, 'admin'],
  email_intake_settings_get: ['admin', 'supervisor', 'client_manager'],
  email_intake_settings_set: ['admin', 'client_manager'],
  set_vendor_offer: ['coordinator', 'supervisor', 'admin', 'dispatcher'],
  vendor_offers_for: WITH_PROVIDER,
  choose_item_vendor: ['agent', 'dispatcher', 'coordinator', 'supervisor'], // agent / coordinator / supervisor choose in Enquiry-Pricing; supervisor amends after booking (administrator passes)
  clear_item_vendor: ['agent', 'dispatcher', 'coordinator', 'supervisor'],
  choose_item_rate_vendor: ['agent', 'dispatcher', 'coordinator', 'supervisor'], // vendor with a buying rate, quoted at the rate-card price
  choose_custom_vendor: ['agent', 'dispatcher', 'supervisor'],
  // a service with no vendor offer for the area: the case goes to the Dispatcher, who finds one (no fixed vendor)
  ask_dispatcher_for_vendor: ['agent', 'telecaller', 'coordinator', 'supervisor', 'medical_desk'],
  case_vendor_matrix: OPS,
  assign_case_coordinator: ['coordinator', 'supervisor', 'admin'],
  claim_case_coordinator: ['coordinator'],
  coordinator_complete_review: ['coordinator'],
  pull_back_to_coordinator: ['coordinator', 'supervisor', 'admin', 'administrator'],
  record_quote_response: ['agent', 'coordinator'],
  // Booking or later -> back to Pricing so the agent can add services; returns to the Dispatcher when the customer accepts
  take_back_for_service_change: ['agent', 'supervisor', 'dispatcher'],
  // the case coordinator (or a supervisor) confirms the changed services before the revised quotation can be sent
  confirm_service_change: ['coordinator', 'supervisor'],
  set_provider_zones: ['admin', 'coordinator', 'supervisor'],
  confirm_assigned_person: ['agent', 'coordinator', 'dispatcher'],
  set_assigned_person: ['agent', 'coordinator', 'supervisor', 'dispatcher', 'provider'],
  provider_mark_reached: ['provider', 'dispatcher', 'coordinator', 'supervisor'],
  confirm_reached_patient: ['agent', 'coordinator'],
  resend_security_mail: ['agent', 'coordinator', 'supervisor'],
  save_patient_assessment: ['coordinator', 'supervisor', 'medical_desk'],
  coordinator_directory: ALL,
  agent_reassign_coordinator: ['agent', 'telecaller', 'coordinator', 'supervisor', 'admin', 'administrator', 'medical_desk'],
  send_back_to_coordinator: ['agent', 'telecaller', 'coordinator', 'supervisor', 'admin', 'administrator', 'medical_desk'],
  allow_extra_coordinator_round: ['supervisor', 'admin', 'administrator'],
  set_case_task: ALL,
  // permanent delete of a case + its patient (when no other case) + their log entries; the SQL allows administrators only
  purge_case: ['administrator'],
  upload_terms_document: ['admin', 'administrator'],
  admin_add_vendor: ['administrator', 'dispatcher'],
  archive_vendor: ['administrator', 'dispatcher'],
  restore_vendor: ['administrator', 'dispatcher'],
  vendor_price_import_check: ['dispatcher', 'administrator'],
  submit_vendor_price_import: ['dispatcher', 'administrator'],
  // the Android app's Firebase token: added after sign-in, removed on sign-out (services/push.ts sends to it)
  register_push_device: [...WITH_PROVIDER, 'ward_doctor'],
  unregister_push_device: [...WITH_PROVIDER, 'ward_doctor'],
};
/** Read-only actions that may ride in a batch. */
export const READ_RPC = new Set(['my_live_calls', 'customer_feedback_summary', 'provider_portal','case_gates', 'render_template', 'dashboard_kpis', 'mis_report', 'autodial_settings', 'transition_metrics', 'care_plan_sheet',
  'rate_import_check', 'vendor_price_import_check', 'case_margins', 'margin_report', 'my_pending_wrapup', 'case_amount_due', 'my_team', 'doctor_form_options', 'my_ward_requests', 'email_intake_settings_get', 'activated_cases_dashboard', 'vendor_offers_for', 'case_vendor_matrix', 'coordinator_directory', 'business_dashboard']);

const allowed = (roles: readonly Role[] | undefined, role: Role | null) => allows(roles, role);
const deny = (what: string) => new ApiError(403, `Your role does not allow ${what}. Ask a supervisor.`);

// Ship 3: a provider-linked field_staff login is a partner (it replaces the old provider login). RLS already scopes
// its rows to its own provider; here it is also kept out of internal confidential tables and clinical/finance actions.
const PARTNER_DENY_TABLES = new Set(['calls', 'v_calls', 'discharge_assessments', 'v_assessments', 'payment_schedule', 'v_payment_schedule', 'patient_observations']);
const PARTNER_DENY_RPC = new Set(['record_validation', 'care_plan_sheet']);
// Provider-job actions a field_staff login may use only when it is linked to a provider (a partner); internal field staff cannot.
const PARTNER_ONLY_RPC = new Set(['update_referral', 'import_referral_updates', 'accept_provider_lead', 'plan_provider_job', 'update_provider_job', 'set_location_sharing', 'log_deployment']);
const partnerTableBlocked = (u: Ctx['user'], t: string | undefined) => u.role === 'field_staff' && !!u.providerId && !!t && PARTNER_DENY_TABLES.has(t);
const partnerRpcBlocked = (u: Ctx['user'], fn: string | undefined) => u.role === 'field_staff' && !!u.providerId && !!fn && PARTNER_DENY_RPC.has(fn);
const fieldOnlyPartnerRpc = (u: Ctx['user'], fn: string | undefined) => u.role === 'field_staff' && !u.providerId && !!fn && PARTNER_ONLY_RPC.has(fn);

/** Postgres error -> the message the screen shows (RPCs raise readable business messages). */
export function dbMessage(e: unknown): ApiError | null {
  const pg = e as { code?: string; message?: string };
  if (e instanceof QueryError) return new ApiError(400, e.message);
  if (!pg || typeof pg.code !== 'string') return null;
  if (pg.code === 'P0001') {
    const msg = String(pg.message || '');
    if (msg.includes('already assigned to') || msg.includes('Conflict:')) return new ApiError(409, msg);
    return new ApiError(400, msg);
  }
  if (pg.code === '42501') return new ApiError(403, 'Not allowed: ' + String(pg.message).replace(/^new row violates /, ''));
  if (pg.code === '23505') {
    const msg = String(pg.message || '');
    if (msg.includes('already assigned to')) return new ApiError(409, msg);
    if (msg.includes('idx_assignments_unique_active_task')) return new ApiError(409, 'This task is already assigned. Use Reassign.');
    if (msg.includes('idx_assignments_unique_active_backup')) return new ApiError(409, 'A backup is already assigned for this task. Only 1 backup allowed.');
    if (msg.includes('mobile')) return new ApiError(409, 'A patient with this mobile number already exists.');
    if (msg.includes('case_no')) return new ApiError(409, 'Case number already exists. Please submit again.');
    return new ApiError(409, 'That record already exists.');
  }
  if (pg.code === '23514' && String(pg.message || '').includes('max_10_digits')) return new ApiError(400, PHONE_TOO_LONG);
  if (pg.code === '23514' || pg.code === '23502') return new ApiError(400, 'Invalid value: ' + String(pg.message));
  if (pg.code.startsWith('23')) return new ApiError(409, 'Record conflicts with existing data.');
  if (pg.code === '22P02' || pg.code === '22007' || pg.code === '22008' || pg.code === '22003') return new ApiError(400, 'Invalid value: ' + String(pg.message));
  if (pg.code === '42703' || pg.code === '42P01' || pg.code === '42883') return new ApiError(400, String(pg.message));
  return null;
}
const wrap = (e: unknown): never => { throw dbMessage(e) ?? e; };

async function runSelect(tx: Tx, spec: QuerySpec, userRole?: Role | null) {
  checkHiddenColumns(userRole, spec);
  const q = buildQuery({ ...spec, op: 'select' }, 'raw');
  const rows = await tx.unsafe(q.text, q.params as never[]);
  const count = q.countText ? Number((await tx.unsafe(q.countText, q.countParams as never[]))[0]?.n ?? 0) : null;
  maskAgentPhones(userRole, spec.table, rows);
  if (userRole === 'provider' || userRole === 'field_staff') {
    const t = spec.table;
    if (t === 'services' || t === 'v_services') {
      for (const r of rows as Record<string, unknown>[]) {
        if ('price' in r) {
          const p = Number(r.price);
          if (!('b2b_rate' in r) || r.b2b_rate == null) {
            r.b2b_rate = p > 0 ? Math.round(p * 0.70 * 100) / 100 : null;
          }
          r.price = null;
        }
        if ('tax_basis' in r) r.tax_basis = null;
      }
    } else if (t === 'case_items') {
      for (const r of rows as Record<string, unknown>[]) {
        if ('unit_price' in r) r.unit_price = null;
        if ('line_total' in r) r.line_total = null;
        if ('surcharge' in r) r.surcharge = null;
      }
    } else if (t === 'cases' || t === 'v_cases') {
      for (const r of rows as Record<string, unknown>[]) {
        if ('total' in r) r.total = null;
        if ('discount_total' in r) r.discount_total = null;
        if ('net_total' in r) r.net_total = null;
        if ('discount_pct' in r) r.discount_pct = null;
        if ('tax_amount' in r) r.tax_amount = null;
      }
    }
  }
  return shape(spec, rows as unknown as Record<string, unknown>[], count);
}

async function runRpc(tx: Tx, fn: string, args: Record<string, unknown>) {
  const keys = Object.keys(args ?? {});
  const text = fn === 'my_team'
    ? `select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) as r from ${ident(fn)}(${keys.map((k, i) => `${ident(k)} => $${i + 1}`).join(', ')}) t`
    : `select ${ident(fn)}(${keys.map((k, i) => `${ident(k)} => $${i + 1}`).join(', ')}) as r`;
  // a list of objects (e.g. import_cases rows) is a jsonb argument; plain lists stay Postgres arrays (text[] / uuid[])
  const param = (v: unknown) => (Array.isArray(v) && v.some((x) => x !== null && typeof x === 'object') ? tx.json(v as never) : toParam(v, 'raw'));
  const [row] = await tx.unsafe(text, keys.map((k) => param(args[k])) as never[]);
  return row?.r ?? (fn === 'my_team' ? [] : null);
}

export interface BatchOp { kind?: 'select' | 'rpc'; spec?: QuerySpec; fn?: string; args?: Record<string, unknown> }

/** Several reads in one transaction. A failed read fails only itself (the batch is retried one by one). */
export async function batch(c: Ctx, body: { ops?: BatchOp[] }) {
  const ops = Array.isArray(body?.ops) ? body.ops : [];
  if (!ops.length) return { results: [] };
  if (ops.length > 40) throw new ApiError(400, 'Too many reads in one batch (max 40)');
  for (const op of ops) {
    if (op.kind !== 'rpc' && op.spec && op.spec.op && op.spec.op !== 'select') throw new ApiError(400, 'Only reads can be batched');
  }
  // A read this role may not make fails only itself: the screen's other reads (and the sidebar's) still load.
  // It used to fail the whole batch with 403, so one badge or panel the role could not read left a tab blank.
  const denied = ops.map((op) => {
    if (op.kind === 'rpc') return !op.fn || !READ_RPC.has(op.fn) || !allowed(RPC[op.fn], c.user.role) || partnerRpcBlocked(c.user, op.fn) || fieldOnlyPartnerRpc(c.user, op.fn) ? deny(`"${op.fn}"`).message : null;
    const t = op.spec?.table;
    return !t || !allowed(READ[t], c.user.role) || partnerTableBlocked(c.user, t) ? deny(`reading "${t}"`).message : null;
  });
  const allowedOps = ops.filter((_, i) => !denied[i]);
  const merge = (answers: { data: unknown; count: number | null; error: string | null }[]): { data: unknown; count: number | null; error: string | null }[] => {
    let k = 0;
    return denied.map((msg) => (msg ? { data: null, count: null, error: msg } : answers[k++]));
  };
  if (!allowedOps.length) throw new ApiError(403, denied[0]!);
  const callingConfigured = allowedOps.some(op => op.kind === 'rpc' && op.fn === 'autodial_settings')
    ? missingCallingSettings(await moEnv(c.env, c.sql)).length === 0 : undefined;
  const run = (tx: Tx, op: BatchOp) => (op.kind === 'rpc' ? runRpc(tx, op.fn!, op.args ?? {}).then((data) => ({
    data: op.fn === 'autodial_settings' ? { ...data, calling_configured: callingConfigured } : data,
    count: null, error: null,
  })) : runSelect(tx, op.spec!, c.user.role));
  type Answer = { data: unknown; count: number | null; error: string | null };
  try {
    const results = await readAsUser(c.sql, c.user.id, async (tx) => {
      const out: Answer[] = [];
      for (const op of allowedOps) out.push(await run(tx, op) as Answer);
      return out;
    });
    return { results: merge(results) };
  } catch {
    // one bad read aborted the transaction: answer each read on its own, so the others still show
    const results: Answer[] = [];
    for (const op of allowedOps) {
      try { results.push(await readAsUser(c.sql, c.user.id, (tx) => run(tx, op)) as Answer); }
      catch (e) { results.push({ data: null, count: null, error: (dbMessage(e) ?? new ApiError(500, 'Could not load')).message }); }
    }
    return { results: merge(results) };
  }
}

/** One write. Returns the shaped result and the changed tables (for live updates). */
export async function write(c: Ctx, table: string, spec: QuerySpec) {
  const op = spec?.op;
  if (!op || op === 'select') {
    if (!allowed(READ[table], c.user.role) || partnerTableBlocked(c.user, table)) throw deny(`reading "${table}"`);
    const r = await readAsUser(c.sql, c.user.id, (tx) => runSelect(tx, { ...spec, table }, c.user.role)).catch(wrap);
    return { body: r, changed: [] as string[] };
  }
  if (!allowed(WRITE[table]?.[op], c.user.role) || partnerTableBlocked(c.user, table)) throw deny(`changing "${table}"`);
  checkHiddenColumns(c.user.role, { ...spec, table });
  const q = buildQuery({ ...spec, table }, 'raw');
  const { result, changed } = await asUser(c.sql, c.user.id, async (tx) => tx.unsafe(q.text, q.params as never[])).catch(wrap);
  maskAgentPhones(c.user.role, table, result);
  return { body: shape({ ...spec, table }, result as unknown as Record<string, unknown>[], null), changed };
}

async function enforceRateImportRules(tx: Tx, fn: string, args: Record<string, unknown>, user: { workspaceId: string | null }) {
  const rows = Array.isArray(args.p_rows) ? (args.p_rows as Record<string, unknown>[]) : [];
  if (rows.length === 0) return;

  const wsRow = user.workspaceId ? { ws: user.workspaceId } : (await tx.unsafe<{ ws: string }[]>('select me_ws() as ws'))[0];
  const wsId = wsRow?.ws;
  if (!wsId) return;

  const catalogue = (await tx.unsafe(
    'select id, code, name, unit, category, active from services where workspace_id = $1',
    [wsId]
  )) as ServiceCatalogueItem[];

  const overrides = (await tx.unsafe(
    'select service_name, unit, unit_key, code from rate_unit_mappings where workspace_id = $1',
    [wsId]
  )) as LearnedMapping[];

  const assignedCodes = new Set<string>(catalogue.map((s) => String(s.code || '').toUpperCase()));

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const rowNum = r.row ?? i + 1;
    const ns = (r.new_service && typeof r.new_service === 'object') ? (r.new_service as Record<string, unknown>) : null;
    const name = String(ns?.name || r.service_name || '').trim();

    const derived = deriveUnit(
      {
        row: rowNum as number,
        unit: r.unit,
        service_type: r.service_type,
        category: r.category,
        b2b: r.b2b,
        b2c: r.b2c,
        service_name: name,
      },
      { overrides },
      catalogue
    );

    if (ns) {
      const unitOverride = Boolean(ns.unit_override || r.unit_override);
      if (!unitOverride) {
        if (derived.unitLabel) {
          ns.unit = derived.unitLabel;
          r.unit = derived.unitLabel;
        } else if (!ns.unit && !r.unit) {
          throw new ApiError(400, `Row ${rowNum}: unit not found in file`);
        }
      } else {
        if (!ns.unit && !r.unit) {
          throw new ApiError(400, `Row ${rowNum}: unit not found in file`);
        }
        if (!r.unit) r.unit = ns.unit;
      }

      const codeOverride = Boolean(ns.code_override || r.code_override);
      const uKey = parseUnitText(String(ns.unit || r.unit))?.unitKey || null;
      if (!codeOverride) {
        const derivedCode = deriveCode(name, uKey, catalogue, assignedCodes, String(ns.unit || r.unit || ''));
        ns.code = derivedCode.code;
        r.service_code = derivedCode.code;
      }
      if (ns.code) {
        assignedCodes.add(String(ns.code).toUpperCase());
      }

      if (fn === 'submit_rate_import' && (unitOverride || codeOverride) && name && ns.unit) {
        await tx.unsafe(
          `insert into rate_unit_mappings (workspace_id, service_name, unit, unit_key, code, updated_at)
           values ($1, $2, $3, $4, $5, now())
           on conflict (workspace_id, service_name) do update
           set unit = excluded.unit, unit_key = excluded.unit_key, code = coalesce(excluded.code, rate_unit_mappings.code), updated_at = now()`,
          [wsId, name, String(ns.unit), uKey || String(ns.unit), ns.code ? String(ns.code) : null]
        );
      }
    } else if (!r.service_id && !r.service_code && (r.b2b || r.b2c)) {
      if (!r.unit && derived.unitLabel) {
        r.unit = derived.unitLabel;
      }
    }
  }
}

// Security mail for hospital-pickup caretaker on Home cases
import { sendSecurityMail } from './security-mail.js';

export async function rpc(c: Ctx, fn: string, args: Record<string, unknown>) {
  if (!allowed(RPC[fn], c.user.role) || partnerRpcBlocked(c.user, fn) || fieldOnlyPartnerRpc(c.user, fn)) throw deny(`"${fn}"`);
  if (fn === 'rate_import_check') {
    const result = await readAsUser(c.sql, c.user.id, async (tx) => {
      await enforceRateImportRules(tx, fn, args, c.user);
      return runRpc(tx, fn, args ?? {});
    }).catch(wrap);
    return { body: { data: result }, changed: [] as string[] };
  }
  if (fn === 'submit_rate_import') {
    const { result, changed } = await asUser(c.sql, c.user.id, async (tx) => {
      await enforceRateImportRules(tx, fn, args, c.user);
      return runRpc(tx, fn, args ?? {});
    }).catch(wrap);
    return { body: { data: result }, changed };
  }
  if (READ_RPC.has(fn)) {
    const result = await readAsUser(c.sql, c.user.id, (tx) => runRpc(tx, fn, args ?? {})).catch(wrap);
    if (fn === 'autodial_settings') result.calling_configured = missingCallingSettings(await moEnv(c.env, c.sql)).length === 0;
    return { body: { data: result }, changed: [] as string[] };
  }
  const { result, changed } = await asUser(c.sql, c.user.id, (tx) => runRpc(tx, fn, args ?? {})).catch(wrap);

  // Trigger security mail for hospital-pickup caretaker assignments
  if ((fn === 'confirm_assigned_person' || fn === 'set_assigned_person' || fn === 'resend_security_mail') && result?.data) {
    const deploymentId = (args?.p_deployment as string) || (args?.p as Record<string, unknown>)?.deployment_id;
    if (deploymentId) {
      // Fire and forget - don't block the RPC response
      sendSecurityMail(c.env, String(deploymentId)).catch((e) => {
        console.error('Security mail send failed:', e);
      });
    }
  }

  return { body: { data: result }, changed };
}
