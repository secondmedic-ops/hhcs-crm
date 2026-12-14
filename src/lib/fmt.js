// Formatting helpers (IST, INR, durations, labels)
const TZ = 'Asia/Kolkata';

export const inr = (n, opts = {}) => n == null || n === '' ? '–'
  : '₹' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: opts.decimals ?? (Number(n) % 1 ? 2 : 0), minimumFractionDigits: opts.decimals ?? (Number(n) % 1 ? 2 : 0) });

export const num = (n) => (n == null ? '–' : Number(n).toLocaleString('en-IN'));
export const pct = (n, d = 0) => (n == null || isNaN(n) ? '–' : `${Number(n).toFixed(d)}%`);

export const time = (d) => d ? new Date(d).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: TZ }) : '–';
export const date = (d) => d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', timeZone: TZ }) : '–';
export const dateLong = (d) => d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: TZ }) : '–';
export const dateTime = (d) => d ? `${date(d)} · ${time(d)}` : '–';

// Date-only columns (Postgres `date`): the Worker sends 'YYYY-MM-DD', the browser demo a Date at UTC midnight.
// Read and shown as the calendar day itself, never through a time zone, so no day shift anywhere.
export const dayStr = (v) => {
  if (!v) return '';
  if (v instanceof Date) return isNaN(v) ? '' : v.toISOString().slice(0, 10);
  const m = String(v).match(/^\d{4}-\d{2}-\d{2}/);
  return m ? m[0] : '';
};
export const isDay = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return false;
  const [y, mo, d] = s.split('-').map(Number);
  const x = new Date(Date.UTC(y, mo - 1, d));
  return x.getUTCFullYear() === y && x.getUTCMonth() === mo - 1 && x.getUTCDate() === d;
};
export const dayLong = (v) => {
  const s = dayStr(v);
  if (!s) return '–';
  const [y, mo, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d)).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
};

export function ago(d, now = Date.now()) {
  if (!d) return '–';
  let s = Math.round((now - new Date(d).getTime()) / 1000);
  if (s < 0 && s > -60) s = 0;
  if (s < 5 && s >= 0) return 'just now';
  const a = Math.abs(s);
  const str = a < 60 ? `${a}s` : a < 3600 ? `${Math.round(a / 60)}m` : a < 86400 ? `${Math.floor(a / 3600)}h ${Math.round((a % 3600) / 60)}m` : `${Math.round(a / 86400)}d`;
  return s >= 0 ? `${str} ago` : `in ${str}`;
}

// "04:31"
export const dur = (sec) => sec == null ? '–' : `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`;

// countdown to a deadline: "07:42" or "-02:10" when overdue
export function countdown(due, now = Date.now()) {
  if (!due) return null;
  const s = Math.round((new Date(due).getTime() - now) / 1000);
  const a = Math.abs(s);
  const h = Math.floor(a / 3600), m = Math.floor((a % 3600) / 60), sec = a % 60;
  const body = h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  return { text: (s < 0 ? '−' : '') + body, overdue: s < 0, seconds: s };
}

export const STAGES = ['enquiry', 'pricing', 'booking', 'deployment', 'completion', 'payment', 'closure'];
export const STAGE_LABEL = {
  enquiry: 'Enquiry', pricing: 'Pricing', booking: 'Booking', deployment: 'Deployment', completion: 'Completion',
  payment: 'Payment', closure: 'Closure', closed: 'Closed', cancelled: 'Cancelled',
};
export const HOLDER_LABEL = {
  agent: 'Agent', coordinator: 'Coordinator', dispatcher: 'Dispatcher', doctor: 'Doctor', field: 'Field Staff',
};
export const STEP_LABEL = {
  E1: 'Enquiry created', E2: 'Coordinator assessment', E3: 'Bedside review',
  P1: 'Rate card & partner', P2: 'Discount approval', P3: 'Sent back to coordinator', P4: 'Quote sent', P5: 'Patient decision',
  B1: 'Leads routed', B2: 'Partner accepts & assigns', B3: 'Confirm assigned person',
  D1: 'Visit / deliver equipment', D2: 'Partner marks reached', D3: 'Agent confirms arrival',
  C1: 'Service running & renewals',
  Y1: 'Collect payment', Y2: 'Payment override', Y3: 'Reconcile payment',
  Z1: 'Equipment pickup / close partner leads', Z2: 'Final payment', Z3: 'Feedback & close',
  E3_done: 'Review complete', P5_done: 'Quote accepted', B3_done: 'Booking confirmed', D3_done: 'Arrival confirmed', Y1_done: 'Payment collected',
};
export const SLA_LABEL = {
  call_answer: 'Call answer', missed_callback: 'Missed-call callback', ack: 'Acknowledgement', quote: 'Quote shared', provider_accept: 'Provider accepts lead',
  booking: 'Booking confirmation', arrival_urgent: 'Arrival (urgent)', arrival_slot: 'Arrival (slot)',
  complaint_ack: 'Complaint ack', complaint_resolve: 'Complaint resolution', critical_finding: 'Critical finding',
};
export const ROLE_LABEL = {
  agent: 'Contact centre agent', coordinator: 'coordinator', dispatcher: 'Dispatcher', supervisor: 'Supervisor', field_staff: 'Field staff',
  medical_desk: 'Medical desk', client_manager: 'Hinduja management', client_clinical: 'Hinduja clinical', admin: 'Platform admin', provider: 'Service provider',
  administrator: 'Administrator', phlebotomist: 'Phlebotomist', nurse: 'Nurse', physiotherapist: 'Physiotherapist', icu_nurse: 'ICU / Critical-care nurse', eldercare_attendant: 'Elder-care attendant', delivery_executive: 'Delivery / Pickup executive', doctor: 'Doctor', ward_doctor: 'Hospital doctor', telecaller: 'Tele-calling agent', lab_staff: 'Lab / Sample-tracking staff', accounts: 'Accounts / Billing',
};
export const DEPARTMENTS = [
  ['administrator', 'Administration', 'Full access: everything supervisors, Hinduja management and the platform admin can do; creates staff of any role.'],
  ['agent', 'Contact centre', 'Calls and WhatsApp, new enquiries, quotes, the callback queue. Plays recordings of their own and unassigned calls. Sees full numbers on calls and callbacks, masked phone numbers elsewhere.'],
  ['coordinator', 'Coordination', 'All active cases, booking, field and hospital-visit assignment, reconciliation.'],
  ['dispatcher', 'Dispatch', 'Dispatcher role (SecondMedic staff): case dispatch, partner coordination, manpower and equipment allocation.'],
  ['supervisor', 'Supervision', 'Everything operational: recordings, QA, MIS, audit, controlled export.'],
  ['field_staff', 'Field team', 'Only their assigned visits: check-in, samples, payment collection, hospital validation visits.'],
  ['phlebotomist', 'Phlebotomy team', 'Home sample collection, tube barcoding and cold-chain lab handover.'],
  ['nurse', 'Nursing team', 'Home nursing, injections, wound dressing, vitals and medication administration.'],
  ['physiotherapist', 'Physiotherapy', 'Home physiotherapy sessions, rehab and mobility exercises.'],
  ['icu_nurse', 'ICU / Critical care', 'Intensive Care@Home, ventilator support, tracheostomy and critical monitoring.'],
  ['eldercare_attendant', 'Elder care', 'Bedside attendant, hygiene, assisted feeding and senior companion care.'],
  ['delivery_executive', 'Logistics & Delivery', 'Medicine delivery, medical equipment drop/pickup, and sample transport.'],
  ['doctor', 'Doctors', 'Home doctor visits, clinical assessments, prescriptions and teleconsults.'],
  ['ward_doctor', 'Hospital doctors', 'Raises post-discharge Care@Home requirements from the hospital ward; sees only own requests.'],
  ['telecaller', 'Tele-calling', 'Calls, enquiries, quotes, and callbacks.'],
  ['lab_staff', 'Lab / Sample tracking', 'Sample accessioning, test tracking, report upload and release.'],
  ['accounts', 'Accounts & Billing', 'Payment collection, receipt generation, reconciliation and billing ledger.'],
  ['medical_desk', 'Medical desk', 'Clinical triage and escalations.'],
  ['client_manager', 'Hinduja management', 'Full visibility, approvals (discounts, rate card, templates), export.'],
  ['client_clinical', 'Hinduja clinical', 'Clinical records, escalations, MIS.'],
  ['admin', 'Platform admin', 'SecondMedic configuration and users only; no patient data.'],
  ['provider', 'Service partners', 'Partner staff (for example Book My Medicare): only the leads sent to their partner, never calls or recordings.'],
];
export const CHANNEL_LABEL = { phone: 'Phone', whatsapp: 'WhatsApp', sms: 'SMS', email: 'Email', chat: 'Chat', note: 'Note', system: 'System', crm_edit: 'CRM edit', field: 'Field', lab: 'Lab', payment: 'Payment', walkin: 'Walk-in', referral: 'Referral' };
export const TASK_LABEL = {
  visit: 'Visit',
  phlebotomy: 'Sample collection (Phlebo)',
  nursing: 'Nursing',
  physio: 'Physio session',
  icu_care: 'ICU care',
  eldercare: 'Eldercare shift',
  delivery: 'Delivery',
  pickup: 'Pickup',
  doctor_visit: 'Doctor visit',
  ecg: 'ECG',
  xray: 'Portable X-ray',
};
export const TASK_SKILL = {
  visit: 'visit',
  phlebotomy: 'phlebotomy',
  nursing: 'nursing',
  physio: 'physio',
  icu_care: 'icu_care',
  eldercare: 'eldercare',
  delivery: 'delivery',
  pickup: 'pickup',
  doctor_visit: 'doctor',
  ecg: 'ecg',
  xray: 'xray',
};
// referring source when the channel is Referral (stored as shown; check in 20261015210000_referral_source_options)
/** Call outcomes (calls.disposition): the fixed list agents pick from after every connected call (wrap_up_call checks it). */
export const CALL_OUTCOMES = [['booked', 'Booked'], ['quote_sent', 'Quote sent'], ['callback_requested', 'Callback requested'], ['info_only', 'Information only'],
  ['wrong_number', 'Wrong number'], ['no_response', 'No response'], ['test_internal', 'Test / internal']];
const AUTO_OUTCOME = { missed: 'Missed (automatic)', abandoned: 'Abandoned (automatic)', failed: 'Not connected (automatic)' };
export const outcomeLabel = (v) => (v ? Object.fromEntries(CALL_OUTCOMES)[v] || AUTO_OUTCOME[v] || String(v).replace(/_/g, ' ') : null);
export const REFERRAL_SOURCES = ['ICU', 'Doctor', 'Nursing Team', 'Other'];
export const CHANNELS = [['phone', 'Phone'], ['whatsapp', 'WhatsApp'], ['email', 'Email'], ['chat', 'Chat'], ['walkin', 'Walk-in'], ['referral', 'Referral']];
export const REFERRAL_OPTIONS = [
  ['Doctor', 'Doctor'],
  ['Nursing Team / Internal Nurse', 'Nursing Team / Internal Nurse'],
  ['ICU / Pamphlet Advertisement', 'ICU / Pamphlet Advertisement'],
  ['Other', 'Other'],
];

export const initials = (name = '') => name.replace(/^(Mr\.|Mrs\.|Ms\.|Dr\.)\s*/i, '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();

// IST day range helpers → ISO strings
export function istDayRange(offsetDays = 0, spanDays = 1) {
  const now = new Date(Date.now() + 5.5 * 3600e3);
  now.setUTCHours(0, 0, 0, 0);
  const start = new Date(now.getTime() - 5.5 * 3600e3 + offsetDays * 86400e3);
  const end = new Date(start.getTime() + spanDays * 86400e3);
  return [start.toISOString(), end.toISOString()];
}
export const istDateStr = (offsetDays = 0) => new Date(Date.now() + 5.5 * 3600e3 + offsetDays * 86400e3).toISOString().slice(0, 10);

// Service ending reminders (migration service_end_reminders): rental products run for a fixed duration and are never
// reminded about; the same list as is_product_category() in SQL.
export const PRODUCT_CATEGORIES = ['equipment', 'beds', 'consumables'];
export const isProduct = (item) => PRODUCT_CATEGORIES.includes(item?.category);
export const CAT_LABEL = {
  lab: 'Sample collection',
  xray: 'Portable X-ray',
  ecg: 'ECG at home',
  visit: 'Visit charges',
  nursing: 'Nursing',
  physio: 'Physiotherapy',
  attendant: 'Care attendant',
  equipment: 'Medical equipment',
  beds: 'Hospital beds',
  consumables: 'Consumables',
  other: 'Other'
};

/** Quote split for the Services / Equipment tables, from the SQL line totals (included lines only): service subtotal,
 *  equipment subtotal before the under-30-days extra, and that 15% extra. The three add up to cases.subtotal. */
export function quoteSplit(items) {
  const cents = (n) => Math.round(Number(n || 0) * 100);
  let svc = 0, eqp = 0, extra = 0;
  for (const it of items || []) {
    if (it.excluded) continue;
    if (isProduct(it)) { eqp += cents(it.line_total) - cents(it.surcharge); extra += cents(it.surcharge); }
    else svc += cents(it.line_total);
  }
  return { svc: svc / 100, eqp: eqp / 100, extra: extra / 100 };
}
const ENDING_STAGES_OFF = ['enquiry', 'pricing', 'closed', 'cancelled'];
/** Whole days from today (IST) to a service line's inclusive end date; null for products, dropped lines, lines with no
 *  period, cases not yet booked or finished, and lines already ended. */
export function daysToServiceEnd(item, stage) {
  const end = dayStr(item?.service_end_on);
  if (!end || item.excluded || PRODUCT_CATEGORIES.includes(item.category) || ENDING_STAGES_OFF.includes(stage)) return null;
  const days = Math.round((Date.parse(end) - Date.parse(istDateStr())) / 86400e3);
  return days >= 0 ? days : null;
}
// Service period (migration case_item_service_period): rate-card items charged by time take a period in days and SQL
// works out the quantity; the same rule as period_qty() returning a value.
export const unitKey = (unit) => (unit || '').trim().toLowerCase().replace(/^per\s+/, '');
export function isTimed(s) {
  if (!s) return false;
  const u = unitKey(s.unit);
  const cat = (s.category || '').trim().toLowerCase();
  if (u === 'shift' || u === 'day' || u === 'month') return true;
  return (u === '12 hours' || u === '24 hours') && ['nursing', 'eldercare', 'caretaker_attendant'].includes(cat);
}
export const PERIOD_PRESETS = [7, 15, 30];
/** Inclusive days from a requested start to a requested end date, or null when either is missing or the span is not 1-365. */
export function daySpan(start, end) {
  if (!isDay(start) || !isDay(end)) return null;
  const n = Math.round((Date.parse(end) - Date.parse(start)) / 86400e3) + 1;
  return n >= 1 && n <= 365 ? n : null;
}

export const endsInLabel = (days) => (days === 0 ? 'Ends today' : days === 1 ? 'Ends tomorrow' : `Ends in ${days} days`);

export const toLocalInput = (d) => {
  if (!d) return '';
  const x = new Date(new Date(d).getTime() + 5.5 * 3600e3);
  return x.toISOString().slice(0, 16);
};
export const fromLocalInput = (s) => (s ? new Date(s + ':00+05:30').toISOString() : null);
