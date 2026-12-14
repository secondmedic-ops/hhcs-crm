// 360-degree case view (proposal slide 8): stage gates, locked rate card and discount governance,
// booking, field dispatch, chain of custody, payments, unified timeline and audit, with an AI brief.
import ProviderProgress from '../components/ProviderProgress.jsx';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { db, q, rpc } from '../lib/db.js';
import { useLoad, useNow } from '../lib/hooks.js';
import { useAuth } from '../lib/auth.jsx';
import { sendQuote, sendMessage, sendWhatsAppChat, aiBrief, aiRephrase, recordingUrl, confirmAssignedPerson, setAssignedPerson, pullBackToCoordinator } from '../lib/api.js';
import { useDial } from '../lib/useDial.js';
import {
  inr, ago, time, date, dateTime, dur, STAGES, STAGE_LABEL, HOLDER_LABEL, STEP_LABEL, SLA_LABEL, CHANNEL_LABEL, toLocalInput, fromLocalInput, dayStr, dayLong, isDay, REFERRAL_SOURCES,
  daysToServiceEnd, endsInLabel, isTimed, unitKey, isProduct, quoteSplit, istDateStr,
} from '../lib/fmt.js';
import Icon, { channelIcon } from '../components/icons.jsx';
import { useCalls, LiveCallBar } from '../components/CallCenter.jsx';
import { LeadActions, RefBadge } from './Leads.jsx';
import { TransitionPanel } from './Transition.jsx';
import { WhatsAppChat } from '../components/WhatsAppChat.jsx';
import CaseMargins from '../components/CaseMargins.jsx';
import FinalInvoiceModal from '../components/FinalInvoiceModal.jsx';
import { downloadQuotationPdf, generateQuotationPdfBytes } from '../lib/pdf.js';
import PartnerSelection from '../components/PartnerSelection.jsx';
import ServiceSelect from '../components/ServiceSelect.jsx';
import { pickupSummary } from '../lib/enquiry-items.js';
import { serviceGroup } from '../lib/service-groups.js';
import PatientAssessment from '../components/PatientAssessment.jsx';
import AssessmentHistory from '../components/AssessmentHistory.jsx';
import {
  Panel, Button, Badge, StageBadge, SlaBadge, PriorityBadge, Countdown, AiTag, Tabs, Modal, Field, Input, PhoneInput, Select, Textarea,
  Segmented, Confirm, Empty, TableSkeleton, Skeleton, ErrorNote, useToast, useAction,
} from '../components/ui.jsx';
import { AIRephraseTextarea } from '../components/AIRephraseTextarea.jsx';

const LIVE = ['cases', 'interactions', 'case_items', 'assignments', 'samples', 'payments', 'approvals', 'escalations', 'complaints', 'calls', 'case_referrals', 'discharge_assessments', 'partner_deployments', 'patient_assessments', 'case_handoffs'];
const DASH = '–';
const QUOTE_KIND = { draft: ['', 'Draft'], pending_approval: ['warn', 'Awaiting approval'], approved: ['ok', 'Approved'], rejected: ['danger', 'Rejected'], sent: ['accent', 'Sent'] };
const PAY_KIND = { unpaid: ['', 'Unpaid'], partial: ['warn', 'Part paid'], paid: ['accent', 'Paid, not reconciled'], reconciled: ['ok', 'Reconciled'], refund: ['danger', 'Refund'], waived: ['info', 'Waived'] };
const ASG_KIND = { assigned: 'info', en_route: 'warn', started: 'warn', checked_in: 'accent', reached: 'accent', collected: 'accent', handed_to_lab: 'ok', completed: 'ok', cancelled: '', reassigned: '' };
const ASG_LABEL = { assigned: 'Assigned', en_route: 'En route', started: 'Started', checked_in: 'Checked in', reached: 'Reached', collected: 'Collected', handed_to_lab: 'Handed to lab', completed: 'Completed', cancelled: 'Cancelled', reassigned: 'Reassigned' };
const HANDOFF_ROLES = [
  ['agent', 'Agent'],
  ['coordinator', 'Coordinator'],
  ['dispatcher', 'Dispatcher'],
  ['doctor', 'Doctor'],
  ['field', 'Field Staff'],
];
const TASK_LABEL = {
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
const TASK_SKILL = {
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
const CAT_TASK = {
  lab: 'phlebotomy', ecg: 'ecg', xray: 'xray', nursing: 'nursing', physio: 'physio',
  icu: 'icu_care', eldercare: 'eldercare', equipment: 'delivery', consumables: 'delivery', visit: 'visit',
  caretaker_attendant: 'eldercare', ambulance: 'delivery',
};
const CAT_LABEL = {
  lab: 'Sample collection', xray: 'Portable X-ray', ecg: 'ECG at home', visit: 'Visit charge',
  nursing: 'Nursing', physio: 'Physiotherapy', beds: 'Hospital beds', eldercare: 'Elder care',
  homecare: 'Care@Home', equipment: 'Equipment', icu: 'ICU setup', consumables: 'Consumables', other: 'Other',
  caretaker_attendant: 'Caretaker / Attendant', ambulance: 'Ambulance',
};
const HOPS = [
  ['collected_at', 'Collected'], ['handover_at', 'Handover'], ['dispatched_at', 'Dispatched'], ['transport_temp_c', 'Temp'],
  ['received_at', 'Received at lab'], ['accessioned_at', 'Accessioned'], ['report_released_at', 'Report released'], ['delivered_at', 'Delivered'],
];
const SUB_STEPS = {
  enquiry: ['E1', 'E2', 'E3'],
  pricing: ['P1', 'P2', 'P3', 'P4', 'P5'],
  booking: ['B1', 'B2', 'B3'],
  deployment: ['D1', 'D2', 'D3'],
  completion: ['C1'],
  payment: ['Y1', 'Y3', 'Y2'],
  closure: ['Z1', 'Z2', 'Z3'],
};
const ESC_TYPES = [
  ['clinical', 'Clinical'], ['emergency', 'Emergency'], ['delay', 'Delay'],
  ['complaint', 'Complaint'], ['privacy', 'Privacy'],
  ['operational', 'Operational exception'], ['billing', 'Billing exception'],
];
const CMP_CATS = [['service', 'Service'], ['behaviour', 'Staff behaviour'], ['billing', 'Billing'], ['report_delay', 'Report delay'], ['other', 'Other']];

const parseJson = (v) => { if (!v) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const ageGender = (c) => [c.patient_age, c.patient_gender].filter((x) => x != null && x !== '').join(' ');
const stageIndex = (s) => STAGES.indexOf(s);
const agoC = (d, now) => ago(d, Math.max(now, d ? new Date(d).getTime() : 0));
const isOpenStage = (s) => !['closed', 'cancelled'].includes(s);

export default function CaseDetail() {
  const { id } = useParams();
  const toast = useToast();
  const { profile, workspace, can, isOps } = useAuth();
  const { active } = useCalls();
  const doDial = useDial();
  const now = useNow(30000);
  const [run, busy] = useAction();
  const [modal, setModal] = useState(null);
  const [menu, setMenu] = useState(false);
  const reviewPaRef = useRef(null); // the coordinator's assessment form, saved from the review panel at the bottom
  const [gateFix, setGateFix] = useState(null); // { k, n }: a stage gate Add / Edit asked a panel to open its editor
  const navigate = useNavigate();

  useEffect(() => { rpc('log_access', { p_action: 'view_case', p_entity: 'case', p_entity_id: id, p_meta: {} }).catch(() => {}); }, [id]);

  const L = (fn) => useLoad(fn, [id], LIVE); // eslint-disable-line react-hooks/rules-of-hooks
  const cs = L(() => q(db.from('v_cases').select('*').eq('id', id).maybeSingle()));
  const hist = L(() => q(db.from('case_stage_history').select('id,from_stage,to_stage,changed_at,note').eq('case_id', id).order('changed_at')));
  const items = L(() => q(db.from('case_items').select('*').eq('case_id', id).order('created_at')));
  const asg = L(() => q(db.from('v_assignments').select('id,staff_id,staff_name,staff_phone,staff_role,task,role,status,assigned_at,eta,checkin_at,checkin_distance_m,checkout_at,checklist,patient_signoff,backup_for,backup_staff_name,delay_reason,reassign_reason,reassign_note').eq('case_id', id).order('assigned_at')));
  const samples = L(() => q(db.from('samples').select('*').eq('case_id', id).order('collected_at')));
  const pays = L(() => q(db.from('payments').select('*').eq('case_id', id).order('collected_at')));
  const handoffs = L(() => q(db.from('v_case_handoffs').select('*').eq('case_id', id).order('at', { ascending: false })));
  const extra = L(() => q(db.from('cases').select('send_back_reason,coordinator_rounds,extra_rounds,review_outcome,service_change_open,service_change_reason,service_change_confirmed_at').eq('id', id).maybeSingle()));
  const appr = L(() => q(db.from('v_approvals').select('*').eq('case_id', id).order('requested_at', { ascending: false })));
  const timers = L(() => q(db.from('sla_timers').select('id,policy_key,started_at,due_at,met_at,breached_at,status,complaint_id').eq('case_id', id).order('due_at')));
  const inter = L(() => q(db.from('interactions').select('id,channel,direction,actor_label,summary,body,evidence,occurred_at,call_id,template_id').eq('case_id', id).order('occurred_at', { ascending: false }).limit(300)));
  const calls = L(() => q(db.from('v_calls').select('id,direction,status,started_at,ring_seconds,talk_seconds,agent_label,has_recording,ai_summary,ai_sentiment,ai_flags,disposition').eq('case_id', id).order('started_at', { ascending: false })));
  const escs = L(() => q(db.from('v_escalations').select('*').eq('case_id', id).order('raised_at', { ascending: false })));
  const cmps = L(() => q(db.from('v_complaints').select('*').eq('case_id', id).order('opened_at', { ascending: false })));
  const refs = L(() => q(db.from('v_referrals').select('id,case_id,case_no,provider_id,provider_code,provider_name,status,categories,service_names,services_requested,patient_name,scheduled_at,accepted_at,completed_at,decline_reason,last_note,assigned_name,preferred_slot,created_at,fulfilment_managed').eq('case_id', id).order('created_at')));
  const deps = L(() => q(db.from('v_deployments').select('*').eq('case_id', id).order('created_at')));
  const assessments = L(() => q(db.from('patient_assessments').select('*').eq('case_id', id).order('created_at', { ascending: false })));
  const services = useLoad(() => q(db.from('services').select('id,code,name,category,price,tat_hours,unit,version').is('active', true).order('category').order('price')), []);
  const templates = useLoad(() => q(db.from('templates').select('id,kind,code,title,body,status,version').eq('status', 'approved').order('code')), []);
  const people = useLoad(() => q(db.from('profiles').select('id,full_name,role,skills,on_duty,agent_code,zone_id').in('role', ['coordinator', 'supervisor', 'field_staff', 'phlebotomist', 'nurse', 'physiotherapist', 'icu_nurse', 'eldercare_attendant', 'delivery_executive', 'doctor']).is('active', true).order('full_name')), []);
  const myTeam = useLoad(() => (can('coordinator', 'supervisor') ? rpc('my_team', {}) : null), [profile?.id], ['staff_reporting']);
  const teamStaffIds = useMemo(() => new Set((Array.isArray(myTeam.data) ? myTeam.data : []).map((t) => t.staff_id)), [myTeam.data]);
  const activeBookings = useLoad(() => q(db.from('v_assignments').select('id,staff_id,case_id,case_no,task,eta,booked_slot,status').in('status', ['assigned', 'en_route', 'started', 'checked_in', 'reached'])), [], ['assignments']);

  const c = cs.data;
  // case_gates is a read-only RPC: refresh it when the case or its dependents change (not via live events)
  const gateKey = c ? [c.stage, c.updated_at, c.quote_status, c.payment_status, c.report_status, c.feedback_rating, c.open_complaints,
    (items.data || []).length, (asg.data || []).map((a) => a.status + a.patient_signoff).join(), (samples.data || []).length,
    c.consent_verbal_at, c.consent_digital_at, c.booked_slot, c.coordinator_id, c.validation_status, c.signoff_at, c.intake_disposition,
    c.spoke_with, c.expected_discharge_on, c.care_type, c.requirements_reviewed_at, c.address, c.pincode, (items.data || []).map((i) => i.excluded).join(), (deps.data || []).map((d) => `${d.id}:${d.assigned_confirmed_at || ''}`).join()].join('|') : '';
  const gates = useLoad(() => (c ? rpc('case_gates', { p_case: id }) : null), [gateKey]);

  if (cs.loading) return <DetailSkeleton />;
  if (cs.error) return <ErrorNote error={cs.error} />;
  if (!c) {
    return (
      <Panel><Empty title="Case not found">This case does not exist or is outside your queue. <Link to="/cases">Back to cases</Link></Empty></Panel>
    );
  }

  const canAct = isOps;                                   // agents, coordinators, supervisors, medical desk
  const canDispatch = can('agent', 'supervisor', 'dispatcher'); // the agent/dispatcher assigns field staff after booking, not the coordinator
  const canReopen = can('coordinator', 'supervisor');
  const canDial = can('agent', 'coordinator', 'supervisor', 'medical_desk');
  const roundLimit = (Number(workspace?.settings?.coordinator_round_limit) || 3) + (Number(extra.data?.extra_rounds) || 0);
  const roundsUsed = Number(extra.data?.coordinator_rounds) || 0;
  const sendBackReason = extra.data?.send_back_reason || null;
  const SEND_BACK_LABEL = { assessment_unclear: 'Did not understand the assessment', assessment_incomplete: 'Assessment needs to be completed' };
  const canSendBack = can('agent', 'telecaller') && !!c.requirements_reviewed_at && ['enquiry', 'pricing'].includes(c.stage) && roundsUsed < roundLimit;
  const open = isOpenStage(c.stage);
  // Booking or later -> Pricing so the agent can add the services the customer asked for (back to the Dispatcher
  // when the customer accepts the revised quotation). Agent who owns the case, supervisor or dispatcher.
  const canTakeBack = open && ['booking', 'deployment', 'completion', 'payment', 'closure'].includes(c.stage)
    && (can('supervisor', 'dispatcher') || (can('agent') && (c.owner_id === profile?.id || c.intake_agent_id === profile?.id)));
  // Changed requirement: the case coordinator (or a supervisor) confirms the services before the agent can submit
  const changeOpen = Boolean(extra.data?.service_change_open) && c.stage === 'pricing';
  const changeConfirmed = Boolean(extra.data?.service_change_confirmed_at);
  const canConfirmChange = changeOpen && !changeConfirmed && (can('supervisor') || (can('coordinator') && c.coordinator_id === profile?.id));
  const agentHold = c.on_hold && can('agent', 'telecaller');
  const lastSentBack = (handoffs.data || []).find((h) => h.kind === 'sent_back');
  const hrows = hist.data || [];
  const cancelledFrom = c.stage === 'cancelled' ? [...hrows].reverse().find((h) => h.to_stage === 'cancelled')?.from_stage : null;
  const phase = c.stage === 'closed' ? STAGES.length : c.stage === 'cancelled' ? Math.max(0, stageIndex(cancelledFrom)) : stageIndex(c.stage);
  const onCall = active && active.case_id === id;
  const tpl = templates.data || [];
  const updateTemplates = tpl.filter((t) => t.kind !== 'script' && t.code !== 'T-03');
  const s09 = tpl.find((t) => t.code === 'S-09');
  const brief = parseJson(c.ai_brief);

  // stage gate Add / Edit: which editor fixes each check (same roles as the panels that own them)
  const edit = canAct && open && !agentHold;
  const validate = ['enquiry', 'pricing'].includes(c.stage) && can('coordinator', 'supervisor', 'medical_desk');
  const canConfirmPerson = (profile?.role === 'coordinator' && (c.coordinator_id === profile?.id || c.owner_id === profile?.id))
    || (profile?.role === 'agent' && c.owner_id === profile?.id) || profile?.role === 'dispatcher';
  // staff work orders with a person recorded but not yet confirmed (equipment delivery people are not part of the gate)
  const toConfirm = (deps.data || []).filter((d) => d.status !== 'cancelled' && d.resource_type === 'staff'
    && !d.assigned_confirmed_at && (d.assigned_person_name || d.staff_name));
  const gateFixes = {
    'Patient name and mobile': edit && { to: `/patients/${c.patient_id}` },
    'Address and pincode': edit && { k: 'requirements' },
    'Address verified': edit && { k: 'requirements' },
    'Services requested noted': edit && { k: 'requirements' },
    'Consent recorded': edit && !c.consent_verbal_at && { k: 'consent', addOnly: true },
    'Interaction reason recorded': edit && { k: 'intake' },
    'Spoke with patient or decision-maker': edit && { k: 'intake' },
    'Expected discharge date': edit && { k: 'intake' },
    'On-site validation done, discharge ready': validate && { k: 'validation' },
    'Recommended item list': validate && { k: 'validation' },
    'Requirements reviewed by coordinator': profile?.role === 'coordinator' && (c.coordinator_id === profile?.id || !c.coordinator_id) && open && { k: 'review' },
    'coordinator assigned': can('supervisor', 'coordinator') && open && { k: 'coordinator' },
    // Booking: confirm every recorded nurse / attendant in one click (same roles as the Assigned person panel), or plan
    // them in Provider fulfilment when the partner's people are not recorded yet
    'Assigned person confirmed': c.stage === 'booking' && open && canConfirmPerson && (toConfirm.length
      ? { k: 'confirm_person', addOnly: true, label: `Confirm ${toConfirm.length === 1 ? 'person' : `${toConfirm.length} persons`}` }
      : { to: '/fulfilment', addOnly: true, label: 'Record person' }),
  };
  const confirmPersons = () => run(async () => {
    let failed = null;
    for (const d of toConfirm) {
      try { await confirmAssignedPerson(d.id); } catch (e) { failed = failed || e; }
    }
    deps.reload(); gates.reload();
    if (failed) throw failed;
  }, toConfirm.length === 1 ? 'Assigned person confirmed' : `${toConfirm.length} assigned persons confirmed`);
  const onGateFix = (k) => (k === 'confirm_person' ? confirmPersons()
    : ['consent', 'coordinator'].includes(k) ? setModal({ k }) : setGateFix({ k, n: Date.now() }));

  const insertEsc = (type, text) => q(db.from('escalations').insert({
    workspace_id: profile.workspace_id, case_id: id, type, level: 1, trigger_text: text, raised_by: profile.id,
  }));

  return (
    <div className="cd">
      <div className="row small muted mb-8"><Link to="/cases">Cases</Link><Icon name="chevron" size={12} /><span className="mono">{c.case_no}</span></div>

      {/* ---------- header */}
      <div className="cd-head panel">
        <div className="cd-id">
          <div className="row wrap gap-8">
            <h1 className="cd-no mono">{c.case_no}</h1>
            <StageBadge stage={c.stage} />
            {open && <SlaBadge state={c.sla_state} />}
            <PriorityBadge p={c.priority} />
            {c.next_sla_due && <Countdown due={c.next_sla_due} label={c.next_sla_key} />}
            {Number(c.open_escalations) > 0 && <Badge kind="danger" dot>{c.open_escalations} open escalation{c.open_escalations > 1 ? 's' : ''}</Badge>}
          </div>
          <div className="cd-meta">
            {c.referring_doctor_id && (
              <span className="badge info" style={{ fontWeight: 600 }}>
                Ward request · Dr {c.referring_doctor_name || 'Doctor'} · {[c.branch, c.hospital_building, c.hospital_floor, c.hospital_block, c.hospital_ward, c.hospital_bed ? `bed ${c.hospital_bed}` : ''].filter(Boolean).join(', ')}
              </span>
            )}
            <span><strong>{c.patient_name}</strong>{ageGender(c) && <span className="muted"> · {ageGender(c)}</span>}</span>
            {(c.decision_maker_name || c.caller_name) && <span className="row gap-4"><span className="muted">· Relative</span> <strong>{c.decision_maker_name || c.caller_name}</strong>{c.decision_maker_relation || c.caller_relation ? <span className="muted">({c.decision_maker_relation || c.caller_relation})</span> : null}</span>}
            {c.branch && <span><span className="muted">Branch</span> {c.branch}</span>}
            {c.expected_discharge_on && <span><span className="muted">Discharge expected</span> {dayLong(c.expected_discharge_on)}</span>}
            {c.requested_service_start_on && <span><span className="muted">Service start requested</span> {dayLong(c.requested_service_start_on)}</span>}
            {c.requested_service_end_on && <span><span className="muted">Service end / renewal date</span> {dayLong(c.requested_service_end_on)}</span>}
            <span className="muted">{c.zone_name || 'Zone not mapped'}</span>
            <span><span className="muted">Owner</span> {c.owner_name || DASH}{c.owner_code ? <span className="mono muted"> {c.owner_code}</span> : null}</span>
            <span><span className="muted">coordinator</span> {c.coordinator_name || DASH}{can('supervisor', 'coordinator') && open && <Button size="xs" kind="ghost" icon="edit" onClick={() => setModal({ k: 'coordinator' })} style={{ marginLeft: 4 }} title="Assign Care coordinator SPOC" />}{['enquiry', 'pricing'].includes(c.stage) && open && (c.intake_agent_id === profile?.id || c.owner_id === profile?.id || c.coordinator_id === profile?.id || can('supervisor', 'admin', 'administrator')) && <Button size="xs" kind="ghost" icon="edit" onClick={() => setModal({ k: 'change_coordinator' })} style={{ marginLeft: 4 }} title="Change Care coordinator" />}</span>
            <span className="muted" title={dateTime(c.created_at)}>Created {dateTime(c.created_at)} · {ago(c.created_at, now)} · via {CHANNEL_LABEL[c.source_channel] || c.source_channel}{c.source_channel === 'referral' && c.referral_subtype ? ` (${c.referral_subtype})` : ''}</span>
          </div>
          {/* Sub-step + Pending with */}
          {open && c.current_step && (
            <div className="cd-substep row wrap gap-8 mt-8" style={{ fontSize: '0.875rem' }}>
              <span className="badge outline">{STEP_LABEL[c.current_step] || c.current_step}</span>
              <span className="row gap-4 items-center">
                <span className="muted">Pending with</span>
                <span className="strong">{HOLDER_LABEL[c.pending_with] || c.pending_with}</span>
                {c.pending_with_user && (
                  <>
                    <span className="muted">·</span>
                    <span className="mono muted">{(c.pending_with_user_name || '').trim() || 'Assigned user'}</span>
                  </>
                )}
                {c.pending_manual && <Badge kind="warn" size="xs">manual</Badge>}
              </span>
            </div>
          )}
        </div>
        <div className="row wrap cd-actions">
          {canDial && open && <Button kind="call" icon="phone" disabled={busy || onCall} onClick={() => run(async () => { const r = await doDial({ case_id: id }, c.patient_mobile || c.caller_mobile_display); toast.ok(r?.mobile ? 'Opening your phone dialer' : 'Dialling through MyOperator · your phone rings first'); })}>Call patient</Button>}
          {canTakeBack && <Button icon="return" onClick={() => setModal({ k: 'takeback' })}>Take back to add services</Button>}
          {canSendBack && <Button icon="return" onClick={() => setModal({ k: 'sendback' })}>Send back to coordinator · Round {Math.min(roundsUsed + 1, roundLimit)} of {roundLimit}</Button>}
          {!can('provider') && <Link to={`/whatsapp?patient=${c.patient_id}`} className="btn"><Icon name="chat" />WhatsApp chat</Link>}
          {canAct && open && updateTemplates.length > 0 && (
            <div className="cd-menu-wrap">
              <Button icon="chat" onClick={() => setMenu((m) => !m)} aria-expanded={menu}>Send update<Icon name="down" size={12} /></Button>
              {menu && (
                <>
                  <div className="cd-menu-scrim" onClick={() => setMenu(false)} />
                  <div className="cd-menu panel" role="menu">
                    {updateTemplates.map((t) => (
                      <button key={t.id} type="button" role="menuitem" className="cd-menu-item" disabled={busy}
                        onClick={async () => { setMenu(false); const r = await run(() => sendMessage(id, t.id)); if (r) toast.ok(`${t.title} sent · ${t.code}${r.delivery?.simulated ? ' · delivery simulated in demo' : ''}`); }}>
                        <span className="mono tiny muted">{t.code}</span><span className="grow">{t.title}</span><span className="tiny muted">{CHANNEL_LABEL[t.kind] || t.kind}</span>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}
          {canAct && <Button icon="flag" onClick={() => setModal({ k: 'esc' })}>Raise escalation</Button>}
          {canAct && <Button icon="alert" onClick={() => setModal({ k: 'complaint' })}>Log complaint</Button>}
          {canAct && open && <Button kind="danger" icon="alert" onClick={() => setModal({ k: 'emergency' })}>Emergency</Button>}
          {canAct && open && <Button kind="ghost" icon="x" onClick={() => setModal({ k: 'cancel' })}>Cancel case</Button>}
          {canReopen && !open && <Button icon="return" onClick={() => setModal({ k: 'reopen' })}>Reopen</Button>}
          {profile?.role === 'administrator' && <Button kind="danger" icon="x" onClick={() => setModal({ k: 'purge' })}>Delete permanently</Button>}
          {canAct && open && (
            <Button icon="share" onClick={() => setModal({ k: 'handoff' })}>Hand off to…</Button>
          )}
        </div>
      </div>

      {onCall && <div className="mt-8"><LiveCallBar call={active} /></div>}
      {changeOpen && (
        <div className={`cd-banner ${changeConfirmed ? 'ok' : 'warn'} mt-8`}>
          <Icon name={changeConfirmed ? 'check' : 'alert'} size={14} />
          <div className="grow small">
            {changeConfirmed
              ? <><strong>Changed services confirmed by the coordinator.</strong> Send the revised quotation; the case returns to the Dispatcher when the customer accepts.</>
              : <><strong>Service change: waiting for coordinator confirmation.</strong> {extra.data?.service_change_reason ? `“${extra.data.service_change_reason}”. ` : ''}The agent adds the services; the revised quotation can be sent only after the coordinator confirms them.</>}
          </div>
          {canConfirmChange && <Button size="sm" kind="primary" icon="check" onClick={() => setModal({ k: 'confirmchange' })}>Confirm changed services</Button>}
        </div>
      )}
      {!c.coordinator_id && open && (
        <div className="cd-banner warn mt-8">
          <Icon name="alert" size={14} />
          <div className="grow small"><strong>No coordinator assigned</strong> · This case is in the Needs coordinator queue.</div>
          {can('coordinator') && (
            <Button size="sm" kind="primary" disabled={busy} onClick={() => run(() => rpc('claim_case_coordinator', { p_case: id }), 'Claimed as coordinator')}>Claim as coordinator</Button>
          )}
        </div>
      )}
      {sendBackReason && !c.requirements_reviewed_at && open && (
        <div className="cd-banner warn mt-8">
          <Icon name="alert" size={14} />
          <div className="grow small"><strong>Sent back by agent · Round {Math.min(roundsUsed + 1, roundLimit)} of {roundLimit}</strong> · {SEND_BACK_LABEL[sendBackReason] || sendBackReason}{lastSentBack?.note ? ` · ${lastSentBack.note}` : ''}</div>
        </div>
      )}
      {c.on_hold && open && (
        <div className="cd-banner warn mt-8">
          <Icon name="alert" size={14} />
          <div className="grow small"><strong>Case is on hold with coordinator</strong> · Hold all work - the coordinator is re-reviewing requirements and assessments. No further agent action until the review is complete and the case is handed back.</div>
        </div>
      )}
      {c.has_equipment && c.deliver_by && open && (new Date(c.deliver_by) < new Date(Date.now() + 2 * 3600e3)) && (
        <div className="cd-banner danger mt-8">
          <Icon name="alert" size={14} />
          <div className="grow small"><strong>Equipment delivery {new Date(c.deliver_by) < new Date() ? 'overdue' : 'due soon'}</strong> · Deliver by {dateTime(c.deliver_by)} IST (6 hours before discharge). Equipment must reach the patient before discharge.</div>
        </div>
      )}
      {(() => {
        const due = Number(c.amount_due || 0);
        if (!open || !(due > 0) || ['enquiry', 'pricing'].includes(c.stage)) return null;
        const leads = Array.isArray(workspace?.settings?.payment_due_alert_days) && workspace.settings.payment_due_alert_days.length
          ? workspace.settings.payment_due_alert_days : [2, 1, 0];
        const maxLead = Math.max(...leads);
        const todayMs = Date.parse(istDateStr() + 'T00:00:00Z');
        const ending = (items.data || [])
          .filter((r) => !r.excluded && r.service_end_on)
          .map((r) => ({ ...r, dLeft: Math.round((Date.parse(String(r.service_end_on).slice(0, 10) + 'T00:00:00Z') - todayMs) / 86400000) }))
          .filter((r) => r.dLeft >= 0 && r.dLeft <= maxLead)
          .sort((a, b) => a.dLeft - b.dLeft)[0];
        if (!ending) return null;
        const canOverride = can('coordinator', 'supervisor') && (!can('coordinator') || c.coordinator_id === profile?.id);
        return (
          <div className="cd-banner warn mt-8">
            <Icon name="alert" size={14} />
            <div className="grow small">
              <strong>Payment due before service ends</strong> · {inr(due)} pending · service ends {ending.dLeft === 0 ? 'today' : ending.dLeft === 1 ? 'tomorrow' : `in ${ending.dLeft} days`} ({dayStr(ending.service_end_on)}).
            </div>
            {canAct && <Button size="sm" kind="primary" onClick={() => setModal({ k: 'pay' })}>Record payment</Button>}
            {canOverride && <Button size="sm" onClick={() => setModal({ k: 'pay_override' })}>Override guard</Button>}
          </div>
        );
      })()}
      {c.stage === 'cancelled' && (
        <div className="cd-banner danger mt-8"><Icon name="x" size={14} /><span><strong>Cancelled</strong> at {STAGE_LABEL[cancelledFrom] || 'an earlier stage'}{c.cancel_reason ? ` · ${c.cancel_reason}` : ''}</span></div>
      )}
      {c.stage === 'closed' && (
        <div className="cd-banner ok mt-8"><Icon name="check" size={14} /><span><strong>Closed</strong> {dateTime(c.closed_at)}{c.reopen_reason ? ` · previously reopened: ${c.reopen_reason}` : ''}</span></div>
      )}

      {/* ---------- stepper */}
      {!can('provider') && <Stepper c={c} hist={hrows} loading={hist.loading} cancelledFrom={cancelledFrom} />}

      <div className="grid g-main-side mt-12 cd-grid">
        <div className="col gap-12 cd-main">
          {!can('provider') && <GateCard c={c} gates={gates} canAct={canAct} fixes={gateFixes} onFix={onGateFix} onRaiseException={() => setModal({ k: 'esc', type: 'operational', text: 'Closure exception: Pending service or payment justification for supervisor approval.' })} />}
          {!can('provider') && (c.stage === 'enquiry' || c.requirements_reviewed_at) && (
            <CoordinatorReviewPanel c={c} calls={calls.data || []} profile={profile} open={open} fix={gateFix} paRef={reviewPaRef} onDone={() => { cs.reload(); gates.reload(); assessments.reload(); }} assessments={assessments} canPullBack={(c.coordinator_id === profile?.id || can('supervisor', 'admin', 'administrator')) && open && !c.on_hold && ['enquiry', 'pricing'].includes(c.stage)} roundsUsed={roundsUsed} roundLimit={roundLimit} onPullBack={() => setModal({ k: 'pull_back' })} />
          )}
          {/* The review form shows this history above its Save button; show the panel only when the form is not on screen */}
          {!can('provider') && !(c.stage === 'enquiry' && reviewFormShown(c, profile, open)) && <AssessmentHistory assessments={assessments} />}
          {!can('provider') && <TransitionPanel c={c} services={services.data || []} people={people.data || []} items={items.data || []} canAct={canAct && open} can={can} profile={profile} templates={tpl} fix={gateFix} />}
          <ServicesQuote c={c} items={items} services={services.data || []} templates={tpl} approvals={appr.data || []} canAct={canAct} band={workspace?.discount_band_pct} workspace={workspace} />
          {can('supervisor', 'coordinator') && (items.data || []).length > 0 && <CaseMargins c={c} />}
          {/* Booking is confirmed by the customer's acceptance (migration booking_confirmed_on_acceptance): no panel */}
          {(phase >= 2 || (deps.data || []).length > 0) && <AssignedPersonPanel c={c} deps={deps} profile={profile} onDone={() => { deps.reload(); gates.reload(); }} />}
          {phase >= 2 && <FieldPanel c={c} items={items.data || []} asg={asg} staff={(people.data || []).filter((p) => ['field_staff', 'phlebotomist', 'nurse', 'physiotherapist', 'icu_nurse', 'eldercare_attendant', 'delivery_executive', 'doctor'].includes(p.role))} teamStaffIds={teamStaffIds} activeBookings={activeBookings.data || []} canDispatch={canDispatch && open} isSupervisor={can('supervisor')} />}
          {(phase >= 3 || (samples.data || []).length > 0) && <LabPanel c={c} samples={samples} canAct={canAct && open} />}
          {(phase >= 2 || (pays.data || []).length > 0) && <PaymentPanel c={c} pays={pays} canAct={canAct && open} canReconcile={can('supervisor', 'coordinator')} allowCash={!!workspace?.settings?.allow_cash} templates={tpl} />}
          {(c.stage === 'closure' || c.feedback_rating != null) && <Feedback c={c} canAct={canAct && c.stage === 'closure'} />}
          {(c.service_completed_at || ['pending', 'triggered'].includes(c.patient_followup_status)) && <PatientFollowup c={c} canAct={canAct && open} reload={cs.reload} />}
          <BottomTabs c={c} inter={inter} calls={calls} escs={escs} cmps={cmps} ids={[...(pays.data || []), ...(asg.data || []), ...(samples.data || []), ...(escs.data || []), ...(cmps.data || []), ...(appr.data || [])].map((x) => x.id)} canNote={canAct || can('provider')} templates={tpl} />
          {/* The coordinator reads the whole case first, so the review outcome and its buttons sit at the bottom of the page */}
          {!can('provider') && c.stage === 'enquiry' && reviewFormShown(c, profile, open) && (
            <CoordinatorReviewFinish c={c} paRef={reviewPaRef} lineCount={(items.data || []).filter((i) => !i.excluded).length} onDone={() => { cs.reload(); gates.reload(); assessments.reload(); }} />
          )}
          {/* 20261214130000: the Dispatcher allocates one partner per service, then submits the case to the agent */}
          {open && ['enquiry', 'pricing'].includes(c.stage) && c.pending_with === 'dispatcher' && can('dispatcher', 'supervisor') && (
            <DispatcherSubmitPanel c={c} items={items.data || []} onDone={() => { cs.reload(); gates.reload(); items.reload(); }} />
          )}
        </div>

        <div className="col gap-12 cd-side">
          {!can('provider') && <BriefCard c={c} brief={brief} canAct={canAct} />}
          <ProvidersPanel c={c} refs={refs} canRefer={can('agent', 'dispatcher') && open} />
          <RequirementsPanel c={c} canEdit={canAct && open} branches={workspace?.settings?.branches || []} fix={gateFix} />
          <PatientPanel c={c} canAct={canAct && open} />
          {!can('provider') && <SlaPanel timers={timers} />}
          {!can('provider') && <OpenItems c={c} gates={gates.data} escs={escs.data} cmps={cmps.data} appr={appr.data} pays={pays.data} phase={phase} />}
        </div>
      </div>

      {/* ---------- modals */}
      {modal?.k === 'esc' && <EscalationModal initialType={modal.type || 'delay'} initialText={modal.text || ''} onClose={() => setModal(null)} onSave={async (type, text) => { const r = await run(() => insertEsc(type, text), `Escalation raised · ${type} · L1`); if (r !== undefined) setModal(null); }} busy={busy} />}
      {modal?.k === 'complaint' && <ComplaintModal busy={busy} onClose={() => setModal(null)} onSave={async (f) => {
        const r = await run(() => q(db.from('complaints').insert({ workspace_id: profile.workspace_id, case_id: id, patient_id: c.patient_id, opened_by: profile.id, ...f })), 'Complaint logged · supervisor notified');
        if (r !== undefined) setModal(null);
      }} />}
      {modal?.k === 'emergency' && <EmergencyModal script={s09} busy={busy} onClose={() => setModal(null)} onRaise={() => run(() => insertEsc('emergency', `Emergency at home reported on ${c.case_no}: caller advised to dial 108; Hinduja clinical notified`))} />}
      {modal?.k === 'cancel' && (
        <Confirm title={`Cancel ${c.case_no}?`} danger needReason reasonLabel="Cancellation reason" confirmLabel="Cancel case" busy={busy} onClose={() => setModal(null)}
          onConfirm={async (reason) => { await run(() => rpc('cancel_case', { p_case: id, p_reason: reason }), 'Case cancelled'); setModal(null); }}>
          <p className="small">Open field visits are cancelled and SLA timers stop. The case can be reopened by a coordinator or supervisor.</p>
        </Confirm>
      )}
      {modal?.k === 'purge' && (
        <Confirm title={`Delete ${c.case_no} permanently?`} danger needReason reasonLabel="Reason for deleting" confirmLabel="Delete permanently" busy={busy} onClose={() => setModal(null)}
          onConfirm={async (reason) => {
            const r = await run(() => rpc('purge_case', { p_case: id, p_reason: reason }), `${c.case_no} deleted permanently`);
            if (r !== undefined) { setModal(null); navigate('/cases'); }
          }}>
          <p className="small">This removes the case, its calls, timeline, payments, visits, referrals and history, and every audit and access log entry about them. If the patient has no other case, the patient record goes too. <strong>It cannot be undone.</strong></p>
        </Confirm>
      )}
      {modal?.k === 'takeback' && (
        <Confirm title={`Take ${c.case_no} back to add services?`} needReason reasonLabel="What does the customer want to add or change?"
          confirmLabel="Take back to Pricing" busy={busy} onClose={() => setModal(null)}
          onConfirm={async (reason) => { const r = await run(() => rpc('take_back_for_service_change', { p_case: id, p_reason: reason }), 'Case is back in Pricing: add the services, then the coordinator confirms them'); if (r !== undefined) { cs.reload(); extra.reload(); handoffs.reload(); } setModal(null); }}>
          <p className="small">The case moves back to <strong>Pricing</strong>, so the agent can add or change services. The coordinator is notified and must <strong>confirm the changed services</strong> before the revised quotation can be sent. The earlier customer acceptance is cleared; the case returns to the Dispatcher when the customer accepts the revised quotation (online, or recorded by the agent after a call). Partners, staff and the booked slot are kept.</p>
        </Confirm>
      )}
      {modal?.k === 'confirmchange' && (
        <Confirm title={`Confirm the changed services on ${c.case_no}?`} optionalReason reasonLabel="Coordinator observation (optional)" confirmLabel="Confirm changed services" busy={busy} onClose={() => setModal(null)}
          onConfirm={async (note) => { const r = await run(() => rpc('confirm_service_change', { p_case: id, p_note: note || null }), 'Changed services confirmed: the agent can send the revised quotation'); if (r !== undefined) { extra.reload(); handoffs.reload(); } setModal(null); }}>
          <p className="small">Check the services and quantities on this case. After you confirm, the agent can send the revised quotation. If the services change again, a new confirmation is needed.</p>
        </Confirm>
      )}
      {modal?.k === 'reopen' && (
        <Confirm title={`Reopen ${c.case_no}?`} needReason reasonLabel="Reason for reopening" confirmLabel="Reopen case" busy={busy} onClose={() => setModal(null)}
          onConfirm={async (reason) => { await run(() => rpc('reopen_case', { p_case: id, p_reason: reason }), 'Case reopened'); setModal(null); }}>
          <p className="small">The case returns to the stage it was in before it was {c.stage}. The reason is kept in the audit trail.</p>
        </Confirm>
      )}
      {modal?.k === 'sendback' && (
        <SendBackModal c={c} round={Math.min(roundsUsed + 1, roundLimit)} limit={roundLimit} busy={busy} onClose={() => setModal(null)}
          onSave={async (reason, note) => {
            const r = await run(() => rpc('send_back_to_coordinator', { p_case: id, p_reason: reason, p_note: note.trim() || null }), 'Sent back to coordinator');
            if (r !== undefined) { setModal(null); cs.reload(); extra.reload(); handoffs.reload(); }
          }} />
      )}
      {modal?.k === 'pull_back' && (
        <PullBackModal c={c} round={Math.min(roundsUsed + 1, roundLimit)} limit={roundLimit} busy={busy} onClose={() => setModal(null)}
          onSave={async (reason) => {
            const r = await run(() => pullBackToCoordinator(id, reason), 'Pulled back to coordinator');
            if (r !== undefined) { setModal(null); cs.reload(); extra.reload(); handoffs.reload(); }
          }} />
      )}
      {modal?.k === 'consent' && (
        <Confirm title={`Record verbal consent · ${c.case_no}`} confirmLabel="Record consent" busy={busy} onClose={() => setModal(null)}
          onConfirm={async () => { const ok = await run(async () => { await rpc('record_consent', { p_patient: c.patient_id, p_kind: 'verbal', p_call: null }); return true; }, 'Verbal consent recorded'); if (ok) setModal(null); }}>
          <p className="small">Confirm that {c.patient_name || 'the patient'} or the decision-maker gave verbal consent (DPDP) on a recorded call. The time and your name are kept in the audit trail.</p>
        </Confirm>
      )}
      {modal?.k === 'coordinator' && (
        <AssigncoordinatorModal c={c} people={people.data || []} onClose={() => setModal(null)}
          onSave={async (coordId) => {
            await run(() => rpc('assign_coordinator', { p_case: id, p_coordinator: coordId }), 'Care coordinator assigned');
            cs.reload();
            setModal(null);
          }} busy={busy} />
      )}
      {modal?.k === 'handoff' && (
        <HandOffModal c={c} people={people.data || []} onClose={() => setModal(null)}
          onSave={async (role, personId, note) => {
            const p_task = role + '_task';
            await run(() => rpc('set_case_task', { p_case: id, p_task, p_note: note }), `Handed off to ${HOLDER_LABEL[role] || role}`);
            cs.reload();
            handoffs.reload();
            setModal(null);
          }} busy={busy} />
      )}
      {modal?.k === 'pay' && (
        <PayModal c={c} outstanding={Number(c.amount_due || Math.max(0, Number(c.total || 0) - Number(c.amount_collected || 0)))} allowCash={!!workspace?.settings?.allow_cash} onClose={() => { setModal(null); cs.reload(); pays.reload(); }} />
      )}
      {modal?.k === 'pay_override' && (
        <Confirm title={`Override payment guard · ${c.case_no}`} needReason reasonLabel="Override reason" confirmLabel="Override guard" busy={busy} onClose={() => setModal(null)}
          onConfirm={async (reason) => { await run(() => rpc('override_payment_guard', { p_case: id, p_reason: reason }), 'Payment guard overridden'); cs.reload(); gates.reload(); setModal(null); }}>
          <p className="small">Allow renewal and closure despite {inr(c.amount_due)} pending. Logged in the case timeline and audit trail.</p>
        </Confirm>
      )}
    </div>
  );
}

function AssigncoordinatorModal({ c, people, onClose, onSave, busy }) {
  const coordinators = (people || []).filter((p) => p.role === 'coordinator');
  const [picked, setPicked] = useState(c.coordinator_id || '');
  return (
    <Modal title={`Assign Care coordinator SPOC · ${c.case_no}`} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={!picked || busy} onClick={() => onSave(picked)}>Save</Button></>}>
      <Field label="Care coordinator" hint="Designated SecondMedic SPOC who monitors the service journey end to end">
        <Select value={picked} onChange={(e) => setPicked(e.target.value)} placeholder="Choose coordinator"
          options={coordinators.map((p) => [p.id, p.full_name])} />
      </Field>
    </Modal>
  );
}

function SendBackModal({ c, round, limit, busy, onClose, onSave }) {
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  return (
    <Modal title={`Send back to coordinator · ${c.case_no}`} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={!reason || busy} onClick={() => onSave(reason, note)}>Send back · Round {round} of {limit}</Button></>}>
      <Field label="Reason" hint="Required">
        <Select value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Choose a reason"
          options={[['assessment_unclear', 'Did not understand the assessment'], ['assessment_incomplete', 'Assessment needs to be completed']]} />
      </Field>
      <Field label="Note for the coordinator" hint="optional" className="mt-12">
        <Textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What needs to change" maxLength={2000} />
      </Field>
    </Modal>
  );
}

function RenewServiceModal({ c, timedItems, busy, onClose, onSave }) {
  const [selected, setSelected] = useState(() => timedItems.map((r) => r.id));
  const [days, setDays] = useState('7');
  const due = Number(c.amount_due || 0);
  const blocked = due > 0;
  const parsedDays = Math.trunc(Number(days));
  const validDays = Number.isFinite(parsedDays) && parsedDays >= 1 && parsedDays <= 365;
  const toggle = (id) => setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  return (
    <Modal title={`Renew services · ${c.case_no}`} onClose={onClose}
      footer={<>
        <Button onClick={onClose}>Cancel</Button>
        <Button kind="primary" disabled={busy || blocked || !selected.length || !validDays} onClick={() => onSave(selected, parsedDays)}>
          Renew {selected.length} line{selected.length === 1 ? '' : 's'}
        </Button>
      </>}>
      {blocked && (
        <div className="cd-banner warn mb-12">
          <Icon name="alert" size={14} />
          <div className="small">Pending balance {inr(due)} blocks renewal until collected or overridden by the coordinator.</div>
        </div>
      )}
      <Field label="Renewal duration (days)" hint="1–365 days, starting the day after each selected line's end date">
        <div className="row gap-8 items-center">
          <Segmented options={[['7', '7d'], ['15', '15d'], ['30', '30d']]} value={['7', '15', '30'].includes(String(days)) ? String(days) : ''} onChange={(v) => setDays(v)} />
          <Input type="number" min="1" max="365" step="1" className="mono" style={{ width: 90 }} value={days} onChange={(e) => setDays(e.target.value)} />
        </div>
      </Field>
      <Field label="Service lines to renew" className="mt-12">
        <div className="col gap-6">
          {timedItems.map((r) => (
            <label key={r.id} className="row gap-8 items-center small" style={{ cursor: 'pointer' }}>
              <input type="checkbox" checked={selected.includes(r.id)} onChange={() => toggle(r.id)} />
              <span className="grow"><strong>{r.service_name}</strong> · ends {dayStr(r.service_end_on)}</span>
            </label>
          ))}
        </div>
      </Field>
    </Modal>
  );
}

function HandOffModal({ c, people, onClose, onSave, busy }) {
  const [role, setRole] = useState('');
  const [personId, setPersonId] = useState('');
  const [note, setNote] = useState('');
  const roles = HANDOFF_ROLES;
  const persons = useMemo(() => (people || []).filter((p) => p.role === role), [people, role]);
  return (
    <Modal title={`Hand off case · ${c.case_no}`} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={!role || !note.trim() || busy} onClick={() => onSave(role, personId || null, note)}>Hand off</Button></>}>
      <Field label="Hand off to role" hint="Required">
        <Select value={role} onChange={(e) => { setRole(e.target.value); setPersonId(''); }} placeholder="Choose role"
          options={roles.map(([r, l]) => [r, l])} />
      </Field>
      <Field label="Specific person (optional)" hint="Leave blank to notify the whole role" className="mt-8">
        <Select value={personId} onChange={(e) => setPersonId(e.target.value)} placeholder="Choose person"
          options={persons.map((p) => [p.id, p.full_name])} disabled={!role} />
      </Field>
      <Field label="Note" hint="Required" className="mt-8">
        <Textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Reason for hand-off" maxLength={2000} />
      </Field>
      <p className="small muted mt-8">This creates a manual hand-off. The case stage does not change. Automatic workflow will resume when the sub-step completes.</p>
    </Modal>
  );
}

function PullBackModal({ c, round, limit, busy, onClose, onSave }) {
  const [reason, setReason] = useState('');
  return (
    <Modal title={`Pull back to Coordinator · ${c.case_no}`} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={!reason.trim() || busy} onClick={() => onSave(reason)}>Pull back · Round {round} of {limit}</Button></>}>
      <Field label="Reason for pulling back" hint="Required (max 2000 chars)">
        <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why are you pulling this case back to review?" maxLength={2000} />
      </Field>
    </Modal>
  );
}

// The coordinator review panel shows the PatientAssessment form (with the assessment history) when
// the case is not yet reviewed and the signed-in coordinator owns it (or nobody does) on an open case.
const isReviewCoordinator = (c, profile) => profile?.role === 'coordinator' && (c.coordinator_id === profile?.id || !c.coordinator_id);
const reviewFormShown = (c, profile, open) => !c.requirements_reviewed_at && open && isReviewCoordinator(c, profile);

function CoordinatorReviewPanel({ c, calls, profile, open, fix, onDone, assessments, canPullBack, roundsUsed, roundLimit, onPullBack, paRef }) {
  const box = useRef(null);
  const isCoord = isReviewCoordinator(c, profile);

  useEffect(() => {
    if (fix?.k === 'review') {
      box.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setTimeout(() => {
        const ta = box.current?.querySelector('textarea[placeholder="Primary condition"]');
        ta?.focus();
      }, 300);
    }
  }, [fix]);

  return (
    <div ref={box} className="cd-anchor">
      <Panel
        title="coordinator review"
        sub={c.requirements_reviewed_at ? (c.review_outcome === 'confirm_service' ? 'Requirements reviewed and sent to the Dispatcher to allocate partners' : 'Requirements reviewed and handed back to agent') : 'coordinator calls or visits the patient, updates requirements, then completes the review with an outcome'}
        actions={c.requirements_reviewed_at ? <Badge kind="ok">Reviewed</Badge> : <Badge kind="warn">Awaiting review</Badge>}
      >
        {c.requirements_reviewed_at ? (
          <div className="col gap-12">
            <dl className="kv">
              <dt>Reviewed by</dt><dd>{c.requirements_reviewed_by_name || c.coordinator_name || DASH}</dd>
              <dt>Reviewed at</dt><dd>{dateTime(c.requirements_reviewed_at)}</dd>
              <dt>Outcome</dt><dd><Badge kind={c.review_outcome === 'recheck_with_patient' ? 'warn' : 'ok'}>
                {c.review_outcome === 'recheck_with_patient' ? 'Check with patient again' : 'Confirmed, provide service'}
              </Badge></dd>
              <dt>Intake agent</dt><dd>{c.intake_agent_name || DASH}</dd>
              {c.review_note && <><dt>Clinical notes</dt><dd className="small">{c.review_note}</dd></>}
              {c.assessment_diagnosis && <><dt>Assessment & diagnosis</dt><dd className="small">{c.assessment_diagnosis}</dd></>}
            </dl>
            {canPullBack && (
              <div className="row mt-8">
                {roundsUsed >= roundLimit ? (
                  <Button size="sm" kind="ghost" disabled title="Round limit reached. Ask a supervisor to allow an extra round.">Round limit reached ({roundsUsed}/{roundLimit})</Button>
                ) : (
                  <Button size="sm" kind="primary" onClick={onPullBack}>Pull back to Coordinator (Round {roundsUsed + 1} of {roundLimit})</Button>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="col gap-12">
            <div className="small muted">
              {calls.length > 0
                ? `${calls.length} call${calls.length === 1 ? '' : 's'} logged on this case. Fill the patient assessment below, then choose the review outcome at the bottom of the page.`
                : 'Review the patient assessment below, then choose the review outcome at the bottom of the page to send the case back to the intake agent.'}
            </div>
            {isCoord && open ? (
              <PatientAssessment
                ref={paRef}
                caseId={c.id}
                patientId={c.patient_id}
                caseData={c}
                assessments={assessments}
                onSaved={() => onDone?.()}
              />
            ) : (
              <div className="small muted">This case is owned by {c.coordinator_name || 'another coordinator'}.</div>
            )}
          </div>
        )}
      </Panel>
    </div>
  );
}

// Review outcome and the review buttons, at the bottom of the case page (the assessment form stays in the review panel).
function CoordinatorReviewFinish({ c, paRef, lineCount = 0, onDone }) {
  const [outcome, setOutcome] = useState('confirm_service');
  const [run, busy] = useAction();
  const [err, setErr] = useState(null);
  const needsClaim = !c.coordinator_id;

  // the Dispatcher allocates partners to the service lines the coordinator adds here (20261214130000)
  const noLines = outcome === 'confirm_service' && lineCount === 0;
  const complete = () => run(async () => {
    setErr(null);
    try {
      if (noLines) throw new Error('Add the services the patient needs (equipment / manpower) under Services & quote before sending the case to the Dispatcher');
      if (needsClaim) {
        await rpc('claim_case_coordinator', { p_case: c.id });
      }
      // The review-note and assessment fields are gone from this screen. coordinator_complete_review sets
      // review_note = p.note (a missing key would blank it), so send the saved note back unchanged;
      // assessment_diagnosis is coalesced in SQL, so leaving it out keeps the saved value.
      await rpc('coordinator_complete_review', {
        p_case: c.id,
        p: { note: c.review_note || null, outcome }
      });
      onDone?.();
    } catch (e) {
      setErr(e.message || String(e));
      throw e;
    }
  }, outcome === 'confirm_service' ? 'Review completed · sent to the Dispatcher to allocate partners' : 'Review completed · re-check callback created for the agent');

  return (
    <Panel title="Complete coordinator review" sub="Choose what happens next, then complete the review">
      <div className="col gap-12">
        <Field label="Review outcome" hint="What happens after this review">
          <Segmented
            value={outcome}
            onChange={setOutcome}
            options={[
              ['recheck_with_patient', 'Check with patient again · create high-priority callback for agent'],
              ['confirm_service', 'Confirmed, provide service · send to the Dispatcher to allocate partners'],
            ]}
          />
        </Field>

        {noLines && <div className="warn-text small">Add the services the patient needs (equipment / manpower) under Services &amp; quote: the Dispatcher allocates a partner to each.</div>}
        {err && <div className="danger-text small mt-8">{err}</div>}

        <div className="row mt-12">
          <Button kind="ghost" icon="check" disabled={busy} onClick={() => paRef?.current?.save()}>
            Went to the patient's bedside · save assessment
          </Button>
          <Button kind="primary" icon="check" disabled={busy} onClick={complete}>
            Complete review {outcome === 'recheck_with_patient' ? 'and create re-check callback' : 'and send to Dispatcher'}
          </Button>
        </div>
      </div>
    </Panel>
  );
}

// The Dispatcher's step after the coordinator review (20261214130000): one partner for each service line, then Submit to
// agent, who sends the quotation and consent form to the patient. At the bottom of the case page, like the review buttons.
function DispatcherSubmitPanel({ c, items, onDone }) {
  const [run, busy] = useAction();
  const [note, setNote] = useState('');
  const [err, setErr] = useState(null);
  const lines = items.filter((i) => !i.excluded);
  const missing = lines.filter((i) => !i.partner_id);
  const submit = () => run(async () => {
    setErr(null);
    try {
      await rpc('dispatcher_submit_partners', { p_case: c.id, p_note: note.trim() || null });
      setNote('');
      onDone?.();
    } catch (e) {
      setErr(e.message || String(e));
      throw e;
    }
  }, 'Submitted · the agent sends the quotation and consent form');
  return (
    <Panel title="Submit partners to the agent" sub="Choose one partner for each service under Partner selection, then submit">
      <div className="col gap-8">
        {lines.length === 0
          ? <div className="warn-text small">The case has no services yet: the coordinator adds them with the assessment.</div>
          : missing.length > 0
            ? <div className="warn-text small">Partner still needed for: {missing.map((i) => i.service_name || 'Service').join(', ')}</div>
            : <div className="small muted">Every service has its partner. The agent sends the quotation and consent form with these partners to the patient.</div>}
        <Input className="sm" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="Note for the agent (optional)" aria-label="Note for the agent" />
        {err && <div className="danger-text small">{err}</div>}
        <div className="row">
          <Button kind="primary" icon="check" disabled={busy || lines.length === 0 || missing.length > 0} onClick={submit}>Submit to agent</Button>
        </div>
      </div>
    </Panel>
  );
}

/* =========================================================== header pieces */

function DetailSkeleton() {
  return (
    <div className="cd">
      <div className="panel cd-head"><div className="grow"><div className="sk" style={{ height: 26, width: 260 }} /><div className="sk mt-8" style={{ height: 12, width: '70%' }} /></div></div>
      <div className="sk mt-12" style={{ height: 58 }} />
      <div className="grid g-main-side mt-12">
        <div className="col gap-12">{[0, 1, 2].map((i) => <Panel key={i} title={<div className="sk" style={{ height: 12, width: 120 }} />}><Skeleton lines={4} /></Panel>)}</div>
        <div className="col gap-12">{[0, 1].map((i) => <Panel key={i} title={<div className="sk" style={{ height: 12, width: 100 }} />}><Skeleton lines={5} /></Panel>)}</div>
      </div>
    </div>
  );
}

function Stepper({ c, hist, loading, cancelledFrom }) {
  const reached = c.stage === 'closed' ? STAGES.length : c.stage === 'cancelled' ? stageIndex(cancelledFrom) : stageIndex(c.stage);
  const stamp = (s) => [...hist].reverse().find((h) => h.to_stage === s)?.changed_at;
  const currentStepCode = c.current_step || '';
  const isDoneToken = currentStepCode.endsWith('_done');
  const stepBase = isDoneToken ? currentStepCode.slice(0, -5) : currentStepCode;
  const currentStageSubSteps = c.stage !== 'closed' && c.stage !== 'cancelled' ? (SUB_STEPS[c.stage] || []) : [];
  const currentSubStepIdx = currentStageSubSteps.indexOf(stepBase);
  // Same rule as case_step_of() (20261208180000): a case served by a partner other than SecondMedic is the Dispatcher's.
  const partnerServed = [].concat(c.provider_names || []).join(',').split(',').some((n) => n.trim() && !/secondmedic/i.test(n));
  const holderFor = (ss, ssCur) => {
    if (ssCur && c.pending_with) return c.pending_with;
    if (c.stage === 'enquiry') return ss === 'E1' ? 'agent' : 'coordinator';
    if (c.stage === 'pricing') return ss === 'P2' || ss === 'P3' ? 'coordinator' : 'agent';
    if (c.stage === 'booking') return ss === 'B2' ? (partnerServed ? 'dispatcher' : 'field') : 'agent';
    if (c.stage === 'deployment') return ss === 'D1' ? (c.service_names?.includes('Doctor') ? 'doctor' : 'field') : (ss === 'D2' ? (partnerServed ? 'dispatcher' : 'field') : 'agent');
    if (c.stage === 'completion') return 'agent';
    if (c.stage === 'payment') return ss === 'Y2' || ss === 'Y3' ? 'coordinator' : 'agent';
    if (c.stage === 'closure') return ss === 'Z1' ? (partnerServed ? 'dispatcher' : 'field') : 'agent';
    return 'agent';
  };
  return (
    <div className="stepper mt-12 cd-stepper" aria-label="Case stages">
      {STAGES.map((s, i) => {
        const done = i < reached;
        const cur = i === reached && c.stage !== 'closed';
        const x = cur && c.stage === 'cancelled';
        const ts = stamp(s);
        return (
          <div key={s} className={`step ${done ? 'done' : ''} ${cur && !x ? 'cur' : ''} ${x ? 'x' : ''}`} aria-current={cur ? 'step' : undefined}>
            <div className="row between"><span className="n">{String(i + 1).padStart(2, '0')}</span>{done && <Icon name="check" size={12} />}{x && <Icon name="x" size={12} />}</div>
            <div className="lbl">{STAGE_LABEL[s]}</div>
            <div className="ts">{loading ? ' ' : ts && (done || cur) ? `${date(ts)} ${time(ts)}` : x ? 'Cancelled' : DASH}</div>
          </div>
        );
      })}
      {currentStageSubSteps.length > 0 && (
        <div className="substeps" aria-label={`${STAGE_LABEL[c.stage]} sub-steps`}>
          {currentStageSubSteps.map((ss, si) => {
            const ssDone = currentSubStepIdx >= 0 && (isDoneToken ? si <= currentSubStepIdx : si < currentSubStepIdx);
            const ssCur = !isDoneToken && si === currentSubStepIdx && currentSubStepIdx >= 0;
            const ssPending = !ssDone && !ssCur;
            const holder = holderFor(ss, ssCur);
            return (
              <div key={ss} className={`substep ${ssDone ? 'done' : ''} ${ssCur ? 'cur' : ''} ${ssPending ? 'pending' : ''}`}>
                <span className={`n ${ssDone ? 'done' : ''} ${ssCur ? 'cur' : ''}`}>{ssDone ? <Icon name="check" size={11} /> : String(si + 1)}</span>
                <span className="lbl">{STEP_LABEL[ss] || ss}</span>
                <span className={`holder-chip ${holder}`}>{HOLDER_LABEL[holder] || holder}</span>
                {ssCur && c.pending_manual && <Badge kind="warn" size="xs">manual</Badge>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// fixes: gate check label -> { k } (opens that editor through onFix) or { to } (a page link); addOnly hides it once met
export function GateChecklist({ checks, stage, canAct, onRaiseException, fixes = {}, onFix }) {
  const hasPending = (checks || []).some((x) => !x.ok);
  const isClosure = stage === 'closure';

  return (
    <div className="cd-gate-checklist">
      <ul className="cd-checks">
        {(checks || []).map((x) => {
          const fx = fixes[x.label];
          const verb = (!x.ok && fx?.label) || (x.ok ? 'Edit' : 'Add');
          return (
            <li key={x.label} className={x.ok ? 'ok' : 'no'}>
              <span className="cd-check-icon"><Icon name={x.ok ? 'check' : 'x'} size={12} stroke={1.8} /></span>
              <span className="grow">{x.label}</span>
              <Badge kind={x.ok ? 'ok' : 'danger'}>{x.ok ? 'Met' : 'Pending'}</Badge>
              {fx && !(fx.addOnly && x.ok) && (fx.to
                ? <Link className="btn xs ghost cd-check-fix" to={fx.to} aria-label={`${verb}: ${x.label}`}><Icon name="edit" size={12} />{verb}</Link>
                : <Button size="xs" kind="ghost" className="cd-check-fix" icon={x.ok ? 'edit' : 'plus'} aria-label={`${verb}: ${x.label}`} onClick={() => onFix(fx.k)}>{verb}</Button>)}
            </li>
          );
        })}
      </ul>
      {isClosure && hasPending && canAct && onRaiseException && (
        <div className="row wrap between gap-8 mt-12 pt-8" style={{ borderTop: '1px solid var(--line-2)' }}>
          <span className="small muted">Pending balance or service unfulfilled? Document reasons for supervisor approval:</span>
          <Button size="sm" kind="warn" icon="flag" onClick={onRaiseException}>Raise Closure Exception Escalation</Button>
        </div>
      )}
    </div>
  );
}

function GateCard({ c, gates, canAct, onRaiseException, fixes, onFix }) {
  const [run, busy] = useAction();
  const [err, setErr] = useState(null);
  const [note, setNote] = useState('');
  const g = gates.data;
  useEffect(() => setErr(null), [c.stage]);
  if (!isOpenStage(c.stage)) return null;
  const next = g?.next;
  const label = next === 'closed' ? 'Close case' : `Advance to ${STAGE_LABEL[next] || next}`;
  const advance = async () => {
    setErr(null);
    await run(async () => {
      try { await rpc('advance_case', { p_case: c.id, p_note: note.trim() || null }); setNote(''); }
      catch (e) { setErr(e.message); throw e; }
    }, next === 'closed' ? 'Case closed' : `Moved to ${STAGE_LABEL[next]}`);
  };
  return (
    <Panel title={<span className="row gap-8"><Icon name="lock" size={14} /><h3>Stage gate · {STAGE_LABEL[c.stage]}</h3></span>}
      sub={next ? `All checks must pass before ${next === 'closed' ? 'closing' : `moving to ${STAGE_LABEL[next]}`}` : null}
      actions={g && <Badge kind={g.ready ? 'ok' : 'warn'}>{g.ready ? 'Ready' : `${g.checks.filter((x) => !x.ok).length} pending`}</Badge>}>
      {!g ? <Skeleton lines={3} /> : (
        <div className="cd-gate">
          <GateChecklist checks={g.checks} stage={c.stage} canAct={canAct} onRaiseException={onRaiseException} fixes={fixes} onFix={onFix} />
          {canAct && next && c.stage !== 'pricing' && (
            <div className="cd-advance mt-12">
              <Input className="sm" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note for the stage history (optional)" aria-label="Stage note" />
              <Button kind="primary" icon="chevron" disabled={!g.ready || busy} onClick={advance}>{label}</Button>
            </div>
          )}
          {canAct && c.stage === 'pricing' && (
            <div className="small muted mt-12">The customer accepts with the link sent with the quote and terms, or record 'Yes, accepted' under Customer response, to move to Booking.</div>
          )}
          {err && <div className="cd-err mt-8"><Icon name="alert" size={13} />{err}</div>}
        </div>
      )}
    </Panel>
  );
}

/* =========================================================== side column */

function BriefCard({ c, brief, canAct }) {
  const [run, busy] = useAction();
  const now = useNow(60000);
  const riskKind = { high: 'danger', medium: 'warn', low: 'ok' }[brief?.risk] || '';
  return (
    <div className="ai-box">
      <div className="ai-head">
        <span className="row gap-8"><AiTag>AI brief</AiTag>{brief?.generated_at && <span className="tiny muted">{agoC(brief.generated_at, now)}</span>}</span>
        {canAct && brief && <Button size="xs" kind="ghost" icon="refresh" disabled={busy} onClick={() => run(() => aiBrief(c.id), 'Brief refreshed')}>Refresh</Button>}
      </div>
      {busy && !brief ? <Skeleton lines={4} /> : brief ? (
        <div className="col gap-8">
          <p className="small">{brief.summary}</p>
          {brief.next_action && <div><div className="upper">Next action</div><div className="small mt-4">{brief.next_action}</div></div>}
          <div className="row wrap gap-8">
            {brief.owner && <Badge kind="outline">Owner: {brief.owner}</Badge>}
            {brief.risk && <Badge kind={riskKind} dot>Risk {brief.risk}</Badge>}
          </div>
          {brief.risk_reason && <div className="tiny muted">{brief.risk_reason}</div>}
          {brief.patient_message_hint && <div className="tiny"><span className="muted">Suggested message:</span> {brief.patient_message_hint}</div>}
          <div className="tiny faint">Advisory only. Review before acting.</div>
        </div>
      ) : (
        <div className="col gap-8">
          <p className="small muted">No brief yet for this case. The brief reads the timeline, gates and SLA timers and suggests the next step.</p>
          {canAct && <div><Button size="sm" icon="ai" disabled={busy} onClick={() => run(() => aiBrief(c.id), 'Brief generated')}>{busy ? 'Generating' : 'Generate brief'}</Button></div>}
        </div>
      )}
    </div>
  );
}

/* =========================================================== providers and requirements */

function ProvidersPanel({ c, refs, canRefer }) {
  const [pick, setPick] = useState('');
  const [note, setNote] = useState('');
  const [run, busy] = useAction();
  const providers = useLoad(() => (canRefer ? q(db.from('providers').select('id,code,name').is('active', true).order('code', { ascending: false })) : []), [canRefer]);
  const rows = refs.data || [];
  const others = (providers.data || []).filter((p) => !rows.some((r) => r.provider_id === p.id && !['cancelled', 'declined'].includes(r.status)));
  const send = () => run(async () => { await rpc('refer_case', { p_case: c.id, p_provider: pick, p_note: note.trim() || null }); setPick(''); setNote(''); refs.reload(); }, 'Lead sent');
  return (
    <Panel title="Providers" sub="Who delivers this case. Shared: case ID, patient details, requirements. Never recordings.">
      {refs.loading ? <Skeleton lines={2} /> : rows.length ? (
        <div className="col gap-12">
          {rows.map((r) => (
            <div key={r.id} className="col gap-4">
              <div className="row between"><strong className="small">{r.provider_name}</strong><RefBadge status={r.status} /></div>
              {r.provider_code !== 'SM' && <ProviderProgress referralId={r.id} />}
              <div className="tiny muted">{r.service_names || (r.categories || []).join(', ') || 'Sent by hand'}{r.assigned_name ? ` · ${r.assigned_name}` : ''}</div>
              {r.scheduled_at && r.status === 'scheduled' && <div className="tiny">Visit {dateTime(r.scheduled_at)}</div>}
              {r.decline_reason && r.status === 'declined' && <div className="tiny danger-text">Declined: {r.decline_reason}</div>}
              {r.last_note && r.status !== 'declined' && <div className="tiny muted">Last note: {r.last_note}</div>}
              <LeadActions lead={r} onDone={refs.reload} />
            </div>
          ))}
        </div>
      ) : <div className="small muted">Not sent to a provider yet. Add services, or send it by hand below.</div>}
      {canRefer && others.length > 0 && (
        <div className="col gap-8 mt-12">
          <hr />
          <Select value={pick} onChange={(e) => setPick(e.target.value)} placeholder="Send to provider..." options={others.map((p) => [p.id, p.name])} />
          {pick && <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note for the provider (optional)" />}
          {pick && <div><Button size="sm" kind="primary" disabled={busy} onClick={send}>Send lead</Button></div>}
        </div>
      )}
    </Panel>
  );
}

function RequirementsPanel({ c, canEdit, branches, fix }) {
  const [edit, setEdit] = useState(false);
  const [f, setF] = useState({});
  const [run, busy] = useAction();
  const toast = useToast();
  const [additionalInfoOpen, setAdditionalInfoOpen] = useState(false);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  // Building / floor / ward / room / bed are typed by the coordinator, so editing one unlinks the case from hospital_locations.
  const setHospital = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value, hospital_location_id: null }));
  const home = c.service_location !== 'hospital'; // a hospital case takes its address from the branch
  const start = () => {
    setF({ branch: c.branch || '', services_requested: c.services_requested || '', additional_info: c.additional_info || '',
      hospital_location_id: c.hospital_location_id || null,
      hospital_building: c.hospital_building || '', hospital_floor: c.hospital_floor || '', hospital_ward: c.hospital_ward || '',
      hospital_room: c.hospital_room || '', hospital_bed: c.hospital_bed || '',
      expected_discharge_on: dayStr(c.expected_discharge_on), requested_service_start_on: dayStr(c.requested_service_start_on), requested_service_end_on: dayStr(c.requested_service_end_on),
      referral_subtype: c.referral_subtype || '', address: c.address || '', pincode: c.pincode || '' });
    setAdditionalInfoOpen(Boolean(c.additional_info && c.additional_info.trim()));
    setEdit(true);
  };
  useEffect(() => { if (fix?.k === 'requirements' && canEdit) start(); }, [fix]); // eslint-disable-line react-hooks/exhaustive-deps
  const referral = c.source_channel === 'referral';
  const isHosp = c.service_location === 'hospital';
  const isCoordinatorStage = ['enquiry', 'pricing'].includes(c.stage);
  const badDate = (f.expected_discharge_on && !isDay(f.expected_discharge_on)) || (f.requested_service_start_on && !isDay(f.requested_service_start_on)) || (f.requested_service_end_on && !isDay(f.requested_service_end_on));
  const badOrder = f.requested_service_start_on && f.requested_service_end_on && f.requested_service_end_on < f.requested_service_start_on;
  const badPin = !isCoordinatorStage && f.pincode?.trim() && !/^\d{6}$/.test(f.pincode.trim());
  const badAddress = !isCoordinatorStage && home && !f.address?.trim();
  const save = () => run(async () => {
    const res = await rpc('set_case_requirements', { p_case: c.id, p: {
      branch: f.branch || null, services_requested: f.services_requested.trim() || null, additional_info: f.additional_info.trim() || null,
      expected_discharge_on: f.expected_discharge_on || null, requested_service_start_on: f.requested_service_start_on || null, requested_service_end_on: f.requested_service_end_on || null,
      ...(referral ? { referral_subtype: f.referral_subtype || null } : {}),
      ...(isHosp ? {
        hospital_location_id: f.hospital_location_id || null,
        hospital_building: f.hospital_building?.trim() || null,
        hospital_floor: f.hospital_floor?.trim() || null,
        hospital_ward: f.hospital_ward?.trim() || null,
        hospital_room: f.hospital_room?.trim() || null,
        hospital_bed: f.hospital_bed?.trim() || null,
      } : {}),
      address: f.address.trim() || null,
      pincode: f.pincode.trim() || null,
    } });
    if (res?.equipment_warning) toast(res.equipment_warning);
    setEdit(false);
  }, 'Requirements saved');
  return (
    <Panel title="Requirements" actions={canEdit && <Button size="xs" kind="ghost" icon="edit" onClick={start}>Edit</Button>}>
      <dl className="kv">
        <dt>Expected discharge</dt><dd>{c.expected_discharge_on ? <strong>{dayLong(c.expected_discharge_on)}</strong> : DASH}</dd>
        {c.deliver_by && c.has_equipment && <><dt>Deliver by</dt><dd className={new Date(c.deliver_by) < new Date() ? 'danger-text' : new Date(c.deliver_by) < new Date(Date.now() + 2 * 3600000) ? 'warn-text' : ''}><strong>{dateTime(c.deliver_by)} IST</strong></dd></>}
        <dt>Service start requested</dt><dd>{c.requested_service_start_on ? <strong>{dayLong(c.requested_service_start_on)}</strong> : DASH}</dd>
        <dt>Service end / renewal date</dt><dd>{c.requested_service_end_on ? <strong>{dayLong(c.requested_service_end_on)}</strong> : DASH}</dd>
        <dt>Branch</dt><dd>{c.branch || <span className="warn-text">Not set</span>}</dd>
        {isHosp && <><dt>Hospital location</dt><dd>{[c.hospital_building, c.hospital_floor, c.hospital_ward, c.hospital_room ? `Room ${c.hospital_room}` : '', c.hospital_bed ? `Bed ${c.hospital_bed}` : ''].filter(Boolean).join(' · ') || DASH}</dd></>}
        {referral && <><dt>Referral through</dt><dd>{c.referral_subtype || <span className="warn-text">Not set</span>}</dd></>}
        <dt>Request</dt><dd className="small">{c.services_requested || DASH}</dd>
        <dt>Additional info</dt><dd className="small" style={{ whiteSpace: 'pre-wrap', cursor: additionalInfoOpen || c.additional_info ? 'default' : 'pointer', color: c.additional_info ? 'inherit' : '#8a8a8a' }} onClick={() => { if (!c.additional_info) setAdditionalInfoOpen(true); }}>{c.additional_info || (additionalInfoOpen ? '' : '+ Add additional information')}</dd>
        {c.external_ref && <><dt>Old CRM ID</dt><dd className="mono small">{c.external_ref}</dd></>}
      </dl>
      {edit && (
        <Modal title={`Requirements · ${c.case_no}`} onClose={() => setEdit(false)} footer={<><Button onClick={() => setEdit(false)}>Cancel</Button><Button kind="primary" disabled={busy || badDate || badOrder || badPin || badAddress} onClick={save}>Save</Button></>}>
          <div className="form-grid">
            <Field label="Visit address" hint={isHosp ? 'Hospital visit · defaults to branch address' : isCoordinatorStage ? 'optional during coordinator stage' : 'where the service is given'} className="span2"><Input value={f.address} onChange={set('address')} placeholder="Flat, building, street, locality or hospital address" /></Field>
            <Field label="Pincode" hint={isHosp ? '6 digits · defaults to branch pincode' : isCoordinatorStage ? 'optional during coordinator stage' : badPin ? '6 digits' : 'sets the zone'}><Input value={f.pincode} onChange={set('pincode')} className="mono" inputMode="numeric" maxLength={6} /></Field>
            <Field label="Expected discharge date" hint="expected, not confirmed"><Input type="date" value={f.expected_discharge_on} onChange={set('expected_discharge_on')} /></Field>
            <Field label="Requested service start date" hint="optional, when care ends or should be renewed"><Input type="date" value={f.requested_service_start_on} onChange={set('requested_service_start_on')} /></Field>
            <Field label="Service end / renewal date" hint="optional, when care ends or should be renewed"><Input type="date" value={f.requested_service_end_on} onChange={set('requested_service_end_on')} /></Field>
            <Field label="Branch"><Select value={f.branch} onChange={set('branch')} placeholder="Not set" options={branches} /></Field>
            {isHosp && <>
              <Field label="Building" hint="typed as on the ward board"><Input value={f.hospital_building} onChange={setHospital('hospital_building')} placeholder="e.g. Main building" /></Field>
              <Field label="Floor"><Input value={f.hospital_floor} onChange={setHospital('hospital_floor')} placeholder="e.g. 4th floor" /></Field>
              <Field label="Ward"><Input value={f.hospital_ward} onChange={setHospital('hospital_ward')} placeholder="e.g. Ward 4B" /></Field>
              <Field label="Room"><Input value={f.hospital_room} onChange={setHospital('hospital_room')} placeholder="e.g. 402" /></Field>
              <Field label="Bed"><Input value={f.hospital_bed} onChange={setHospital('hospital_bed')} placeholder="e.g. B-12" /></Field>
            </>}
            {referral && <Field label="Referral through"><Select value={f.referral_subtype} onChange={set('referral_subtype')} placeholder="Select referral source" options={REFERRAL_SOURCES} /></Field>}
            <Field label="Request" hint="as the caller said it" className="span2"><Input value={f.services_requested} onChange={set('services_requested')} /></Field>
            {additionalInfoOpen || (f.additional_info && f.additional_info.trim()) ? (
              <Fragment>
                <AIRephraseTextarea
                  caseId={c.id}
                  value={f.additional_info}
                  onChange={set('additional_info')}
                  label="Additional information"
                  hint="customer requirements, timings, preferences"
                  placeholder=""
                  rows={4}
                  maxLength={2000}
                />
              </Fragment>
            ) : (
              <Button size="xs" kind="ghost" onClick={() => setAdditionalInfoOpen(true)}>Additional information</Button>
            )}
          </div>
          {badDate && <div className="tiny danger-text mt-8">Enter real calendar dates.</div>}
          {badPin && <div className="tiny danger-text mt-8">Enter a 6-digit pincode.</div>}
          {badAddress && <div className="tiny danger-text mt-8">Enter the visit address.</div>}
          {badOrder && <div className="tiny danger-text mt-8">Service end / renewal date cannot be before start date.</div>}
        </Modal>
      )}
    </Panel>
  );
}

function PatientPanel({ c, canAct }) {
  const [run, busy] = useAction();
  const consent = c.consent_verbal_at || c.consent_digital_at;
  return (
    <Panel title="Patient & consent" actions={<Link className="small" to={`/patients/${c.patient_id}`}>Patient record</Link>}>
      <dl className="kv">
        <dt>Patient</dt><dd><strong>{c.patient_name}</strong>{ageGender(c) && <span className="muted"> · {ageGender(c)}</span>}</dd>
        <dt>Mobile</dt><dd className="mono">{c.patient_mobile || DASH}</dd>
        <dt>Relative</dt><dd>{c.caller_name || DASH}{c.caller_relation ? <span className="muted"> · {c.caller_relation}</span> : null}{c.caller_mobile_display ? <div className="mono small muted">{c.caller_mobile_display}</div> : null}</dd>
        <dt>Address</dt><dd>{c.address || <span className="danger-text">Missing</span>}</dd>
        <dt>Landmark</dt><dd>{c.patient_landmark || DASH}</dd>
        <dt>Locality</dt><dd>{c.patient_locality || DASH}</dd>
        <dt>Pincode · zone</dt><dd><span className="mono">{c.pincode || DASH}</span> · {c.zone_name || <span className="warn-text">Unmapped</span>}</dd>
        {c.preferred_slot && <><dt>Preferred slot</dt><dd>{dateTime(c.preferred_slot)}</dd></>}
        {c.clinical_notes && <><dt>Clinical notes</dt><dd className="small">{c.clinical_notes}</dd></>}
      </dl>
      <hr />
      <div className="upper mb-8">Consent (DPDP)</div>
      <div className="col gap-4 small">
        <div className="row between"><span>Verbal, on recorded call</span>{c.consent_verbal_at ? <Badge kind="ok">{dateTime(c.consent_verbal_at)}</Badge> : <Badge kind="warn">Not recorded</Badge>}</div>
        <div className="row between"><span>Digital, at visit</span>{c.consent_digital_at ? <Badge kind="ok">{dateTime(c.consent_digital_at)}</Badge> : <Badge>Pending</Badge>}</div>
      </div>
      {canAct && !c.consent_verbal_at && (
        <Button className="mt-12" size="sm" icon="check" disabled={busy} onClick={() => run(() => rpc('record_consent', { p_patient: c.patient_id, p_kind: 'verbal', p_call: null }), 'Verbal consent recorded')}>Record verbal consent</Button>
      )}
      {!consent && <div className="tiny warn-text mt-8">No consent on file: the enquiry cannot move to pricing.</div>}
    </Panel>
  );
}

function SlaPanel({ timers }) {
  const rows = timers.data || [];
  return (
    <Panel title="SLA timers" sub="This case, including complaint timers" tight>
      {timers.loading ? <div className="panel-body"><Skeleton lines={3} /></div> : rows.length ? rows.map((t) => (
        <div key={t.id} className="list-row">
          <div className="grow">
            <div className="small strong">{SLA_LABEL[t.policy_key] || t.policy_key}</div>
            <div className="tiny muted">Started {time(t.started_at)} · due {dateTime(t.due_at)}</div>
          </div>
          {t.status === 'running' ? <Countdown due={t.due_at} compact /> : t.status === 'met' ? <Badge kind="ok">Met {time(t.met_at)}</Badge> : t.status === 'breached' ? <Badge kind="danger">Breached{t.met_at ? `, met ${time(t.met_at)}` : ''}</Badge> : <Badge>Stopped</Badge>}
        </div>
      )) : <Empty title="No SLA timers yet">Timers start at pricing, quote, booking and dispatch.</Empty>}
    </Panel>
  );
}

function OpenItems({ c, gates, escs, cmps, appr, pays, phase }) {
  const list = [];
  (escs || []).filter((e) => e.status !== 'resolved').forEach((e) => list.push({ k: e.id, icon: 'flag', tone: ['clinical', 'emergency'].includes(e.type) ? 'danger' : 'warn', t: `Escalation L${e.level} · ${e.type}`, d: e.trigger_text, to: '/escalations' }));
  (cmps || []).filter((k) => ['open', 'acknowledged'].includes(k.status)).forEach((k) => list.push({ k: k.id, icon: 'alert', tone: k.severity === 'routine' ? 'warn' : 'danger', t: `Complaint ${k.ref_no || ''} · ${k.status}`, d: k.description, to: '/complaints' }));
  (appr || []).filter((a) => a.status === 'pending').forEach((a) => list.push({ k: a.id, icon: 'stamp', tone: 'warn', t: 'Waiting for Hinduja approver', d: a.title, to: '/approvals' }));
  const outstanding = Math.max(0, Number(c.total) - Number(c.amount_collected));
  if (phase >= 4 && outstanding > 0 && isOpenStage(c.stage)) list.push({ k: 'due', icon: 'rupee', tone: 'warn', t: `${inr(outstanding)} outstanding`, d: 'Collect via UPI, payment link or card' });
  const unrec = (pays || []).filter((p) => !p.reconciled);
  if (unrec.length) list.push({ k: 'rec', icon: 'rupee', tone: unrec.some((p) => p.exception) ? 'danger' : '', t: `${unrec.length} payment${unrec.length > 1 ? 's' : ''} not reconciled`, d: unrec.some((p) => p.exception) ? 'Exception raised' : 'Match against gateway or bank' });
  if (gates && isOpenStage(c.stage)) gates.checks.filter((x) => !x.ok).forEach((x) => list.push({ k: 'g' + x.label, icon: 'lock', tone: '', t: x.label, d: `Gate for ${STAGE_LABEL[gates.next] || gates.next}` }));
  return (
    <Panel title="Open items" actions={list.length ? <Badge kind="outline">{list.length}</Badge> : null} tight>
      {list.length ? list.map((x) => (
        <div key={x.k} className="list-row">
          <span className={`cd-oi ${x.tone}`}><Icon name={x.icon} size={13} /></span>
          <div className="grow"><div className="small strong">{x.t}</div>{x.d && <div className="tiny muted truncate" title={x.d}>{x.d}</div>}</div>
          {x.to && <Link to={x.to} className="tiny">Open</Link>}
        </div>
      )) : <Empty title="Nothing open on this case" />}
    </Panel>
  );
}

/* =========================================================== services & quote */

function ItemPeriodModal({ item, caseRecord, busy, onClose, onSave }) {
  const isShift = unitKey(item.unit) === 'shift';
  const isMonth = unitKey(item.unit) === 'month';
  const isNursing = item.category === 'nursing' || isShift || ['12 hours', '24 hours'].includes(unitKey(item.unit));
  const defaultPeriod = [7, 15, 30].includes(Number(caseRecord.plan_days)) ? Number(caseRecord.plan_days) : 7;
  const initialDays = item.period_days || defaultPeriod;
  const initialChoice = [7, 15, 30].includes(initialDays) ? String(initialDays) : 'custom';

  const [choice, setChoice] = useState(initialChoice);
  const [customDays, setCustomDays] = useState(String(initialDays));
  const [start, setStart] = useState(() => dayStr(item.service_start_on || caseRecord.requested_service_start_on || caseRecord.expected_discharge_on));
  const [cover, setCover] = useState(item.cover_per_day || 1);
  const [shift, setShift] = useState(item.shift || (isNursing ? 'day' : ''));
  const [staffCount, setStaffCount] = useState(item.staff_count || 1);
  const [visitTime, setVisitTime] = useState(item.visit_time ? item.visit_time.slice(0, 5) : '');

  const effectiveDays = choice === 'custom' ? Number(customDays) : Number(choice);

  const handleSave = () => {
    if (!effectiveDays || effectiveDays < 1 || effectiveDays > 365) return;
    onSave(effectiveDays, start || null, isShift ? Number(cover) : null, shift || null, Number(staffCount) || 1, visitTime || null);
  };

  const handleClear = () => {
    onSave(null, null, null, null, null);
  };

  return (
    <Modal title={`Service period · ${item.service_name}`} onClose={onClose}
      footer={<>
        {item.period_days != null && <Button kind="ghost" disabled={busy} onClick={handleClear}>Clear period</Button>}
        <div className="grow" />
        <Button onClick={onClose}>Cancel</Button>
        <Button kind="primary" disabled={busy || !effectiveDays || effectiveDays < 1 || effectiveDays > 365 || (start && !isDay(start))} onClick={handleSave}>Save</Button>
      </>}>
      <div className="col gap-12">
        {isNursing && (
          <div className="grid g2 gap-8">
            <Field label="Shift">
              <Select value={shift} onChange={(e) => setShift(e.target.value)} options={[['day', 'Day Shift (12h)'], ['night', 'Night Shift (12h)'], ['24h', '24-hour Full Day']]} />
            </Field>
            <Field label="Staff / Nurse Count">
              <Input type="number" min="1" max="20" value={staffCount} onChange={(e) => setStaffCount(Math.max(1, Number(e.target.value) || 1))} />
            </Field>
          </div>
        )}
        <Field label="Service period">
          <Select value={choice} onChange={(e) => setChoice(e.target.value)} options={[['7', '7 days'], ['15', '15 days'], ['30', '30 days'], ['custom', 'Custom']]} />
        </Field>
        {choice === 'custom' && (
          <Field label="Days (1-365)">
            <Input type="number" min="1" max="365" value={customDays} onChange={(e) => setCustomDays(e.target.value)} />
          </Field>
        )}
        <Field label="Start date" hint="empty defaults to case requested start or expected discharge">
          <Input type="date" value={start} onChange={(e) => setStart(e.target.value)} />
        </Field>
        {isShift && (
          <Field label="Cover">
            <Select value={cover} onChange={(e) => setCover(Number(e.target.value))} options={[[1, '12-hour (1 shift a day)'], [2, '24-hour (2 shifts a day)']]} />
          </Field>
        )}
        {(isNursing || isTimed(item)) && item.period_days && (
          <Field label="Visit time (daily)" hint="Clock time for daily visits">
            <Input type="time" value={visitTime} onChange={(e) => setVisitTime(e.target.value)} />
          </Field>
        )}
        {isMonth && effectiveDays > 0 && (
          <div className="tiny muted">Billed per month: {Math.ceil(effectiveDays / 30)} month(s)</div>
        )}
      </div>
    </Modal>
  );
}

const DECLINE_REASONS = [
  ['price', 'Price too high'],
  ['timing', 'Timing / start date issue'],
  ['chose_other_provider', 'Chose another provider'],
  ['not_needed', 'Service no longer needed'],
  ['no_reply', 'No reply / unreachable'],
  ['other', 'Other'],
];

function ServicesQuote({ c, items, services, templates, approvals, canAct, band, workspace }) {
  const { profile, can } = useAuth();
  const toast = useToast();
  const [run, busy] = useAction();
  const editable = canAct && ['enquiry', 'pricing'].includes(c.stage);
  // Services first, then equipment / beds / consumables, as in the quotation (sort is stable, so each keeps its order)
  const rows = [...(items.data || [])].sort((a, b) => isProduct(a) - isProduct(b));
  // hospital names for hospital-pickup lines (floor / ward, room, bed and discharge are on the line itself)
  const hasPickup = rows.some((r) => r.duty_location === 'hospital');
  const hospLocs = useLoad(() => (hasPickup ? q(db.from('hospital_locations').select('id,branch,building')) : []), [hasPickup], ['hospital_locations']);
  const locById = useMemo(() => Object.fromEntries((hospLocs.data || []).map((h) => [h.id, h])), [hospLocs.data]);
  const split = quoteSplit(rows);
  const hasSvc = rows.some((r) => !r.excluded && !isProduct(r));
  const hasEqp = rows.some((r) => !r.excluded && isProduct(r));
  const [pick, setPick] = useState('');
  const [qty, setQty] = useState('1');
  const reqSpan = (c.requested_service_start_on && c.requested_service_end_on && isDay(c.requested_service_start_on) && isDay(c.requested_service_end_on))
    ? Math.round((Date.parse(c.requested_service_end_on) - Date.parse(c.requested_service_start_on)) / 86400e3) + 1 : null;
  const defaultPeriod = [7, 15, 30].includes(Number(c.plan_days)) ? Number(c.plan_days) : (reqSpan && reqSpan >= 1 && reqSpan <= 365 ? reqSpan : 7);
  const defaultStart = dayStr(c.requested_service_start_on || c.expected_discharge_on);
  const [periodChoice, setPeriodChoice] = useState(() => String(defaultPeriod));
  const [customDays, setCustomDays] = useState(() => String(defaultPeriod));
  const [startDate, setStartDate] = useState(() => defaultStart);
  const [coverPerDay, setCoverPerDay] = useState(1);
  const [editPeriod, setEditPeriod] = useState(null);
  const [drop, setDrop] = useState(null);
  const [pct, setPct] = useState(String(Number(c.discount_pct) || ''));
  const [reason, setReason] = useState('');
  useEffect(() => { setPct(String(Number(c.discount_pct) || '')); }, [c.discount_pct]);
  // Quote and Terms & Conditions: by e-mail by default (quotation + Terms PDFs, Accept button); on WhatsApp
  // (acceptance link in the message) when the customer gives no e-mail
  const patientQ = useLoad(() => (c.patient_id ? q(db.from('patients').select('id,email').eq('id', c.patient_id)) : null), [c.patient_id], ['patients']);
  const custEmail = String(patientQ.data?.[0]?.email || '').trim();
  const hasEmail = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(custEmail);
  const accQ = useLoad(() => q(db.from('v_quote_acceptances').select('*').eq('case_id', c.id).order('sent_at', { ascending: false }).limit(1)), [c.id], ['quote_acceptances']);
  const lastAcc = accQ.data?.[0] || null;
  const termsQ = useLoad(() => q(db.from('v_terms_documents').select('id,version,title').eq('is_active', true).limit(1)), [], ['terms_documents']);
  const activeTerms = termsQ.data?.[0] || null;
  const quoteTpls = templates.filter((t) => ['whatsapp', 'email'].includes(t.kind));
  const defaultTpl = (hasEmail ? quoteTpls.find((t) => t.code === 'T-12') : quoteTpls.find((t) => t.code === 'T-03'))?.id
    || quoteTpls.find((t) => t.kind === (hasEmail ? 'email' : 'whatsapp'))?.id || quoteTpls[0]?.id || '';
  const [tplId, setTplId] = useState('');
  const tid = tplId || defaultTpl;
  const tplKind = quoteTpls.find((t) => t.id === tid)?.kind;
  const showQuote = canAct && c.stage === 'pricing';
  const askEmail = canAct && ['enquiry', 'pricing'].includes(c.stage) && !!c.requirements_reviewed_at && patientQ.data && !hasEmail;
  const preview = useLoad(() => (showQuote && tid ? rpc('render_template', { p_template: tid, p_case: c.id }) : null), [showQuote, tid, c.subtotal, c.total, c.discount_amount, rows.length]);
  const used = new Set(rows.map((r) => r.service_id));
  const avail = services;
  const [addShift, setAddShift] = useState('day');
  const [addStaffCount, setAddStaffCount] = useState(1);
  const disc = approvals.filter((a) => a.kind === 'discount');
  const lastDisc = disc[0];
  const current = Object.fromEntries(services.map((s) => [s.id, s]));
  // the quote keeps the prices it was made with; a draft can take today's rate card on purpose
  const behind = rows.filter((r) => !r.excluded && (r.priced_at == null || (current[r.service_id] && current[r.service_id].version !== r.price_version)));
  const canRefresh = editable && c.quote_status !== 'sent' && !c.signoff_at && behind.length > 0;
  const [refresh, setRefresh] = useState(false);
  const [qk, ql] = QUOTE_KIND[c.quote_status] || ['', c.quote_status];
  const pctNum = Number(pct || 0);
  const overBand = band != null && pctNum > Number(band);
  const [shareQuotation, setShareQuotation] = useState(null);
  const [declineOpen, setDeclineOpen] = useState(false);
  const [declineReason, setDeclineReason] = useState('price');
  const [declineNote, setDeclineNote] = useState('');
  const canRecordResp = c.stage === 'pricing' && (
    (profile?.role === 'coordinator' && (c.coordinator_id === profile?.id || c.owner_id === profile?.id)) ||
    (profile?.role === 'agent' && c.owner_id === profile?.id)
  );

  const activeItems = rows.filter((r) => !r.excluded);
  const unselectedPartners = activeItems.filter((r) => !r.partner_id);
  const allPartnersChosen = activeItems.length > 0 && unselectedPartners.length === 0;

  const enrichItemsWithPartners = async (rawItems) => {
    try {
      const provs = await q(db.from('providers').select('id,name,code'));
      const provMap = Object.fromEntries((provs || []).map((p) => [p.id, p.name]));
      return rawItems.map((it) => ({
        ...it,
        partner_name: it.partner_id ? provMap[it.partner_id] : null,
      }));
    } catch {
      return rawItems;
    }
  };

  const handleDownloadPdf = async () => {
    if (!activeItems.length) {
      toast('No active services added to this case yet.', 'warn');
      return;
    }
    if (unselectedPartners.length > 0) {
      toast('Choose a partner for every service before generating the quotation PDF.', 'warn');
      return;
    }
    const unpriced = activeItems.filter((r) => !r.unit_price || Number(r.unit_price) <= 0);
    if (unpriced.length) {
      toast(`Cannot generate quotation: ${unpriced.length} service(s) have no approved rate-card pricing.`, 'error');
      return;
    }
    try {
      await rpc('log_access', {
        p_action: 'export',
        p_entity: 'case',
        p_entity_id: c.id,
        p_meta: { what: 'quotation_pdf' },
      }).catch(() => {});
      const enriched = await enrichItemsWithPartners(activeItems);
      downloadQuotationPdf({ k: c, patient: null, items: enriched, workspace });
      toast.ok(`Quotation PDF downloaded for Case ${c.case_no}`);
    } catch (err) {
      toast(err.message || 'Failed to generate quotation PDF', 'error');
    }
  };

  const handleShareQuote = async () => {
    if (!activeItems.length) {
      toast('No active services added to this case yet.', 'warn');
      return;
    }
    if (unselectedPartners.length > 0) {
      toast('Choose a partner for every service before sharing the quotation.', 'warn');
      return;
    }
    const unpriced = activeItems.filter((r) => !r.unit_price || Number(r.unit_price) <= 0);
    if (unpriced.length) {
      toast(`Cannot generate quotation: ${unpriced.length} service(s) have no approved rate-card pricing.`, 'error');
      return;
    }
    try {
      await rpc('log_access', {
        p_action: 'export',
        p_entity: 'case',
        p_entity_id: c.id,
        p_meta: { what: 'quotation_pdf' },
      }).catch(() => {});
      const enriched = await enrichItemsWithPartners(activeItems);
      setShareQuotation({ k: c, patient: null, items: enriched, workspace });
    } catch (err) {
      toast(err.message || 'Failed to prepare quotation for sharing', 'error');
    }
  };

  const updateCount = async (r, newCount) => {
    const cnt = Math.max(1, newCount);
    if (isTimed(r)) {
      await run(() => rpc('set_item_period', {
        p_item: r.id,
        p_days: r.period_days,
        p_cover: r.cover_per_day,
        p_shift: r.shift,
        p_staff_count: cnt,
        p_visit_time: r.visit_time,
      }), 'Staff quantity updated');
    } else {
      await run(() => q(db.from('case_items').update({ qty: cnt, staff_count: cnt }).eq('id', r.id)), 'Quantity updated');
    }
  };

  const updateDays = async (r, newDays) => {
    const days = Math.max(1, Math.min(365, newDays));
    await run(() => rpc('set_item_period', {
      p_item: r.id,
      p_days: days,
      p_cover: r.cover_per_day,
      p_shift: r.shift,
      p_staff_count: r.staff_count || 1,
      p_visit_time: r.visit_time,
    }), 'Service days updated');
  };

  const add = async () => {
    if (!pick) return;
    const s = avail.find((x) => x.id === pick);
    const isShiftService = s?.category === 'nursing' || unitKey(s?.unit) === 'shift' || ['12 hours', '24 hours'].includes(unitKey(s?.unit));
    if (isTimed(s)) {
      const days = periodChoice === 'custom' ? Number(customDays) : Number(periodChoice);
      if (!days || days < 1 || days > 365) {
        toast('Service period must be 1 to 365 days', 'error');
        return;
      }
      const payload = {
        case_id: c.id,
        service_id: pick,
        period_days: days,
        cover_per_day: unitKey(s?.unit) === 'shift' ? (Number(coverPerDay) || 1) : 1,
        shift: isShiftService ? addShift : null,
        staff_count: isShiftService ? Math.max(1, addStaffCount) : 1,
      };
      if (startDate) {
        if (!isDay(startDate)) {
          toast('Enter a valid start date (YYYY-MM-DD)', 'error');
          return;
        }
        payload.service_start_on = startDate;
      }
      const r = await run(() => q(db.from('case_items').insert(payload)), 'Service added from rate card');
      if (r !== undefined) {
        setPick('');
        setPeriodChoice(String(defaultPeriod));
        setCustomDays(String(defaultPeriod));
        setStartDate(defaultStart);
        setCoverPerDay(1);
        setAddStaffCount(1);
        setAddShift('day');
      }
    } else {
      const cnt = Math.max(1, Number(qty) || 1);
      const r = await run(() => q(db.from('case_items').insert({
        case_id: c.id,
        service_id: pick,
        qty: cnt,
        staff_count: cnt,
        shift: isShiftService ? addShift : null,
      })), 'Service added from rate card');
      if (r !== undefined) { setPick(''); setQty('1'); setAddStaffCount(1); }
    }
  };

  const addSplitDayNight = async () => {
    if (!pick) return;
    const s = avail.find((x) => x.id === pick);
    const isShiftService = s?.category === 'nursing' || unitKey(s?.unit) === 'shift' || ['12 hours', '24 hours'].includes(unitKey(s?.unit));
    if (!isShiftService || addStaffCount < 2 || addShift === '24h') return;

    const days = periodChoice === 'custom' ? Number(customDays) : Number(periodChoice);
    if (!days || days < 1 || days > 365) {
      toast('Service period must be 1 to 365 days', 'error');
      return;
    }

    const basePayload = {
      case_id: c.id,
      service_id: pick,
      period_days: days,
      cover_per_day: unitKey(s?.unit) === 'shift' ? (Number(coverPerDay) || 1) : 1,
      staff_count: 1,
    };
    if (startDate) {
      if (!isDay(startDate)) {
        toast('Enter a valid start date (YYYY-MM-DD)', 'error');
        return;
      }
      basePayload.service_start_on = startDate;
    }

    const dayPayload = { ...basePayload, shift: 'day' };
    const nightPayload = { ...basePayload, shift: 'night' };

    const r = await run(() => q(db.from('case_items').insert([dayPayload, nightPayload])), 'Day & Night shifts added');
    if (r !== undefined) {
      setPick('');
      setPeriodChoice(String(defaultPeriod));
      setCustomDays(String(defaultPeriod));
      setStartDate(defaultStart);
      setCoverPerDay(1);
      setAddStaffCount(1);
      setAddShift('day');
    }
  };
  const send = async () => {
    const r = await run(async () => {
      let pdf = null;
      if (tplKind === 'email') {
        // the same quotation as "Download Quotation PDF", attached to the e-mail
        const bytes = generateQuotationPdfBytes({ k: c, patient: null, items: await enrichItemsWithPartners(activeItems), workspace });
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        pdf = btoa(bin);
      }
      return sendQuote(c.id, tid, pdf);
    });
    if (!r) return;
    accQ.reload?.();
    const d = r.delivery || {};
    if (d.error || d.skipped) toast(`Quote marked as sent, but it was not delivered: ${d.error || d.skipped}`, 'error');
    else toast.ok(`Quote and Terms v${r.terms?.version} sent on ${CHANNEL_LABEL[r.channel] || r.channel} · link valid ${r.terms?.hours} hours${d.note ? ` · ${d.note}` : ''}`);
  };
  const [emailDraft, setEmailDraft] = useState('');
  const saveEmail = () => run(async () => {
    const v = emailDraft.trim();
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v)) throw new Error('Enter a valid e-mail address');
    await q(db.from('patients').update({ email: v }).eq('id', c.patient_id));
    setEmailDraft('');
    setTplId('');
    patientQ.reload?.();
  }, 'Customer e-mail saved');

  const [renewOpen, setRenewOpen] = useState(false);
  const timedActive = activeItems.filter((r) => r.period_days && r.service_end_on);
  const canRenew = canAct && ['booking', 'deployment', 'completion', 'payment', 'closure'].includes(c.stage) && timedActive.length > 0;
  return (
    <Panel title="Services & quote" sub="Prices come only from the approved rate card"
      actions={
        <div className="row gap-8">
          <Badge kind={qk}>Quote: {ql}</Badge>
          {canRenew && (
            <Button size="xs" kind="primary" icon="refresh" disabled={busy} onClick={() => setRenewOpen(true)}>
              Renew
            </Button>
          )}
          <Button
            size="xs"
            kind="ghost"
            icon="print"
            disabled={busy || !rows.filter((r) => !r.excluded).length}
            onClick={handleDownloadPdf}
          >
            Download Quotation PDF
          </Button>
        </div>
      } tight>
      {renewOpen && (
        <RenewServiceModal
          c={c}
          timedItems={timedActive}
          busy={busy}
          onClose={() => setRenewOpen(false)}
          onSave={async (itemIds, days) => {
            await run(() => rpc('renew_service', { p_case: c.id, p_items: itemIds, p_days: days }), 'Services renewed');
            setRenewOpen(false);
          }}
        />
      )}
      {items.loading ? <div className="panel-body"><TableSkeleton rows={3} cols={4} /></div> : (
        <div className="table-wrap">
          <table className="t compact">
            <thead><tr><th>Service</th><th className="cd-hide-sm">Category</th><th className="cd-hide-sm">Shift</th><th className="num">Rate</th><th className="c">Qty / Nurses & Days</th><th className="num">Line total</th>{editable && <th />}</tr></thead>
            <tbody>
              {rows.map((r, i) => {
                const endsIn = daysToServiceEnd(r, c.stage);
                return (
                <Fragment key={r.id}>
                {(i === 0 || isProduct(r) !== isProduct(rows[i - 1])) && <tr><td colSpan={editable ? 7 : 6} className="tiny muted"><strong>{isProduct(r) ? 'EQUIPMENT' : 'SERVICES'}</strong></td></tr>}
                <tr className={r.excluded ? 'muted' : ''}>
                  <td><div style={r.excluded ? { textDecoration: 'line-through' } : null}>{r.service_name}{r.recommended && <> <Badge kind="outline">Recommended</Badge></>}{endsIn != null && endsIn <= 3 && <> <Badge kind={endsIn === 0 ? 'danger' : 'warn'}>{endsInLabel(endsIn)}</Badge></>}</div>
                    <div className="tiny muted mono">{r.service_code}<span className="cd-show-sm"> · {CAT_LABEL[r.category] || r.category}</span>{r.shift ? <span className="cd-show-sm"> · {r.shift === 'day' ? 'Day Shift' : r.shift === 'night' ? 'Night Shift' : r.shift}</span> : null}{r.period_days ? <span className="cd-show-sm"> · {r.period_days} days{r.service_start_on && r.service_end_on ? ` (${dayLong(r.service_start_on)} to ${dayLong(r.service_end_on)})` : ''}{r.cover_per_day === 2 ? ' · 24-hour cover' : ''}</span> : null}</div>
                    {r.duty_location === 'hospital' && !r.excluded && <div className="tiny mt-4"><Badge kind="info" size="xs">Hospital duty</Badge> {pickupSummary(r, locById).replace(/^Hospital pickup:? ?/, '') || 'Pickup details not given'}</div>}
                    {['doctor_visit', 'diagnostics'].includes(serviceGroup(r)) && !r.excluded && (editable ? (
                      <div className="row gap-4 items-center mt-4">
                        <span className="tiny muted">{serviceGroup(r) === 'doctor_visit' ? 'Visit' : 'Sample / test'}</span>
                        <Input className="sm" type="datetime-local" value={toLocalInput(r.scheduled_at)} onChange={(e) => run(() => rpc('set_item_schedule', { p_item: r.id, p_at: fromLocalInput(e.target.value) }), 'Visit / sample date & time saved')} />
                      </div>
                    ) : r.scheduled_at ? (
                      <div className="tiny">{serviceGroup(r) === 'doctor_visit' ? 'Visit' : 'Sample / test'} {dateTime(r.scheduled_at)}</div>
                    ) : null)}
                    {r.excluded && <div className="tiny">Dropped{r.exclude_category ? ` (${(DROP_CATS.find((x) => x[0] === r.exclude_category) || [])[1] || r.exclude_category})` : ''}: {r.exclude_reason}</div>}</td>
                  <td className="small cd-hide-sm">{CAT_LABEL[r.category] || r.category}</td>
                  <td className="small cd-hide-sm">
                    {r.shift ? <Badge kind="outline">{r.shift === 'day' ? 'Day Shift (12h)' : r.shift === 'night' ? 'Night Shift (12h)' : r.shift}</Badge> : <span className="muted">–</span>}
                  </td>
                  <td className="num">{Number(r.unit_price) > 0 ? inr(r.unit_price) : <span className="warn-text tiny">Not priced</span>}{r.unit && <div className="tiny muted nowrap">per {r.unit}{r.price_version ? ` · v${r.price_version}` : ''}</div>}</td>
                  <td className="c">
                    {editable && !r.excluded ? (
                      isTimed(r) ? (
                        <div className="col gap-2 items-center" style={{ alignItems: 'center' }}>
                          <div className="row gap-8 items-center" style={{ justifyContent: 'center' }}>
                            <div className="row gap-2 items-center" title="Number of nurses / staff">
                              <Button size="xs" kind="ghost" disabled={busy || (r.staff_count || 1) <= 1} onClick={() => updateCount(r, (r.staff_count || 1) - 1)} aria-label="Decrease nurses">−</Button>
                              <span className="mono small font-bold" style={{ minWidth: 20, textAlign: 'center' }}>{r.staff_count || 1}N</span>
                              <Button size="xs" kind="ghost" disabled={busy} onClick={() => updateCount(r, (r.staff_count || 1) + 1)} aria-label="Increase nurses">+</Button>
                            </div>
                            <div className="row gap-2 items-center" title="Service days">
                              <Button size="xs" kind="ghost" disabled={busy || (r.period_days || 1) <= 1} onClick={() => updateDays(r, (r.period_days || 1) - 1)} aria-label="Decrease days">−</Button>
                              <span className="mono small font-bold" style={{ minWidth: 28, textAlign: 'center' }}>{r.period_days || 1}d</span>
                              <Button size="xs" kind="ghost" disabled={busy || (r.period_days || 1) >= 365} onClick={() => updateDays(r, (r.period_days || 1) + 1)} aria-label="Increase days">+</Button>
                            </div>
                          </div>
                          <div className="tiny muted">{r.qty} {r.unit || 'shifts'} total{r.service_start_on && r.service_end_on ? ` · ${dayLong(r.service_start_on)} to ${dayLong(r.service_end_on)}` : ''}</div>
                        </div>
                      ) : (
                        <div className="row gap-2 items-center" style={{ justifyContent: 'center' }}>
                          <Button size="xs" kind="ghost" disabled={busy || (r.qty || 1) <= 1} onClick={() => updateCount(r, (r.qty || 1) - 1)} aria-label="Decrease quantity">−</Button>
                          <span className="mono small font-bold" style={{ minWidth: 24, textAlign: 'center' }}>{r.qty || 1}</span>
                          <Button size="xs" kind="ghost" disabled={busy} onClick={() => updateCount(r, (r.qty || 1) + 1)} aria-label="Increase quantity">+</Button>
                        </div>
                      )
                    ) : (
                      <div>
                        <span className="mono font-bold">{r.qty}</span> {r.unit || ''}
                        {r.staff_count > 1 ? <div className="tiny muted">{r.staff_count} staff · {r.period_days} days</div> : r.period_days ? <div className="tiny muted">{r.period_days} days</div> : null}
                      </div>
                    )}
                  </td>
                  <td className="num">{r.excluded ? <span className="tiny">dropped</span> : inr(r.line_total)}{!r.excluded && Number(r.surcharge) > 0 && <div className="tiny muted nowrap">incl. {inr(r.surcharge)} (+15%, under 30 days)</div>}</td>
                  {editable && <td className="right nowrap"><div className="row gap-4" style={{ justifyContent: 'flex-end', display: 'inline-flex', alignItems: 'center' }}>
                    {isTimed(r) && !r.excluded && (
                      <Button size="xs" kind="ghost" disabled={busy} onClick={() => setEditPeriod(r)}>Period</Button>
                    )}
                    {r.recommended
                      ? (r.excluded
                        ? <Button size="xs" kind="ghost" disabled={busy} onClick={() => run(() => rpc('set_item_scope', { p_item: r.id, p_included: true, p_reason: null, p_qty: null }), 'Item added back')}>Keep</Button>
                        : <Button size="xs" kind="ghost" disabled={busy} onClick={() => setDrop(r)}>Drop</Button>)
                      : <Button size="xs" kind="ghost" icon="x" aria-label={`Remove ${r.service_name}`} disabled={busy} onClick={() => run(() => q(db.from('case_items').delete().eq('id', r.id)), 'Service removed')} />}
                  </div></td>}
                </tr>
                </Fragment>
                );
              })}
              {!rows.length && <tr><td colSpan={editable ? 7 : 6}><div className="small muted" style={{ padding: '10px 0' }}>{c.services_requested ? <>Requested: <strong>{c.services_requested}</strong>. Add the matching rate-card services.</> : 'No services added yet.'}</div></td></tr>}
            </tbody>
            <tfoot className="cd-totals">
              {hasSvc && <tr><td colSpan={4}>Service subtotal</td><td className="cd-hide-sm" /><td className="num">{inr(split.svc)}</td>{editable && <td />}</tr>}
              {hasEqp && <tr><td colSpan={4}>Equipment subtotal</td><td className="cd-hide-sm" /><td className="num">{inr(split.eqp)}</td>{editable && <td />}</tr>}
              {hasEqp && <tr><td colSpan={4}>Equipment cost below 30 days (15%)</td><td className="cd-hide-sm" /><td className="num">{inr(split.extra)}</td>{editable && <td />}</tr>}
              {!hasSvc && !hasEqp && <tr><td colSpan={4}>Subtotal</td><td className="cd-hide-sm" /><td className="num">{inr(c.subtotal)}</td>{editable && <td />}</tr>}
              <tr><td colSpan={4}>Discount {Number(c.discount_pct) > 0 ? <span className="mono">{Number(c.discount_pct)}%</span> : null}</td><td className="cd-hide-sm" /><td className="num">{Number(c.discount_amount) > 0 ? `− ${inr(c.discount_amount)}` : inr(0)}</td>{editable && <td />}</tr>
              {Number(c.tax_amount) > 0 && <tr><td colSpan={4}>GST (18%)</td><td className="cd-hide-sm" /><td className="num">{inr(c.tax_amount)}</td>{editable && <td />}</tr>}
              <tr className="grand"><td colSpan={4}>Total payable</td><td className="cd-hide-sm" /><td className="num">{inr(c.total)}</td>{editable && <td />}</tr>
            </tfoot>
          </table>
        </div>
      )}

      <div className="panel-body col gap-12">
        {editable && (
          <div className="col gap-6">
            <div className="cd-add" style={{ flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
              <ServiceSelect services={avail} value={pick} onChange={(e) => {
                const sid = e.target.value;
                setPick(sid);
                const s = avail.find((x) => x.id === sid);
                if (isTimed(s)) {
                  setPeriodChoice(String(defaultPeriod));
                  setCustomDays(String(defaultPeriod));
                  setStartDate(defaultStart);
                  setCoverPerDay(1);
                  setAddStaffCount(1);
                  setAddShift('day');
                }
              }} placeholder="Add a service from the rate card" aria-label="Rate card service"
                labelFor={(s) => `${s.name} · ${Number(s.price) > 0 ? inr(s.price) : 'not priced'}${s.unit && s.unit !== 'unit' ? ` per ${s.unit}` : ''} · ${CAT_LABEL[s.category] || s.category}`} />

              {(() => {
                const s = avail.find((x) => x.id === pick);
                if (!s) return null;
                const isShiftSvc = s.category === 'nursing' || unitKey(s.unit) === 'shift' || ['12 hours', '24 hours'].includes(unitKey(s.unit));
                return (
                  <>
                    {isShiftSvc && (
                      <Select value={addShift} onChange={(e) => setAddShift(e.target.value)} aria-label="Shift"
                        options={[['day', 'Day Shift (12h)'], ['night', 'Night Shift (12h)'], ['24h', '24-hour Full Day']]} />
                    )}
                    {isShiftSvc && (
                      <div className="row gap-4 items-center" title="Nurses count">
                        <span className="tiny muted">Nurses:</span>
                        <Button size="xs" kind="ghost" disabled={addStaffCount <= 1} onClick={() => setAddStaffCount(Math.max(1, addStaffCount - 1))}>−</Button>
                        <span className="mono small font-bold">{addStaffCount}</span>
                        <Button size="xs" kind="ghost" onClick={() => setAddStaffCount(addStaffCount + 1)}>+</Button>
                      </div>
                    )}
                    {isTimed(s) ? (
                      <>
                        <Select value={periodChoice} onChange={(e) => { setPeriodChoice(e.target.value); if (e.target.value !== 'custom') setCustomDays(e.target.value); }} aria-label="Service period"
                          options={[['7', '7 days'], ['15', '15 days'], ['30', '30 days'], ['custom', 'Custom']]} />
                        <div className="row gap-4 items-center" title="Days">
                          <span className="tiny muted">Days:</span>
                          <Button size="xs" kind="ghost" disabled={Number(customDays) <= 1} onClick={() => { setPeriodChoice('custom'); setCustomDays(String(Math.max(1, Number(customDays) - 1))); }}>−</Button>
                          <span className="mono small font-bold">{customDays}d</span>
                          <Button size="xs" kind="ghost" disabled={Number(customDays) >= 365} onClick={() => { setPeriodChoice('custom'); setCustomDays(String(Math.min(365, Number(customDays) + 1))); }}>+</Button>
                          {isShiftSvc && addStaffCount >= 2 && addShift !== '24h' && (
                            <Button size="sm" kind="outline" icon="split" disabled={busy} onClick={addSplitDayNight} title="Create one Day shift and one Night shift entry">
                              Split Day / Night
                            </Button>
                          )}
                        </div>
                        <div className="col gap-4">
                          <span className="tiny muted">Service start date</span>
                          <Input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} aria-label="Start date" placeholder="Start date" />
                        </div>
                        {unitKey(s.unit) === 'shift' && (
                          <Select value={coverPerDay} onChange={(e) => setCoverPerDay(Number(e.target.value))} options={[[1, '12-hour (1 shift a day)'], [2, '24-hour (2 shifts a day)']]} aria-label="Cover" />
                        )}
                      </>
                    ) : (
                      <div className="row gap-4 items-center" title="Quantity">
                        <span className="tiny muted">Qty:</span>
                        <Input type="number" min="1" style={{ width: 80 }} value={qty} onChange={(e) => setQty(e.target.value)} aria-label="Quantity" />
                      </div>
                    )}
                  </>
                );
              })()}
              <Button icon="plus" disabled={!pick || busy} onClick={add}>Add service</Button>
            </div>
            {(() => {
              const s = avail.find((x) => x.id === pick);
              const days = periodChoice === 'custom' ? Number(customDays) : Number(periodChoice);
              if (isTimed(s) && unitKey(s?.unit) === 'month' && days > 0) {
                return <div className="tiny muted">Billed per month: {Math.ceil(days / 30)} month(s)</div>;
              }
              return null;
            })()}
          </div>
        )}

        {canRefresh && (
          <div className="cd-banner warn"><Icon name="alert" size={14} />
            <div className="grow small">The rate card changed after {behind.length === 1 ? 'one line was' : `${behind.length} lines were`} priced. This draft keeps its prices until you refresh it.</div>
            <Button size="sm" disabled={busy} onClick={() => setRefresh(true)}>Refresh prices</Button>
          </div>
        )}
        {refresh && (
          <Confirm title="Refresh prices from the rate card?" confirmLabel="Refresh" busy={busy} onClose={() => setRefresh(false)}
            onConfirm={() => run(async () => { const r = await rpc('refresh_case_prices', { p_case: c.id }); setRefresh(false); return r; }, 'Prices refreshed from the current rate card')}>
            <div className="small">Every line takes today's approved selling price (and the chosen provider's buying rate). The total may change; the change is written on the timeline.</div>
          </Confirm>
        )}
        {drop && (
          <DropItem item={drop} signedOff={!!c.signoff_at} busy={busy} onClose={() => setDrop(null)}
            onDrop={async (category, reason) => { await run(() => rpc('set_item_scope', { p_item: drop.id, p_included: false, p_reason: reason, p_qty: null, p_category: category }), 'Item dropped from the plan'); setDrop(null); }} />
        )}
        {editPeriod && (
          <ItemPeriodModal
            item={editPeriod}
            caseRecord={c}
            busy={busy}
            onClose={() => setEditPeriod(null)}
            onSave={async (p_days, p_start, p_cover, p_shift, p_staff_count, p_visit_time) => {
              const r = await run(() => rpc('set_item_period', { p_item: editPeriod.id, p_days, p_start, p_cover, p_shift, p_staff_count, p_visit_time }), 'Service period updated');
              if (r !== undefined) setEditPeriod(null);
            }}
          />
        )}
        {editable && (
          <div className="cd-discount">
            <Field label="Discount %" hint={band != null ? `band ${Number(band)}%` : null}>
              <Input type="number" min="0" max="100" step="0.5" placeholder="0" value={pct} onChange={(e) => setPct(e.target.value)} />
            </Field>
            <Field label="Reason" className="grow">
              <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Senior citizen, repeat patient, corporate tie-up" />
            </Field>
            <Button disabled={busy || pct === '' || pctNum === Number(c.discount_pct) && !reason} onClick={() => run(async () => {
              const r = await rpc('set_discount', { p_case: c.id, p_pct: pctNum, p_reason: reason.trim() || null });
              setReason('');
              if (r?.status === 'pending_approval') toast(`Discount above the ${Number(band)}% band: quote blocked until the Hinduja approver decides`, 'error');
              return r;
            }, overBand ? null : 'Discount applied')}>Apply</Button>
          </div>
        )}
        {editable && overBand && <div className="tiny warn-text">Above the approved band. Applying sends it to the Hinduja approver and blocks the quote.</div>}

        {c.quote_status === 'pending_approval' && (
          <div className="cd-banner warn"><Icon name="stamp" size={14} />
            <div className="grow">
              <strong>Waiting for Hinduja approver</strong>
              {lastDisc && <div className="small">{lastDisc.title} · requested by {lastDisc.requested_by_name || DASH} {agoC(lastDisc.requested_at, Date.now())}{parseJson(lastDisc.payload)?.reason ? ` · "${parseJson(lastDisc.payload).reason}"` : ''}</div>}
              <div className="tiny">The quote cannot be sent until the discount is approved or reduced to the band.</div>
            </div>
          </div>
        )}
        {c.quote_status === 'rejected' && (
          <div className="cd-banner danger"><Icon name="x" size={14} />
            <div className="grow">
              <strong>Discount rejected</strong>
              {lastDisc && <div className="small">{lastDisc.decided_by_name || 'Hinduja approver'} {lastDisc.decided_at ? `· ${dateTime(lastDisc.decided_at)}` : ''}{lastDisc.decision_note ? ` · "${lastDisc.decision_note}"` : ''}</div>}
              <div className="tiny">Set the discount within the band to unblock the quote.</div>
            </div>
          </div>
        )}
        {lastDisc && lastDisc.status === 'approved' && c.quote_status !== 'pending_approval' && (
          <div className="small muted row gap-4"><Icon name="stamp" size={13} />{lastDisc.title} approved by {lastDisc.decided_by_name || 'Hinduja approver'} · {dateTime(lastDisc.decided_at)}</div>
        )}

        {/* Multi-partner selection component */}
        {activeItems.length > 0 && (
          <PartnerSelection c={c} items={rows} canAct={canAct && can('dispatcher', 'supervisor')} canAsk={canAct && !can('dispatcher')} onReload={items.reload} />
        )}

        {canAct && c.stage === 'enquiry' && (
          <div className="row between wrap gap-8 items-center">
            <div className="tiny muted">
              Advance the case to Pricing to send the quote via template.
              {!allPartnersChosen && <span className="warn-text"> The Dispatcher allocates a partner for every service before the quote.</span>}
            </div>
            <div className="row gap-8">
              <Button size="sm" kind="outline" icon="share" disabled={busy || !allPartnersChosen} onClick={handleShareQuote}>Share quotation</Button>
              <Button size="sm" kind="outline" icon="print" disabled={busy || !allPartnersChosen} onClick={handleDownloadPdf}>Download Quotation PDF</Button>
            </div>
          </div>
        )}
        {askEmail && (
          <div className="cd-banner warn"><Icon name="mail" size={14} />
            <div className="grow col gap-8">
              <div><strong>Coordinator review is complete: ask the customer for their e-mail address</strong>
                <div className="tiny">The quotation and the Terms & Conditions go by e-mail, with an Accept button. If the customer has no e-mail, the quote and the acceptance link go on WhatsApp.</div></div>
              <div className="row gap-8 wrap items-center">
                <Input type="email" value={emailDraft} onChange={(e) => setEmailDraft(e.target.value)} placeholder="customer@example.com" aria-label="Customer e-mail" style={{ maxWidth: 280 }} />
                <Button size="sm" kind="primary" icon="check" disabled={busy || !emailDraft.trim()} onClick={saveEmail}>Save e-mail</Button>
              </div>
            </div>
          </div>
        )}
        {showQuote && (
          <div className="cd-quote">
            <div className="row between wrap gap-8">
              <span className="upper">Send quote and terms</span>
              <Select className="sm" style={{ width: 'auto' }} value={tid} onChange={(e) => setTplId(e.target.value)} aria-label="Quote template"
                options={quoteTpls.map((t) => [t.id, `${t.code} · ${t.title} · ${CHANNEL_LABEL[t.kind]}`])} />
            </div>
            <div className="cd-preview">{preview.loading ? <Skeleton lines={4} /> : preview.error ? <span className="danger-text small">{preview.error}</span> : preview.data || <span className="faint">Choose a template</span>}</div>
            <div className="row between wrap gap-8 items-center">
              <span className="tiny muted">
                {c.quote_sent_at ? `Last sent ${dateTime(c.quote_sent_at)}` : 'Approved template only. Delivery is logged on the timeline.'}
                {activeTerms ? ` · ${tplKind === 'email' ? 'Quotation PDF + ' : ''}${activeTerms.title} v${activeTerms.version}${tplKind === 'email' ? ' attached' : ' link'}, acceptance link valid 24 hours` : ''}
              </span>
              <div className="row gap-8 items-center">
                {termsQ.data && !activeTerms && <span className="tiny warn-text">No Terms uploaded: ask the admin (Settings)</span>}
                {tplKind === 'email' && patientQ.data && !hasEmail && <span className="tiny warn-text">Add customer e-mail or choose WhatsApp</span>}
                {!c.pincode && <span className="tiny warn-text">Add pincode first</span>}
                {!allPartnersChosen && <span className="tiny warn-text">Pick a partner for {unselectedPartners.length} service(s)</span>}
                <Button size="sm" kind="ghost" icon="share" disabled={busy || !allPartnersChosen} onClick={handleShareQuote}>Share quotation</Button>
                <Button size="sm" kind="ghost" icon="print" disabled={busy || !allPartnersChosen} onClick={handleDownloadPdf}>Download Quotation PDF</Button>
                <Button kind="primary" icon={tplKind === 'email' ? 'mail' : 'chat'} disabled={busy || !tid || !['approved', 'sent'].includes(c.quote_status) || Number(c.subtotal) <= 0 || !allPartnersChosen || !c.pincode || !activeTerms || (tplKind === 'email' && !hasEmail)} onClick={send}>{c.quote_status === 'sent' ? 'Resend quote and terms' : 'Send quote and terms'}</Button>
              </div>
            </div>
          </div>
        )}
        {!showQuote && c.quote_sent_at && <div className="small muted">Quote sent {dateTime(c.quote_sent_at)}</div>}

        {c.stage === 'pricing' && (
          <div className="cd-quote">
            <div className="row between wrap gap-8 items-center">
              <div className="row gap-8 items-center wrap">
                <span className="upper">Customer response</span>
                {c.quote_response === 'accepted' && <Badge kind="ok">Accepted · {dateTime(c.quote_response_at)}</Badge>}
                {c.quote_response === 'declined' && (
                  <Badge kind="warn">
                    Declined ({DECLINE_REASONS.find(([k]) => k === c.quote_decline_reason)?.[1] || c.quote_decline_reason || 'Other'}) · Attempt {c.persuade_count || 1}
                  </Badge>
                )}
                {!c.quote_response && <Badge kind="">Awaiting customer Yes / No</Badge>}
                {lastAcc && <QuoteLinkBadge a={lastAcc} />}
              </div>
              {canRecordResp && c.quote_response !== 'accepted' && (
                <div className="row gap-8 items-center">
                  {!c.pincode && <span className="tiny warn-text">Add pincode first</span>}
                  {!allPartnersChosen && <span className="tiny warn-text">Pick a partner for {unselectedPartners.length} service(s)</span>}
                  <Button size="sm" kind="primary" icon="check" disabled={busy || !['approved', 'sent'].includes(c.quote_status) || Number(c.total) <= 0 || !allPartnersChosen || !c.pincode}
                    onClick={() => run(() => rpc('record_quote_response', { p_case: c.id, p_response: 'accepted', p_reason: null, p_note: null }), 'Customer accepted quotation · moved to Booking')}>
                    Yes, accepted
                  </Button>
                  <Button size="sm" kind="danger" icon="x" disabled={busy}
                    onClick={() => setDeclineOpen((v) => !v)}>
                    No, declined
                  </Button>
                </div>
              )}
            </div>
            {lastAcc?.needs_review && (
              <div className="cd-banner warn mt-8"><Icon name="alert" size={14} />
                <div className="grow small">
                  <strong>Customer {lastAcc.status === 'accepted' ? 'accepted' : 'rejected'} online{lastAcc.accepted_by_name ? ` (${lastAcc.accepted_by_name}, ${lastAcc.accepted_relationship})` : ''}, but it was not applied</strong>
                  <div className="tiny">{lastAcc.review_reason}. Check the quote with the customer and record the answer here, or resend the quote and terms.</div>
                </div>
              </div>
            )}
            {lastAcc && lastAcc.status === 'pending' && ['failed', 'unknown', 'skipped'].includes(lastAcc.delivery_status) && (
              <div className="tiny danger-text mt-8">The quote and terms were not delivered ({lastAcc.delivery_error || lastAcc.delivery_status}). Fix it and resend.</div>
            )}
            {declineOpen && canRecordResp && (
              <div className="col gap-8 mt-8 pt-8" style={{ borderTop: '1px solid var(--line-2)' }}>
                <div className="row wrap gap-8 items-end">
                  <Field label="Reason" className="grow">
                    <Select value={declineReason} onChange={(e) => setDeclineReason(e.target.value)} options={DECLINE_REASONS} />
                  </Field>
                  <Field label="Note" hint="optional" className="grow">
                    <Input value={declineNote} onChange={(e) => setDeclineNote(e.target.value)} placeholder="What the customer said" />
                  </Field>
                  <Button size="sm" kind="danger" disabled={busy || !declineReason}
                    onClick={() => run(async () => {
                      const r = await rpc('record_quote_response', { p_case: c.id, p_response: 'declined', p_reason: declineReason, p_note: declineNote.trim() || null });
                      setDeclineOpen(false);
                      setDeclineNote('');
                      return r;
                    }, 'Decline recorded · persuade callback scheduled')}>
                    Record decline
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {shareQuotation && (
          <Modal title="Share quotation PDF" onClose={() => setShareQuotation(null)} footer={<Button onClick={() => setShareQuotation(null)}>Close</Button>}>
            <p>Quotation for Case {shareQuotation.k.case_no} is ready. Choose a recipient to share the PDF, or download it to your device.</p>
            <div className="row wrap gap-8 mt-12">
              <Button icon="print" onClick={() => downloadQuotationPdf(shareQuotation)}>Download PDF</Button>
              <Button kind="primary" onClick={async () => {
                try {
                  const file = new File([generateQuotationPdfBytes(shareQuotation)], `Quotation-${shareQuotation.k.case_no}.pdf`, { type: 'application/pdf' });
                  if (!navigator.canShare?.({ files: [file] })) {
                    toast.error('File sharing is unavailable in this browser. Download the PDF and attach it to your message.');
                    return;
                  }
                  await navigator.share({ files: [file], title: `Quotation ${shareQuotation.k.case_no}` });
                } catch (err) {
                  if (err.name !== 'AbortError') toast.error('Could not open sharing. Download the PDF and attach it to your message.');
                }
              }}>Choose recipient and share</Button>
            </div>
          </Modal>
        )}
      </div>
    </Panel>
  );
}

const DROP_CATS = [['cost', 'Cost'], ['space', 'Space at home'], ['unwilling', 'Family not willing'], ['clinical', 'Not clinically needed'],
  ['arranged_elsewhere', 'Arranged elsewhere'], ['other', 'Other']];

const LINK_REASON = { price: 'price', timing: 'timing', chose_other_provider: 'chose another provider', not_needed: 'not needed', other: 'other' };
/** The customer's online answer to the quote and terms (single-use link, 24 hours). */
function QuoteLinkBadge({ a }) {
  const via = a.channel === 'email' ? 'e-mail' : 'WhatsApp';
  if (a.status === 'accepted') return <Badge kind={a.needs_review ? 'warn' : 'ok'}>Accepted online by {a.accepted_by_name} ({a.accepted_relationship}) · Terms v{a.terms_version} · {dateTime(a.responded_at)}</Badge>;
  if (a.status === 'rejected') return <Badge kind="warn">Rejected online ({LINK_REASON[a.reject_reason] || a.reject_reason}){a.reject_note ? ` · "${a.reject_note}"` : ''} · {dateTime(a.responded_at)}</Badge>;
  if (a.status === 'superseded') return null;
  if (a.expired) return <Badge kind="">Link on {via} expired {dateTime(a.expires_at)}: resend</Badge>;
  return <Badge kind="">Link sent on {via} · waiting · until {dateTime(a.expires_at)}</Badge>;
}

function DropItem({ item, signedOff, busy, onClose, onDrop }) {
  const [cat, setCat] = useState('');
  const [reason, setReason] = useState('');
  return (
    <Modal title={`Drop ${item.service_name}`} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="danger" disabled={busy || !cat || !reason.trim()} onClick={() => onDrop(cat, reason.trim())}>Drop item</Button></>}>
      <div className="small muted mb-8">Recommended at the hospital validation. The reason goes on the timeline and into the MIS.{signedOff ? ' The family has signed off: changing the total needs a new sign-off.' : ''}</div>
      <Field label="Reason"><Select value={cat} onChange={(e) => setCat(e.target.value)} placeholder="Choose" options={DROP_CATS} /></Field>
      <Field label="Details" className="mt-12"><Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="What the family said" /></Field>
    </Modal>
  );
}

function AssignedPersonPanel({ c, deps, profile, onDone }) {
  const toast = useToast();
  const [run, busy] = useAction();
  const [edit, setEdit] = useState(null);
  const rows = (deps.data || []).filter((d) => d.status !== 'cancelled');
  const canConfirm = (profile?.role === 'coordinator' && (c.coordinator_id === profile?.id || c.owner_id === profile?.id))
    || (profile?.role === 'agent' && c.owner_id === profile?.id)
    || profile?.role === 'supervisor'
    || profile?.role === 'dispatcher';

  if (!rows.length && !deps.loading) {
    if (c.stage !== 'booking') return null;
    return (
      <Panel title="Assigned person & arrival" sub="Provider-assigned caregivers and delivery personnel; confirm assignment and family arrival">
        <div className="small muted">No person recorded yet. In Providers, open <strong>Track fulfilment</strong> on each partner and add the person the partner is sending (name and phone). Then confirm the person here to clear the Booking gate.</div>
      </Panel>
    );
  }

  return (
    <Panel title="Assigned person & arrival" sub="Provider-assigned caregivers and delivery personnel; confirm assignment and family arrival"
      actions={rows.some((d) => d.assigned_confirmed_at) ? <Badge kind="ok">{rows.filter((d) => d.assigned_confirmed_at).length}/{rows.length} confirmed</Badge> : null}>
      {deps.loading ? <Skeleton lines={2} /> : (
        <div className="col gap-8">
          {rows.map((d) => {
            const name = d.assigned_person_name || d.staff_name || 'Pending assignment';
            const hasName = Boolean(d.assigned_person_name || d.staff_name);
            const isHospitalDuty = d.duty_location === 'hospital';
            // every partner staff job with a named person gets a security clearance mail (migration field_staff_security_mail)
            const needsSecurity = (d.resource_type || 'staff') === 'staff' && hasName;
            const securityOpen = needsSecurity && ['scheduled', 'dispatched'].includes(d.status);
            return (
              <div key={d.id} className="panel" style={{ padding: 10 }}>
                <div className="row between wrap gap-8 items-center">
                  <div>
                    <strong className="small">{name}</strong>
                    {d.assigned_person_role && <span className="small muted"> · {d.assigned_person_role}</span>}
                    {d.service_name && <span className="tiny muted"> · {d.service_name}</span>}
                    {isHospitalDuty && <Badge kind="info" size="xs">Hospital duty</Badge>}
                  </div>
                  <div className="row gap-6 wrap">
                    {d.assigned_confirmed_at ? <Badge kind="ok">Person confirmed</Badge> : <Badge kind="warn">Awaiting confirmation</Badge>}
                    {d.reached_patient_at && (d.reached_confirmed_at ? <Badge kind="ok">Arrival confirmed</Badge> : <Badge kind="info">Reached patient</Badge>)}
                    {needsSecurity && d.security_mail_sent_at && (
                      <Badge kind="ok" title={d.security_mail_to ? `Sent to ${d.security_mail_to}` : 'Sent'}>Security mail sent</Badge>
                    )}
                    {securityOpen && !d.security_mail_sent_at && <Badge kind="warn">Security mail pending</Badge>}
                  </div>
                </div>
                <div className="tiny muted mt-4">
                  {[
                    d.provider_name && `Provider: ${d.provider_name}`,
                    d.assigned_person_phone && `Phone: ${d.assigned_person_phone}`,
                    d.assigned_person_start && `Start: ${dayLong(d.assigned_person_start)}`,
                    d.reached_patient_at && `Reached: ${dateTime(d.reached_patient_at)}`,
                    needsSecurity && d.security_mail_sent_at && `Security mail: ${dateTime(d.security_mail_sent_at)}`,
                    needsSecurity && d.security_mail_to && `To: ${d.security_mail_to}`,
                  ].filter(Boolean).join(' · ') || 'Waiting for provider details'}
                </div>
                {canConfirm && (
                  <div className="row gap-8 mt-8 wrap">
                    {!d.assigned_confirmed_at && hasName && (
                      <Button size="xs" kind="primary" icon="check" disabled={busy}
                        onClick={() => run(async () => {
                          const r = await confirmAssignedPerson(d.id);
                          onDone?.();
                          if (r?.whatsapp?.sent) toast.ok('Assigned person confirmed · WhatsApp sent');
                          else toast.ok('Assigned person confirmed');
                        })}>
                        Confirm assigned person
                      </Button>
                    )}
                    {!['returned', 'cancelled'].includes(d.status) && (
                      <Button size="xs" kind="outline" icon="edit" disabled={busy} onClick={() => setEdit(d)}>
                        Edit person
                      </Button>
                    )}
                    {d.reached_patient_at && !d.reached_confirmed_at && (
                      <Button size="xs" kind="outline" icon="check" disabled={busy}
                        onClick={() => run(async () => {
                          await rpc('confirm_reached_patient', { p_deployment: d.id, p_note: null });
                          onDone?.();
                          toast.ok('Confirmed arrival with family');
                        })}>
                        Confirm reached with family
                      </Button>
                    )}
                    {securityOpen && (
                      <Button size="xs" kind="ghost" icon="mail" disabled={busy}
                        onClick={() => run(async () => {
                          await rpc('resend_security_mail', { p_deployment: d.id });
                          onDone?.();
                          toast.ok('Security mail is being sent again');
                        })}>
                        {d.security_mail_sent_at ? 'Resend security mail' : 'Send security mail'}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {edit && (
        <EditAssignedPersonModal
          d={edit}
          busy={busy}
          onClose={() => setEdit(null)}
          onSave={async (p) => {
            await setAssignedPerson(edit.id, p);
            onDone?.();
            setEdit(null);
            toast.ok('Assigned person updated');
          }}
        />
      )}
    </Panel>
  );
}

function EditAssignedPersonModal({ d, busy, onClose, onSave }) {
  const [f, setF] = useState({
    assigned_person_name: d.assigned_person_name || d.staff_name || '',
    assigned_person_phone: d.assigned_person_phone || '',
    assigned_person_role: d.assigned_person_role || '',
    assigned_person_start: d.assigned_person_start || '',
  });
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const ok = f.assigned_person_name.trim();
  return (
    <Modal title="Edit assigned person" onClose={onClose}
      footer={<>
        <Button kind="ghost" onClick={onClose}>Cancel</Button>
        <Button kind="primary" icon="check" disabled={busy || !ok} onClick={() => onSave({
          assigned_person_name: f.assigned_person_name.trim(),
          assigned_person_phone: f.assigned_person_phone.trim() || null,
          assigned_person_role: f.assigned_person_role.trim() || null,
          assigned_person_start: f.assigned_person_start || null,
        })}>Save</Button>
      </>}>
      <div className="form-grid">
        <Field label="Assigned person name" required><Input value={f.assigned_person_name} onChange={set('assigned_person_name')} placeholder="Full name" /></Field>
        <Field label="Phone number"><PhoneInput value={f.assigned_person_phone} onChange={set('assigned_person_phone')} placeholder="Mobile number" /></Field>
        <Field label="Role / qualification"><Input value={f.assigned_person_role} onChange={set('assigned_person_role')} placeholder="e.g. GNM Nurse" /></Field>
        <Field label="Start date"><Input type="date" value={f.assigned_person_start} onChange={set('assigned_person_start')} /></Field>
      </div>
    </Modal>
  );
}

/* =========================================================== field */

function findStaffClash(staffId, targetEtaIso, activeBookings, currentCaseId) {
  if (!staffId || !targetEtaIso) return null;
  const targetTime = new Date(targetEtaIso).getTime();
  if (Number.isNaN(targetTime)) return null;
  const bufferMs = 45 * 60 * 1000;
  return activeBookings.find((b) => {
    if (b.staff_id !== staffId || b.case_id === currentCaseId) return false;
    const bTime = new Date(b.eta || b.booked_slot).getTime();
    if (Number.isNaN(bTime)) return false;
    return Math.abs(bTime - targetTime) <= bufferMs;
  });
}

function FieldPanel({ c, items, asg, staff, teamStaffIds = new Set(), activeBookings = [], canDispatch, isSupervisor }) {
  const [modal, setModal] = useState(null);
  const locs = useLoad(() => q(db.from('v_staff_locations').select('*').eq('case_id', c.id)), [c.id], ['staff_locations']);
  const locByStaff = Object.fromEntries((locs.data || []).map((l) => [l.staff_id, l]));
  // security clearance mail per assignment: the latest log row (migration field_staff_security_mail)
  const secLog = useLoad(() => q(db.from('security_mail_log').select('assignment_id,to_address,status,error,created_at').eq('case_id', c.id).not('assignment_id', 'is', null).order('created_at', { ascending: false })), [c.id], ['security_mail_log']);
  const secByAsg = {};
  for (const l of secLog.data || []) if (!secByAsg[l.assignment_id]) secByAsg[l.assignment_id] = l;
  const [runSec, secBusy] = useAction();
  const resendSecurity = (a) => runSec(async () => {
    await rpc('resend_field_staff_security_mail', { p_assignment: a.id });
    secLog.reload?.();
  }, 'Security mail is being sent');
  const rows = asg.data || [];
  const cats = [...new Set(items.map((i) => i.category))];
  const needed = [...new Set(cats.map((k) => CAT_TASK[k]).filter(Boolean))];
  if (!needed.length) needed.push('visit');

  const activeRows = rows.filter((a) => !['cancelled', 'reassigned', 'completed'].includes(a.status));
  const activePrimaryByTask = Object.fromEntries(
    activeRows.filter((a) => (a.role || 'primary') === 'primary').map((a) => [a.task, a])
  );
  const activeBackupByTask = Object.fromEntries(
    activeRows.filter((a) => a.role === 'backup' || !!a.backup_for).map((a) => [a.task, a])
  );

  const allAssigned = needed.length > 0 && needed.every((t) => !!activePrimaryByTask[t]);
  const defTask = needed.find((t) => !activePrimaryByTask[t]) || 'visit';

  return (
    <Panel title="Field visit" sub="Dispatch, geo-tagged check-in, checklist and sign-off"
      actions={canDispatch && (
        <Button
          size="sm"
          icon="plus"
          disabled={allAssigned}
          title={allAssigned ? 'All tasks assigned' : 'Assign field staff'}
          onClick={() => setModal({ mode: 'assign', task: defTask })}
        >
          Assign
        </Button>
      )} tight>
      {asg.loading ? <div className="panel-body"><TableSkeleton rows={2} cols={5} /></div> : rows.length ? rows.map((a) => {
        const ck = parseJson(a.checklist) || {};
        const live = !['completed', 'cancelled', 'reassigned'].includes(a.status);
        const isPrimary = (a.role || 'primary') === 'primary';
        const loc = locByStaff[a.staff_id];
        const backupAsg = activeBackupByTask[a.task] || (a.backup_staff_name ? { staff_name: a.backup_staff_name } : null);

        return (
          <div key={a.id} className={`cd-asg ${live ? '' : 'faded'}`}>
            <div className="row wrap gap-8">
              <strong>{a.staff_name}</strong>
              <Badge kind="outline">{TASK_LABEL[a.task] || a.task}</Badge>
              <Badge kind={ASG_KIND[a.status]}>{ASG_LABEL[a.status] || a.status}</Badge>
              {!isPrimary && <Badge kind="plum">Backup</Badge>}
              <span className="grow" />
              {canDispatch && live && isPrimary && (
                <div className="row gap-4">
                  <Button size="xs" icon="return" onClick={() => setModal({ mode: 'reassign', assignment: a, task: a.task })}>Reassign</Button>
                  {!backupAsg && <Button size="xs" kind="ghost" icon="plus" onClick={() => setModal({ mode: 'backup', assignment: a, task: a.task })}>Assign backup</Button>}
                </div>
              )}
            </div>

            {backupAsg && (
              <div className="small muted mt-4">
                Backup: <strong style={{ color: 'var(--ink)' }}>{backupAsg.staff_name}</strong>
              </div>
            )}

            {(() => {
              const sec = secByAsg[a.id];
              const open = ['assigned', 'en_route'].includes(a.status);
              if (!sec && !open) return null;
              return (
                <div className="row gap-6 wrap mt-4 small">
                  {sec?.status === 'sent' && <Badge kind="ok" title={`Sent ${dateTime(sec.created_at)}`}>Security mail sent</Badge>}
                  {sec?.status === 'failed' && <Badge kind="danger" title={sec.error || ''}>Security mail not sent</Badge>}
                  {!sec && <Badge kind="warn">Security mail pending</Badge>}
                  {sec?.status === 'sent' && <span className="tiny muted">to {sec.to_address}</span>}
                  {sec?.status === 'failed' && sec.error && <span className="tiny danger-text">{sec.error}</span>}
                  {canDispatch && open && sec && (
                    <Button size="xs" kind="ghost" icon="mail" disabled={secBusy} onClick={() => resendSecurity(a)}>
                      {sec.status === 'sent' ? 'Resend security mail' : 'Send security mail'}
                    </Button>
                  )}
                </div>
              );
            })()}

            <div className="cd-asg-grid small">
              <span><span className="muted">ETA</span> {a.eta ? dateTime(a.eta) : DASH}</span>
              <span><span className="muted">Check-in</span> {a.checkin_at ? <>{time(a.checkin_at)}{a.checkin_distance_m != null && <Badge kind={a.checkin_distance_m > 250 ? 'warn' : 'ok'} className="ml-4">{a.checkin_distance_m} m</Badge>}</> : DASH}</span>
              <span><span className="muted">Done</span> {a.checkout_at ? time(a.checkout_at) : DASH}</span>
              <span className="row gap-4 wrap">
                {[['consent', 'Consent'], ['id_check', 'ID'], ['procedure', 'Procedure']].map(([k, l]) => (
                  <span key={k} className={`cd-tick ${ck[k] ? 'ok' : ''}`}><Icon name={ck[k] ? 'check' : 'x'} size={11} />{l}</span>
                ))}
                <span className={`cd-tick ${a.patient_signoff ? 'ok' : ''}`}><Icon name={a.patient_signoff ? 'check' : 'x'} size={11} />Sign-off</span>
              </span>
            </div>

            {loc?.lat != null && loc?.lng != null && (
              <div className="row gap-8 mt-6 wrap">
                <a
                  href={`https://www.google.com/maps?q=${loc.lat},${loc.lng}`}
                  target="_blank"
                  rel="noreferrer"
                  className="btn xs ghost"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                  title="Open staff live GPS in Google Maps"
                >
                  <Icon name="pin" /> Staff on map
                </a>
                {loc.distance_to_patient_m != null && (
                  <span className="tiny font-mono muted">
                    ({loc.distance_to_patient_m <= 200 ? 'Within geofence' : `${loc.distance_to_patient_m}m to patient`})
                  </span>
                )}
              </div>
            )}
            {a.delay_reason && <div className="tiny warn-text mt-4">Delay: {a.delay_reason}</div>}
            {a.status === 'reassigned' && (
              <div className="tiny muted mt-4">
                Reassigned{a.reassign_reason ? ` · Reason: ${a.reassign_reason}` : ''}{a.reassign_note ? ` (${a.reassign_note})` : ''}
              </div>
            )}
          </div>
        );
      }) : <Empty title="No field staff assigned">{canDispatch ? `Assign a ${TASK_LABEL[defTask].toLowerCase()} technician once the slot is confirmed.` : 'The agent assigns field staff after booking.'}</Empty>}

      {modal?.mode === 'assign' && (
        <AssignModal
          c={c}
          staff={staff}
          teamStaffIds={teamStaffIds}
          activePrimaryByTask={activePrimaryByTask}
          activeBookings={activeBookings}
          task={modal.task}
          isSupervisor={isSupervisor}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.mode === 'reassign' && (
        <ReassignModal
          c={c}
          staff={staff}
          teamStaffIds={teamStaffIds}
          assignment={modal.assignment}
          activeBookings={activeBookings}
          isSupervisor={isSupervisor}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.mode === 'backup' && (
        <BackupModal
          c={c}
          staff={staff}
          teamStaffIds={teamStaffIds}
          assignment={modal.assignment}
          activeBookings={activeBookings}
          isSupervisor={isSupervisor}
          onClose={() => setModal(null)}
        />
      )}
    </Panel>
  );
}

function AssignModal({ c, staff, teamStaffIds = new Set(), activePrimaryByTask = {}, activeBookings = [], task: t0, isSupervisor, onClose }) {
  const [run, busy] = useAction();
  const [task, setTask] = useState(t0);
  const requiredSkill = TASK_SKILL[task] || task;
  const fit = useMemo(() => {
    return staff
      .filter((s) => s.active !== false && (task === 'visit' || (s.skills || []).includes(requiredSkill)))
      .sort((a, b) => {
        const aTeam = teamStaffIds.has(a.id);
        const bTeam = teamStaffIds.has(b.id);
        if (aTeam && !bTeam) return -1;
        if (!aTeam && bTeam) return 1;
        return a.full_name.localeCompare(b.full_name);
      });
  }, [staff, task, requiredSkill, teamStaffIds]);

  const [eta, setEta] = useState(toLocalInput(c.preferred_slot || c.booked_slot || new Date(Date.now() + 3600e3).toISOString()));
  const [who, setWho] = useState(() => {
    const freeMyTeam = fit.find((s) => teamStaffIds.has(s.id) && !findStaffClash(s.id, fromLocalInput(eta), activeBookings, c.id));
    const firstMyTeam = fit.find((s) => teamStaffIds.has(s.id));
    const freeOther = fit.find((s) => !findStaffClash(s.id, fromLocalInput(eta), activeBookings, c.id));
    return (freeMyTeam || firstMyTeam || freeOther || fit[0])?.id || '';
  });
  const [overrideClash, setOverrideClash] = useState(false);
  const [overrideReason, setOverrideReason] = useState('');

  useEffect(() => {
    if (!fit.some((s) => s.id === who)) {
      const freeMyTeam = fit.find((s) => teamStaffIds.has(s.id) && !findStaffClash(s.id, fromLocalInput(eta), activeBookings, c.id));
      const firstMyTeam = fit.find((s) => teamStaffIds.has(s.id));
      const freeOther = fit.find((s) => !findStaffClash(s.id, fromLocalInput(eta), activeBookings, c.id));
      const pick = freeMyTeam || firstMyTeam || freeOther || fit[0];
      setWho(pick?.id || '');
    }
  }, [task, fit]); // eslint-disable-line react-hooks/exhaustive-deps

  const clash = who ? findStaffClash(who, fromLocalInput(eta), activeBookings, c.id) : null;
  const clashBlocked = clash && (!isSupervisor || !overrideClash || !overrideReason.trim());

  // Task choices: filter out or disable tasks with active assignments
  const taskOptions = Object.entries(TASK_LABEL).map(([val, label]) => {
    const existing = activePrimaryByTask[val];
    return [val, existing ? `${label} — already assigned to ${existing.staff_name}` : label];
  });

  const save = async () => {
    const r = await run(() => rpc('assign_staff', {
      p_case: c.id,
      p_staff: who,
      p_task: task,
      p_eta: fromLocalInput(eta),
      p_override_reason: overrideClash && overrideReason.trim() ? overrideReason.trim() : null,
    }), 'Field staff assigned · notified on their phone');
    if (r !== undefined) onClose();
  };

  return (
    <Modal title={`Assign field staff · ${c.case_no}`} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={!who || busy || clashBlocked} onClick={save}>Assign</Button></>}>
      <div className="form-grid">
        <Field label="Task"><Select value={task} onChange={(e) => setTask(e.target.value)} options={taskOptions} /></Field>
        <Field label="ETA" hint="IST"><Input type="datetime-local" value={eta} onChange={(e) => setEta(e.target.value)} /></Field>
        <Field label={`Staff with ${TASK_LABEL[task].toLowerCase()} skill`} className="span2">
          <Select value={who} onChange={(e) => setWho(e.target.value)} placeholder={fit.length ? 'Choose staff' : 'Nobody has this skill'}
            options={fit.map((s) => {
              const isTeam = teamStaffIds.has(s.id);
              const csh = findStaffClash(s.id, fromLocalInput(eta), activeBookings, c.id);
              const statusStr = csh ? `Busy (${csh.case_no} @ ${time(csh.eta || csh.booked_slot)})` : 'Free';
              const teamTag = isTeam ? '[My team] ' : '';
              return [s.id, `${teamTag}${s.full_name} · ${statusStr}${s.on_duty ? ' · on duty' : ''} · ${(s.skills || []).join(', ') || 'no skills listed'}`];
            })} />
        </Field>
      </div>

      {clash && (
        <div className="badge warn mt-12 mb-8" style={{ height: 'auto', padding: '8px 12px', whiteSpace: 'normal' }}>
          <strong>⚠️ Schedule Conflict:</strong> Selected staff already has a visit scheduled for {clash.case_no} at {time(clash.eta || clash.booked_slot)}.
          {!isSupervisor ? (
            <div className="tiny danger-text mt-4">Clash detected. Only supervisors can override scheduling conflicts.</div>
          ) : (
            <div className="mt-8 col gap-6">
              <label className="row gap-6 align-center small pointer">
                <input type="checkbox" checked={overrideClash} onChange={(e) => setOverrideClash(e.target.checked)} />
                <span>Override schedule clash (Supervisor)</span>
              </label>
              {overrideClash && (
                <Field label="Override reason (mandatory)" className="span2">
                  <Input value={overrideReason} onChange={(e) => setOverrideReason(e.target.value)} placeholder="e.g. Nearby locality / urgent requirement" autoFocus />
                </Field>
              )}
            </div>
          )}
        </div>
      )}

      {c.booked_slot && <p className="tiny muted mt-8">Booked slot {dateTime(c.booked_slot)} · arrival SLA ±15 min</p>}
    </Modal>
  );
}

function ReassignModal({ c, staff, teamStaffIds = new Set(), assignment, activeBookings = [], isSupervisor, onClose }) {
  const [run, busy] = useAction();
  const task = assignment.task;
  const requiredSkill = TASK_SKILL[task] || task;
  const fit = useMemo(() => {
    return staff
      .filter((s) => s.id !== assignment.staff_id && s.active !== false && (task === 'visit' || (s.skills || []).includes(requiredSkill)))
      .sort((a, b) => {
        const aTeam = teamStaffIds.has(a.id);
        const bTeam = teamStaffIds.has(b.id);
        if (aTeam && !bTeam) return -1;
        if (!aTeam && bTeam) return 1;
        return a.full_name.localeCompare(b.full_name);
      });
  }, [staff, assignment.staff_id, task, requiredSkill, teamStaffIds]);

  const [eta, setEta] = useState(toLocalInput(assignment.eta || c.preferred_slot || c.booked_slot || new Date().toISOString()));
  const [who, setWho] = useState(() => {
    const freeMyTeam = fit.find((s) => teamStaffIds.has(s.id) && !findStaffClash(s.id, fromLocalInput(eta), activeBookings, c.id));
    const firstMyTeam = fit.find((s) => teamStaffIds.has(s.id));
    const freeOther = fit.find((s) => !findStaffClash(s.id, fromLocalInput(eta), activeBookings, c.id));
    return (freeMyTeam || firstMyTeam || freeOther || fit[0])?.id || '';
  });
  const [reason, setReason] = useState('staff_unavailable');
  const [note, setNote] = useState('');
  const [overrideClash, setOverrideClash] = useState(false);
  const [overrideReason, setOverrideReason] = useState('');

  useEffect(() => {
    if (!fit.some((s) => s.id === who)) {
      const freeMyTeam = fit.find((s) => teamStaffIds.has(s.id) && !findStaffClash(s.id, fromLocalInput(eta), activeBookings, c.id));
      const firstMyTeam = fit.find((s) => teamStaffIds.has(s.id));
      const freeOther = fit.find((s) => !findStaffClash(s.id, fromLocalInput(eta), activeBookings, c.id));
      const pick = freeMyTeam || firstMyTeam || freeOther || fit[0];
      setWho(pick?.id || '');
    }
  }, [task, fit]); // eslint-disable-line react-hooks/exhaustive-deps

  const clash = who ? findStaffClash(who, fromLocalInput(eta), activeBookings, c.id) : null;
  const clashBlocked = clash && (!isSupervisor || !overrideClash || !overrideReason.trim());
  const needNote = reason === 'other';
  const ready = who && (!needNote || note.trim()) && !clashBlocked && !busy;

  const save = async () => {
    const r = await run(() => rpc('reassign_staff', {
      p_case: c.id,
      p_assignment: assignment.id,
      p_staff: who,
      p_reason: reason,
      p_eta: fromLocalInput(eta),
      p_note: note.trim() || null,
      p_override_reason: overrideClash && overrideReason.trim() ? overrideReason.trim() : null,
    }), 'Visit reassigned and both staff notified');
    if (r !== undefined) onClose();
  };

  return (
    <Modal title={`Reassign ${TASK_LABEL[task]} · ${c.case_no}`} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={!ready} onClick={save}>Reassign</Button></>}>
      <p className="small muted mb-12">
        Currently assigned to <strong>{assignment.staff_name}</strong>. Reassigning keeps this record in history and dispatches a new team member.
      </p>

      <div className="form-grid">
        <Field label="Reassignment reason (mandatory)">
          <Select value={reason} onChange={(e) => setReason(e.target.value)} options={[
            ['staff_unavailable', 'Staff unavailable'],
            ['patient_request', 'Patient request'],
            ['no_show', 'No-show'],
            ['other', 'Other (requires note)'],
          ]} />
        </Field>
        <Field label="ETA" hint="IST"><Input type="datetime-local" value={eta} onChange={(e) => setEta(e.target.value)} /></Field>
        {needNote && (
          <Field label="Reason note (mandatory)" className="span2">
            <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Specify why staff is being reassigned" autoFocus />
          </Field>
        )}
        <Field label={`New staff with ${TASK_LABEL[task].toLowerCase()} skill`} className="span2">
          <Select value={who} onChange={(e) => setWho(e.target.value)} placeholder={fit.length ? 'Choose replacement staff' : 'Nobody available with this skill'}
            options={fit.map((s) => {
              const isTeam = teamStaffIds.has(s.id);
              const csh = findStaffClash(s.id, fromLocalInput(eta), activeBookings, c.id);
              const statusStr = csh ? `Busy (${csh.case_no} @ ${time(csh.eta || csh.booked_slot)})` : 'Free';
              const teamTag = isTeam ? '[My team] ' : '';
              return [s.id, `${teamTag}${s.full_name} · ${statusStr}${s.on_duty ? ' · on duty' : ''} · ${(s.skills || []).join(', ') || 'no skills'}`];
            })} />
        </Field>
      </div>

      {clash && (
        <div className="badge warn mt-12 mb-8" style={{ height: 'auto', padding: '8px 12px', whiteSpace: 'normal' }}>
          <strong>⚠️ Schedule Conflict:</strong> Selected staff already has a visit scheduled for {clash.case_no} at {time(clash.eta || clash.booked_slot)}.
          {!isSupervisor ? (
            <div className="tiny danger-text mt-4">Clash detected. Only supervisors can override scheduling conflicts.</div>
          ) : (
            <div className="mt-8 col gap-6">
              <label className="row gap-6 align-center small pointer">
                <input type="checkbox" checked={overrideClash} onChange={(e) => setOverrideClash(e.target.checked)} />
                <span>Override schedule clash (Supervisor)</span>
              </label>
              {overrideClash && (
                <Field label="Override reason (mandatory)" className="span2">
                  <Input value={overrideReason} onChange={(e) => setOverrideReason(e.target.value)} placeholder="e.g. Nearby locality / urgent requirement" autoFocus />
                </Field>
              )}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function BackupModal({ c, staff, teamStaffIds = new Set(), assignment, activeBookings = [], isSupervisor, onClose }) {
  const [run, busy] = useAction();
  const task = assignment.task;
  const requiredSkill = TASK_SKILL[task] || task;
  const fit = useMemo(() => {
    return staff
      .filter((s) => s.id !== assignment.staff_id && s.active !== false && (task === 'visit' || (s.skills || []).includes(requiredSkill)))
      .sort((a, b) => {
        const aTeam = teamStaffIds.has(a.id);
        const bTeam = teamStaffIds.has(b.id);
        if (aTeam && !bTeam) return -1;
        if (!aTeam && bTeam) return 1;
        return a.full_name.localeCompare(b.full_name);
      });
  }, [staff, assignment.staff_id, task, requiredSkill, teamStaffIds]);

  const [eta, setEta] = useState(toLocalInput(assignment.eta || c.preferred_slot || c.booked_slot || new Date().toISOString()));
  const [who, setWho] = useState(() => {
    const freeMyTeam = fit.find((s) => teamStaffIds.has(s.id) && !findStaffClash(s.id, fromLocalInput(eta), activeBookings, c.id));
    const firstMyTeam = fit.find((s) => teamStaffIds.has(s.id));
    const freeOther = fit.find((s) => !findStaffClash(s.id, fromLocalInput(eta), activeBookings, c.id));
    return (freeMyTeam || firstMyTeam || freeOther || fit[0])?.id || '';
  });
  const [overrideClash, setOverrideClash] = useState(false);
  const [overrideReason, setOverrideReason] = useState('');

  useEffect(() => {
    if (!fit.some((s) => s.id === who)) {
      const freeMyTeam = fit.find((s) => teamStaffIds.has(s.id) && !findStaffClash(s.id, fromLocalInput(eta), activeBookings, c.id));
      const firstMyTeam = fit.find((s) => teamStaffIds.has(s.id));
      const freeOther = fit.find((s) => !findStaffClash(s.id, fromLocalInput(eta), activeBookings, c.id));
      const pick = freeMyTeam || firstMyTeam || freeOther || fit[0];
      setWho(pick?.id || '');
    }
  }, [task, fit]); // eslint-disable-line react-hooks/exhaustive-deps

  const clash = who ? findStaffClash(who, fromLocalInput(eta), activeBookings, c.id) : null;
  const clashBlocked = clash && (!isSupervisor || !overrideClash || !overrideReason.trim());

  const save = async () => {
    const r = await run(() => rpc('assign_staff', {
      p_case: c.id,
      p_staff: who,
      p_task: task,
      p_eta: fromLocalInput(eta),
      p_backup_for: assignment.id,
      p_role: 'backup',
      p_override_reason: overrideClash && overrideReason.trim() ? overrideReason.trim() : null,
    }), 'Backup technician assigned');
    if (r !== undefined) onClose();
  };

  return (
    <Modal title={`Assign backup · ${c.case_no}`} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={!who || busy || clashBlocked} onClick={save}>Assign backup</Button></>}>
      <p className="small muted mb-12">
        Standby backup for <strong>{assignment.staff_name}</strong> ({TASK_LABEL[task]}). Max 1 backup per task.
      </p>

      <div className="form-grid">
        <Field label="Task"><Input value={TASK_LABEL[task]} disabled /></Field>
        <Field label="ETA" hint="IST"><Input type="datetime-local" value={eta} onChange={(e) => setEta(e.target.value)} /></Field>
        <Field label={`Backup staff with ${TASK_LABEL[task].toLowerCase()} skill`} className="span2">
          <Select value={who} onChange={(e) => setWho(e.target.value)} placeholder={fit.length ? 'Choose backup staff' : 'Nobody available with this skill'}
            options={fit.map((s) => {
              const isTeam = teamStaffIds.has(s.id);
              const csh = findStaffClash(s.id, fromLocalInput(eta), activeBookings, c.id);
              const statusStr = csh ? `Busy (${csh.case_no} @ ${time(csh.eta || csh.booked_slot)})` : 'Free';
              const teamTag = isTeam ? '[My team] ' : '';
              return [s.id, `${teamTag}${s.full_name} · ${statusStr}${s.on_duty ? ' · on duty' : ''} · ${(s.skills || []).join(', ') || 'no skills'}`];
            })} />
        </Field>
      </div>

      {clash && (
        <div className="badge warn mt-12 mb-8" style={{ height: 'auto', padding: '8px 12px', whiteSpace: 'normal' }}>
          <strong>⚠️ Schedule Conflict:</strong> Selected staff already has a visit scheduled for {clash.case_no} at {time(clash.eta || clash.booked_slot)}.
          {!isSupervisor ? (
            <div className="tiny danger-text mt-4">Clash detected. Only supervisors can override scheduling conflicts.</div>
          ) : (
            <div className="mt-8 col gap-6">
              <label className="row gap-6 align-center small pointer">
                <input type="checkbox" checked={overrideClash} onChange={(e) => setOverrideClash(e.target.checked)} />
                <span>Override schedule clash (Supervisor)</span>
              </label>
              {overrideClash && (
                <Field label="Override reason (mandatory)" className="span2">
                  <Input value={overrideReason} onChange={(e) => setOverrideReason(e.target.value)} placeholder="e.g. Nearby locality / urgent requirement" autoFocus />
                </Field>
              )}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

/* =========================================================== lab */

function LabPanel({ c, samples, canAct }) {
  const [run, busy] = useAction();
  const [modal, setModal] = useState(null);
  const rows = samples.data || [];
  const nextHop = (s) => HOPS.find(([k]) => s[k] == null);
  const update = (s) => {
    const h = nextHop(s);
    if (!h) return;
    if (h[0] === 'transport_temp_c') { setModal({ k: 'temp', s }); return; }
    run(() => rpc('upsert_sample', { p: { case_id: c.id, barcode: s.barcode, kind: s.kind, [h[0]]: new Date().toISOString() } }), `${s.barcode} · ${h[1]} recorded`);
  };
  return (
    <Panel title="Lab & chain of custody" sub="Barcode to report, every hop time-stamped"
      actions={canAct && <>
        <Button size="sm" icon="plus" onClick={() => setModal({ k: 'add' })}>Add sample</Button>
        {rows.length > 0 && <Button size="sm" kind="danger" icon="alert" onClick={() => setModal({ k: 'critical' })}>Flag critical value</Button>}
      </>}>
      {samples.loading ? <Skeleton lines={3} /> : rows.length ? (
        <div className="col gap-12">
          {rows.map((s) => {
            const h = nextHop(s);
            return (
              <div key={s.id} className={`cd-sample ${s.critical_flag ? 'crit' : ''}`}>
                <div className="row wrap gap-8">
                  <span className="mono strong">{s.barcode}</span><Badge kind="outline">{s.kind}</Badge>
                  {s.critical_flag && <Badge kind="danger" dot>Critical value</Badge>}
                  <span className="grow" />
                  {canAct && h && <Button size="xs" icon="chevron" disabled={busy} onClick={() => update(s)}>Record {h[1].toLowerCase()}</Button>}
                  {!h && <Badge kind="ok">Delivered</Badge>}
                </div>
                <ol className="cd-hops">
                  {HOPS.map(([k, l]) => {
                    const v = s[k];
                    const done = v != null;
                    return (
                      <li key={k} className={done ? 'done' : h?.[0] === k ? 'next' : ''}>
                        <span className="cd-hop-dot" />
                        <span className="cd-hop-l">{l}</span>
                        <span className="cd-hop-v mono">{!done ? DASH : k === 'transport_temp_c' ? `${Number(v).toFixed(1)}°C` : time(v)}</span>
                      </li>
                    );
                  })}
                </ol>
                {s.critical_note && <div className="tiny danger-text mt-4">Critical: {s.critical_note}</div>}
              </div>
            );
          })}
        </div>
      ) : <Empty title="No samples yet">The technician barcodes samples at the visit. ECG and X-ray captures are tracked here too.</Empty>}

      <hr />
      <div className="row wrap between gap-8">
        <span className="small"><span className="muted">Report status</span> {c.report_delivered_at && <span className="tiny muted">· delivered {dateTime(c.report_delivered_at)}</span>}</span>
        {canAct ? (
          <Segmented value={c.report_status} onChange={(v) => v !== c.report_status && run(() => rpc('set_report_status', { p_case: c.id, p_status: v }), `Report marked ${v}`)}
            options={[['pending', 'Pending'], ['released', 'Released'], ['delivered', 'Delivered'], ['na', 'Not applicable']]} />
        ) : <Badge kind={c.report_status === 'delivered' ? 'ok' : c.report_status === 'released' ? 'accent' : ''}>{c.report_status}</Badge>}
      </div>

      {modal?.k === 'add' && <SampleModal c={c} onClose={() => setModal(null)} />}
      {modal?.k === 'temp' && <TempModal c={c} s={modal.s} onClose={() => setModal(null)} />}
      {modal?.k === 'critical' && <CriticalModal c={c} samples={rows} onClose={() => setModal(null)} />}
    </Panel>
  );
}

function SampleModal({ c, onClose }) {
  const [run, busy] = useAction();
  const [barcode, setBarcode] = useState(`${(c.case_no || 'HHC').replace(/-/g, '').slice(-9)}-${Math.floor(10 + Math.random() * 89)}`);
  const [kind, setKind] = useState('blood');
  const save = async () => {
    const r = await run(() => rpc('upsert_sample', { p: { case_id: c.id, barcode: barcode.trim(), kind, collected_at: new Date().toISOString() } }), 'Sample barcoded · collection time-stamped');
    if (r !== undefined) onClose();
  };
  return (
    <Modal title="Add sample" onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={!barcode.trim() || busy} onClick={save}>Add sample</Button></>}>
      <div className="form-grid">
        <Field label="Barcode"><Input className="mono" value={barcode} onChange={(e) => setBarcode(e.target.value)} autoFocus /></Field>
        <Field label="Kind"><Select value={kind} onChange={(e) => setKind(e.target.value)} options={[['blood', 'Blood'], ['urine', 'Urine'], ['ecg', 'ECG trace'], ['xray', 'X-ray image'], ['other', 'Other']]} /></Field>
      </div>
      <p className="tiny muted mt-8">Collection time is set to now. Scan the tube label where a scanner is available.</p>
    </Modal>
  );
}

function TempModal({ c, s, onClose }) {
  const [run, busy] = useAction();
  const [t, setT] = useState('4.0');
  const save = async () => {
    const r = await run(() => rpc('upsert_sample', { p: { case_id: c.id, barcode: s.barcode, kind: s.kind, transport_temp_c: Number(t) } }), 'Transport temperature recorded');
    if (r !== undefined) onClose();
  };
  const out = Number(t) < 2 || Number(t) > 8;
  return (
    <Modal title={`Transport temperature · ${s.barcode}`} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={t === '' || busy} onClick={save}>Record</Button></>}>
      <Field label="Temperature at handover to lab" hint="°C"><Input type="number" step="0.1" value={t} onChange={(e) => setT(e.target.value)} autoFocus /></Field>
      {out && <p className="tiny warn-text mt-8">Outside the 2 to 8°C cold-chain range. Inform the lab before accessioning.</p>}
    </Modal>
  );
}

function CriticalModal({ c, samples, onClose }) {
  const [run, busy] = useAction();
  const [bc, setBc] = useState(samples[0]?.barcode || '');
  const [note, setNote] = useState('');
  const s = samples.find((x) => x.barcode === bc);
  const save = async () => {
    const r = await run(() => rpc('upsert_sample', { p: { case_id: c.id, barcode: bc, kind: s?.kind || 'blood', critical_flag: true, critical_note: note.trim() } }), 'Critical value flagged · clinical escalation raised');
    if (r !== undefined) onClose();
  };
  return (
    <Modal title="Flag critical value" onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button kind="danger" disabled={!bc || !note.trim() || busy} onClick={save}>Flag and escalate</Button></>}>
      <div className="form-grid">
        <Field label="Sample"><Select value={bc} onChange={(e) => setBc(e.target.value)} options={samples.map((x) => [x.barcode, `${x.barcode} · ${x.kind}`])} /></Field>
        <Field label="Finding" className="span2"><Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Potassium 6.8 mmol/L" autoFocus /></Field>
      </div>
      <p className="tiny muted mt-8">Raises a clinical escalation: SecondMedic medical desk and Hinduja clinical are notified with a 5 minute SLA.</p>
    </Modal>
  );
}

/* =========================================================== payment */

function PaymentPanel({ c, pays, canAct, canReconcile, allowCash, templates = [] }) {
  const [run, busy] = useAction();
  const [modal, setModal] = useState(null);
  const rows = pays.data || [];
  const outstanding = Math.max(0, Number(c.total) - Number(c.amount_collected));
  const [pk, pl] = PAY_KIND[c.payment_status] || ['', c.payment_status];

  const sendFinalReceipt = () => run(async () => {
    let tplId = templates?.find((t) => t.code === 'T-10')?.id;
    if (!tplId) {
      const { data } = await q(db.from('templates').select('id').eq('code', 'T-10').eq('status', 'approved').single());
      tplId = data?.id;
    }
    if (!tplId) throw new Error('Template T-10 not found');
    await sendMessage(c.id, tplId);
  }, 'Final bill & payment receipt sent on WhatsApp');

  return (
    <Panel title="Payment" sub="Digital collection, receipts and reconciliation"
      actions={<>
        <Badge kind={pk}>{pl}</Badge>
        <Button size="sm" icon="report" onClick={() => setModal({ k: 'invoice' })}>
          View / Print Final Bill
        </Button>
        {canAct && (
          <Button size="sm" icon="chat" disabled={busy} onClick={sendFinalReceipt}>
            Send Final Receipt on WhatsApp
          </Button>
        )}
        {canAct && outstanding > 0 && <Button size="sm" kind="primary" icon="rupee" onClick={() => setModal({ k: 'pay' })}>Record payment</Button>}
        {canAct && Number(c.amount_collected) > 0 && <Button size="sm" kind="danger" icon="rupee" onClick={() => setModal({ k: 'refund' })}>Record refund</Button>}
      </>} tight>
      <div className="cd-money">
        <div><span className="l">Total</span><span className="v mono">{inr(c.total)}</span></div>
        <div><span className="l">Collected</span><span className="v mono">{inr(c.amount_collected)}</span></div>
        <div><span className="l">Outstanding</span><span className={`v mono ${outstanding > 0 ? 'warn-text' : 'ok-text'}`}>{inr(outstanding)}</span></div>
      </div>
      {pays.loading ? <div className="panel-body"><TableSkeleton rows={2} cols={5} /></div> : rows.length ? (
        <div className="table-wrap">
          <table className="t compact">
            <thead><tr><th>Collected</th><th className="num">Amount</th><th>Mode</th><th>Txn ref</th><th>Receipt</th><th>Reconciliation</th>{canReconcile && <th />}</tr></thead>
            <tbody>{rows.map((p) => (
              <tr key={p.id}>
                <td className="small nowrap">{dateTime(p.collected_at)}</td>
                <td className="num">{inr(p.amount)}</td>
                <td className="small">{p.mode === 'refund' ? <span className="danger-text">Refund</span> : String(p.mode).toUpperCase()}</td>
                <td className="mono small">{p.txn_ref || DASH}</td>
                <td className="mono small">{p.receipt_no || DASH}</td>
                <td>{p.reconciled ? <Badge kind="ok">Reconciled {p.reconciled_at ? date(p.reconciled_at) : ''}</Badge> : p.exception ? <Badge kind="danger" title={p.exception}>Exception: {p.exception}</Badge> : <Badge kind="warn">Pending</Badge>}</td>
                {canReconcile && <td className="right nowrap">{!p.reconciled && <>
                  <Button size="xs" icon="check" disabled={busy} onClick={() => run(() => rpc('reconcile_payment', { p_payment: p.id, p_ok: true, p_exception: null }), 'Payment reconciled')}>Reconcile</Button>{' '}
                  <Button size="xs" kind="ghost" disabled={busy} onClick={() => setModal({ k: 'exc', p })}>Exception</Button>
                </>}</td>}
              </tr>
            ))}</tbody>
          </table>
        </div>
      ) : <Empty title="No payments yet">{outstanding > 0 ? `${inr(outstanding)} to collect by UPI, payment link or card.` : 'Nothing due on this case.'}</Empty>}
      {modal?.k === 'pay' && <PayModal c={c} outstanding={outstanding} allowCash={allowCash} onClose={() => setModal(null)} />}
      {modal?.k === 'refund' && <RefundModal c={c} onClose={() => setModal(null)} />}
      {modal?.k === 'exc' && (
        <Confirm title={`Reconciliation exception · ${modal.p.receipt_no || inr(modal.p.amount)}`} needReason reasonLabel="What does not match" confirmLabel="Record exception" busy={busy} onClose={() => setModal(null)}
          onConfirm={async (r) => { await run(() => rpc('reconcile_payment', { p_payment: modal.p.id, p_ok: false, p_exception: r }), 'Exception recorded'); setModal(null); }}>
          <p className="small">The payment stays unreconciled and is listed in the MIS exceptions.</p>
        </Confirm>
      )}
      {modal?.k === 'invoice' && <FinalInvoiceModal c={c} onClose={() => setModal(null)} />}
    </Panel>
  );
}

function PayModal({ c, outstanding, allowCash, onClose }) {
  const [run, busy] = useAction();
  const [amount, setAmount] = useState(String(outstanding));
  const [account, setAccount] = useState('HHC_HINDUJA');
  const [mode, setMode] = useState('upi');
  const [txn, setTxn] = useState('');
  const modes = [['upi', 'UPI'], ['link', 'Payment link'], ['card', 'Card']].concat(allowCash ? [['cash', 'Cash']] : []);
  const save = async () => {
    const r = await run(() => rpc('record_payment', { p_case: c.id, p_amount: Number(amount), p_mode: mode, p_txn: txn.trim() || null, p_account: account }), 'Payment recorded · receipt generated');
    if (r !== undefined) onClose();
  };
  return (
    <Modal title={`Record payment · ${c.case_no}`} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={busy || !(Number(amount) > 0)} onClick={save}>Record {inr(Number(amount) || 0)}</Button></>}>
      <div className="form-grid">
        <Field label="Amount" hint={`outstanding ${inr(outstanding)}`}><Input type="number" min="1" step="1" value={amount} onChange={(e) => setAmount(e.target.value)} className="mono" /></Field>
        <Field label="Mode"><Segmented options={modes} value={mode} onChange={setMode} /></Field>
        <div className="span2" role="radiogroup" aria-label="Bank Account">
          <div className="upper mb-8">Bank Account</div>
          {[['HHC_HINDUJA', 'Account 1 (Hinduja Hospital Direct)'], ['HHC_SECONDMEDIC', 'Account 2 (SecondMedic Ops Escrow)']].map(([value, label]) => (
            <label key={value} className="row gap-8 mb-8">
              <input type="radio" name="destination_account" value={value} checked={account === value} onChange={() => setAccount(value)} />
              {label}
            </label>
          ))}
        </div>
        <Field label="Transaction reference" className="span2"><Input className="mono" value={txn} onChange={(e) => setTxn(e.target.value)} placeholder={mode === 'upi' ? 'UPI ref, 12 digits' : 'Gateway reference'} /></Field>
      </div>
      {!allowCash && <p className="tiny muted mt-8">Cash collection is off for this programme.</p>}
    </Modal>
  );
}

function RefundModal({ c, onClose }) {
  const [run, busy] = useAction();
  const [amount, setAmount] = useState(String(Number(c.amount_collected || 0)));
  const [reason, setReason] = useState('');
  const [txn, setTxn] = useState('');
  const max = Number(c.amount_collected || 0);
  const save = async () => {
    const r = await run(() => rpc('record_refund', { p_case: c.id, p_amount: Number(amount), p_reason: reason.trim() || null, p_txn: txn.trim() || null }), 'Refund recorded');
    if (r !== undefined) onClose();
  };
  return (
    <Modal title={`Record refund · ${c.case_no}`} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="danger" disabled={busy || !(Number(amount) > 0 && Number(amount) <= max)} onClick={save}>Refund {inr(Number(amount) || 0)}</Button></>}>
      <div className="form-grid">
        <Field label="Amount" hint={`net collected ${inr(max)} · max refund ₹${max ? Math.round(max * 100) / 100 : '0'}`}><Input type="number" min="1" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} className="mono" /></Field>
        <Field label="Reason" className="span2"><Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why the money is being paid back" /></Field>
        <Field label="Transaction reference" className="span2"><Input className="mono" value={txn} onChange={(e) => setTxn(e.target.value)} placeholder="UTR / gateway / cheque ref" /></Field>
      </div>
      <p className="tiny muted mt-8">The refund is recorded as a negative payment on the case and the payment status is recalculated. It cannot be undone except by correcting the case ledger.</p>
    </Modal>
  );
}

/* =========================================================== feedback */

function Feedback({ c, canAct }) {
  const [run, busy] = useAction();
  const [rating, setRating] = useState(c.feedback_rating ? String(c.feedback_rating) : '');
  const [text, setText] = useState(c.feedback_text || '');
  return (
    <Panel title="Patient feedback" sub="Captured at closure" actions={c.feedback_rating != null && <Badge kind={c.feedback_rating >= 4 ? 'ok' : c.feedback_rating >= 3 ? 'warn' : 'danger'}>{c.feedback_rating}/5</Badge>}>
      {canAct ? (
        <div className="col gap-8">
          <div className="row wrap gap-8"><span className="small muted">Rating</span><Segmented options={['1', '2', '3', '4', '5']} value={rating} onChange={setRating} /></div>
          <Textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="What the patient or family said" />
          <div><Button kind="primary" disabled={!rating || busy} onClick={() => run(() => rpc('capture_feedback', { p_case: c.id, p_rating: Number(rating), p_text: text.trim() || null }), 'Feedback captured')}>{c.feedback_rating != null ? 'Update feedback' : 'Save feedback'}</Button></div>
          {Number(rating) > 0 && Number(rating) <= 2 && <div className="tiny warn-text">Low rating: consider logging a complaint so it is tracked to resolution.</div>}
        </div>
      ) : c.feedback_rating != null ? <p className="small">{c.feedback_text || <span className="muted">No comment</span>}</p> : <Empty title="No feedback yet" />}
    </Panel>
  );
}

/* =========================================================== patient follow-up */

function PatientFollowup({ c, canAct, reload }) {
  const [run, busy] = useAction();
  const status = c.patient_followup_status;
  const isTriggered = status === 'triggered';
  const isPending = status === 'pending';
  const due = c.patient_followup_due_at;
  const sent = c.patient_followup_sent_at;

  const handleTrigger = () => run(async () => {
    await rpc('trigger_patient_followup', { p_case: c.id });
    if (reload) await reload();
  }, 'Post-service follow-up triggered immediately');

  return (
    <Panel
      title="Patient post-service follow-up"
      sub="Automated 3-day recovery check-in & coordinator callback"
      actions={
        <Badge kind={isTriggered ? 'ok' : isPending ? 'warn' : ''}>
          {isTriggered ? 'Follow-up triggered' : isPending ? 'Follow-up pending' : 'Not scheduled'}
        </Badge>
      }
    >
      <div className="small">
        {isTriggered ? (
          <div>
            <p>
              Triggered on <strong>{dateTime(sent)}</strong>. coordinator callback was created in the queue and recovery check-in communication (T-11) was dispatched.
            </p>
            {c.patient_followup_callback_id && (
              <p className="tiny muted mt-4">
                Callback reference: <span className="mono">{c.patient_followup_callback_id.slice(0, 8)}</span> (tracked on Callbacks page)
              </p>
            )}
          </div>
        ) : isPending ? (
          <div>
            <p>
              Scheduled for <strong>{dateTime(due)}</strong> (3 days after service completion).
            </p>
            <p className="tiny muted mt-4">
              When due, CareDesk automatically assigns a callback to the care coordinator and dispatches recovery check-in template <strong>T-11</strong> via WhatsApp/Email.
            </p>
            {canAct && (
              <div className="mt-8">
                <Button
                  kind="primary"
                  disabled={busy}
                  onClick={handleTrigger}
                >
                  Trigger follow-up now
                </Button>
              </div>
            )}
          </div>
        ) : (
          <p className="muted">Follow-up will schedule automatically upon service completion.</p>
        )}
      </div>
    </Panel>
  );
}

/* =========================================================== tabs */

function BottomTabs({ c, inter, calls, escs, cmps, ids, canNote, templates = [] }) {
  const { can, isOps } = useAuth();
  const canAudit = can('supervisor', 'client_manager');
  const [tab, setTab] = useState('timeline');
  const openEsc = (escs.data || []).filter((e) => e.status !== 'resolved').length + (cmps.data || []).filter((k) => ['open', 'acknowledged'].includes(k.status)).length;
  const waRows = (inter.data || []).filter((r) => r.channel === 'whatsapp');
  const tabs = [['timeline', 'Timeline', (inter.data || []).length]];
  if (!can('provider')) tabs.push(['whatsapp', 'WhatsApp', waRows.length], ['calls', 'Calls', (calls.data || []).length], ['esc', 'Escalations & complaints', openEsc]);
  if (canAudit) tabs.push(['audit', 'Audit']);
  return (
    <Panel>
      <Tabs tabs={tabs} value={tab} onChange={setTab} />
      {tab === 'timeline' && <Timeline c={c} inter={inter} canNote={canNote} />}
      {tab === 'whatsapp' && <WhatsAppChat c={c} rows={waRows} loading={inter.loading} canAct={isOps} templates={templates} />}
      {tab === 'calls' && <CallsTab calls={calls} />}
      {tab === 'esc' && <EscTab escs={escs} cmps={cmps} />}
      {tab === 'audit' && canAudit && <AuditTab c={c} ids={ids} />}
    </Panel>
  );
}

function Timeline({ c, inter, canNote }) {
  const { profile } = useAuth();
  const [run, busy] = useAction();
  const [ch, setCh] = useState('all');
  const [note, setNote] = useState('');
  const now = useNow(60000);
  const rows = inter.data || [];
  const chans = [...new Set(rows.map((r) => r.channel))];
  const shown = ch === 'all' ? rows : rows.filter((r) => r.channel === ch);
  const today = date(new Date());
  const add = async () => {
    const t = note.trim();
    const r = await run(() => q(db.from('interactions').insert({
      workspace_id: profile.workspace_id, case_id: c.id, patient_id: c.patient_id, channel: 'note', direction: 'internal',
      actor_id: profile.id, actor_label: profile.agent_code || profile.full_name, summary: t.length > 140 ? `${t.slice(0, 137)}...` : t, body: t.length > 140 ? t : null,
    })), 'Note added');
    if (r !== undefined) setNote('');
  };
  return (
    <div>
      {canNote && (
        <div className="cd-note mb-12">
          <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Internal note: visible to the care team and Hinduja, never sent to the patient" rows={2} />
          <Button icon="note" disabled={!note.trim() || busy} onClick={add}>Add note</Button>
        </div>
      )}
      {chans.length > 1 && (
        <div className="row wrap gap-4 mb-12">
          <button type="button" className={`pill-filter ${ch === 'all' ? 'on' : ''}`} onClick={() => setCh('all')}>All <span className="mono tiny">{rows.length}</span></button>
          {chans.map((k) => (
            <button key={k} type="button" className={`pill-filter ${ch === k ? 'on' : ''}`} onClick={() => setCh(k)}>
              <Icon name={channelIcon(k)} size={12} />{CHANNEL_LABEL[k] || k} <span className="mono tiny">{rows.filter((r) => r.channel === k).length}</span>
            </button>
          ))}
        </div>
      )}
      {inter.loading ? <Skeleton lines={6} /> : shown.length ? (
        <div className="tl">
          {shown.map((r) => (
            <div key={r.id} className="tl-item">
              <div className="tl-time">{time(r.occurred_at)}{date(r.occurred_at) !== today && <div className="tiny faint">{date(r.occurred_at)}</div>}</div>
              <div className="tl-rail"><span className={`tl-node cd-ch-${r.channel}`}><Icon name={channelIcon(r.channel)} size={11} /></span></div>
              <div className="tl-body">
                <div className="s">{r.summary}</div>
                <div className="meta">
                  {CHANNEL_LABEL[r.channel] || r.channel} · {r.direction} · {r.actor_label || 'System'} · {agoC(r.occurred_at, now)}
                  {r.evidence && <> · <Badge kind="outline">{r.evidence}</Badge></>}
                </div>
                {r.body && <div className="b">{r.body}</div>}
              </div>
            </div>
          ))}
        </div>
      ) : <Empty title={ch === 'all' ? 'No activity yet' : `No ${CHANNEL_LABEL[ch] || ch} activity`} />}
    </div>
  );
}

function CallsTab({ calls }) {
  const { can } = useAuth();
  const [run, busy] = useAction();
  const [audio, setAudio] = useState({});
  const canPlay = can('agent', 'supervisor', 'coordinator', 'client_manager', 'client_clinical', 'medical_desk');
  const rows = calls.data || [];
  const play = async (cl) => {
    const url = await run(async () => {
      const u = await recordingUrl(cl.id);
      await rpc('log_access', { p_action: 'play_recording', p_entity: 'call', p_entity_id: cl.id, p_meta: {} });
      return u;
    });
    if (url) setAudio((a) => ({ ...a, [cl.id]: url }));
  };
  if (calls.loading) return <TableSkeleton rows={3} cols={4} />;
  if (!rows.length) return <Empty title="No calls linked to this case" />;
  return (
    <div className="col gap-12">
      {rows.map((cl) => (
        <div key={cl.id} className="cd-call">
          <div className="row wrap gap-8">
            <Icon name={cl.direction === 'inbound' ? 'callin' : 'callout'} size={14} />
            <strong className="small">{cl.direction === 'inbound' ? 'Inbound' : 'Outbound'}</strong>
            <Badge kind={['answered', 'completed'].includes(cl.status) ? 'ok' : ['missed', 'abandoned', 'failed'].includes(cl.status) ? 'danger' : 'warn'}>{cl.status}</Badge>
            <span className="small muted">{dateTime(cl.started_at)} · {cl.agent_label || DASH}</span>
            <span className="grow" />
            {cl.ring_seconds != null && <span className="tiny muted">ring {cl.ring_seconds} s</span>}
            {cl.talk_seconds > 0 && <span className="mono small">{dur(cl.talk_seconds)}</span>}
            {cl.has_recording && canPlay && !audio[cl.id] && <Button size="xs" icon="play" disabled={busy} onClick={() => play(cl)}>Recording</Button>}
          </div>
          {audio[cl.id] && <audio className="mt-8" controls autoPlay src={audio[cl.id]} style={{ width: '100%', height: 32 }} />}
          {cl.ai_summary && (
            <div className="cd-call-ai mt-8">
              <AiTag>AI summary</AiTag>
              <span className="small">{cl.ai_summary}</span>
              {(cl.ai_sentiment || (cl.ai_flags || []).length > 0) && (
                <div className="row wrap gap-4 mt-4">
                  {cl.ai_sentiment && <Badge kind={cl.ai_sentiment === 'distressed' ? 'warn' : 'outline'}>Sentiment: {cl.ai_sentiment}</Badge>}
                  {(cl.ai_flags || []).map((f) => <Badge key={f} kind="warn">{f}</Badge>)}
                </div>
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function EscTab({ escs, cmps }) {
  const e = escs.data || [];
  const k = cmps.data || [];
  return (
    <div className="col gap-16">
      <div>
        <div className="upper mb-8">Escalations</div>
        {escs.loading ? <TableSkeleton rows={2} cols={4} /> : e.length ? (
          <div className="table-wrap"><table className="t compact">
            <thead><tr><th>Raised</th><th>Type</th><th>Trigger</th><th>By</th><th>Status</th></tr></thead>
            <tbody>{e.map((x) => (
              <tr key={x.id}>
                <td className="small nowrap">{dateTime(x.raised_at)}</td>
                <td><Badge kind={['clinical', 'emergency'].includes(x.type) ? 'danger' : 'warn'}>L{x.level} · {x.type}</Badge></td>
                <td className="small" style={{ minWidth: 200 }}>{x.trigger_text}{x.outcome && <div className="tiny muted">Outcome: {x.outcome}</div>}</td>
                <td className="small">{x.auto_raised ? 'SLA engine' : x.raised_by_name || DASH}</td>
                <td><Badge kind={x.status === 'resolved' ? 'ok' : x.status === 'acknowledged' ? 'info' : 'danger'}>{x.status}</Badge></td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <Empty title="No escalations on this case" />}
      </div>
      <div>
        <div className="upper mb-8">Complaints</div>
        {cmps.loading ? <TableSkeleton rows={2} cols={4} /> : k.length ? (
          <div className="table-wrap"><table className="t compact">
            <thead><tr><th>Ref</th><th>Category</th><th>Severity</th><th>Description</th><th>Status</th><th>Resolve by</th></tr></thead>
            <tbody>{k.map((x) => (
              <tr key={x.id}>
                <td className="mono small">{x.ref_no}</td>
                <td className="small">{CMP_CATS.find(([v]) => v === x.category)?.[1] || x.category}</td>
                <td><Badge kind={x.severity === 'routine' ? '' : 'danger'}>{x.severity}</Badge></td>
                <td className="small" style={{ minWidth: 200 }}>{x.description}</td>
                <td><Badge kind={['resolved', 'closed'].includes(x.status) ? 'ok' : x.status === 'acknowledged' ? 'info' : 'warn'}>{x.status}</Badge></td>
                <td>{x.resolve_due && ['open', 'acknowledged'].includes(x.status) ? <Countdown due={x.resolve_due} compact /> : <span className="small muted">{x.resolved_at ? dateTime(x.resolved_at) : DASH}</span>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <Empty title="No complaints on this case" />}
      </div>
    </div>
  );
}

const fmtVal = (v) => {
  if (v == null || v === '') return DASH;
  if (typeof v === 'object') return JSON.stringify(v).slice(0, 80);
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) return dateTime(s);
  return s.length > 80 ? `${s.slice(0, 77)}...` : s;
};

function AuditTab({ c, ids }) {
  const all = useMemo(() => [c.id, ...ids], [c.id, ids.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  const audit = useLoad(() => q(db.from('v_audit').select('id,table_name,record_id,action,changes,actor_name,actor_role,at').in('record_id', all).order('at', { ascending: false }).limit(300)), [all.join(',')], ['cases', 'payments', 'assignments', 'samples', 'escalations', 'complaints', 'approvals']);
  const rows = audit.data || [];
  if (audit.loading) return <TableSkeleton rows={5} cols={4} />;
  if (audit.error) return <ErrorNote error={audit.error} />;
  if (!rows.length) return <Empty title="No audit entries" />;
  return (
    <div className="table-wrap">
      <table className="t compact">
        <thead><tr><th>When</th><th>Who</th><th>Record</th><th>Change</th></tr></thead>
        <tbody>{rows.map((r) => {
          const ch = parseJson(r.changes);
          return (
            <tr key={r.id}>
              <td className="small nowrap">{dateTime(r.at)}</td>
              <td className="small nowrap">{r.actor_name || 'System'}</td>
              <td className="small nowrap"><span className="mono">{r.table_name}</span> · {r.action}</td>
              <td className="small">
                {r.action === 'update' && ch ? (
                  <div className="cd-diff">{Object.entries(ch).map(([k, v]) => (
                    <div key={k}><span className="mono muted">{k}</span>: <span className="cd-old">{fmtVal(v?.old)}</span> → <span className="cd-new">{fmtVal(v?.new)}</span></div>
                  ))}</div>
                ) : r.action === 'insert' ? <span className="muted">Record created</span> : <span className="muted">Record deleted</span>}
              </td>
            </tr>
          );
        })}</tbody>
      </table>
    </div>
  );
}

/* =========================================================== header modals */

function EscalationModal({ onClose, onSave, busy, initialType = 'delay', initialText = '' }) {
  const [type, setType] = useState(initialType);
  const [text, setText] = useState(initialText);
  const isClosureException = type === 'operational' || type === 'billing';
  return (
    <Modal title={isClosureException ? 'Raise closure exception escalation' : 'Raise escalation'} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={!text.trim() || busy} onClick={() => onSave(type, text.trim())}>Raise L1 escalation</Button></>}>
      <div className="form-grid">
        <Field label="Type"><Select value={type} onChange={(e) => setType(e.target.value)} options={ESC_TYPES} /></Field>
        <Field label="Level"><Input value="Level 1 · first owner per matrix" disabled /></Field>
        <Field label="What happened" className="span2"><Textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="Technician running 40 min late, patient fasting since 10 pm" autoFocus /></Field>
      </div>
      <p className="tiny muted mt-8">
        {isClosureException
          ? 'Operational and billing exceptions must be reviewed and resolved by a supervisor with resolution notes to permit closure.'
          : 'Clinical and emergency escalations notify the medical desk and Hinduja clinical. The matrix levels up automatically if not acknowledged.'}
      </p>
    </Modal>
  );
}

function ComplaintModal({ onClose, onSave, busy }) {
  const [category, setCategory] = useState('service');
  const [severity, setSeverity] = useState('routine');
  const [description, setDescription] = useState('');
  return (
    <Modal title="Log complaint" onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={!description.trim() || busy} onClick={() => onSave({ category, severity, description: description.trim() })}>Log complaint</Button></>}>
      <div className="form-grid">
        <Field label="Category"><Select value={category} onChange={(e) => setCategory(e.target.value)} options={CMP_CATS} /></Field>
        <Field label="Severity"><Segmented options={[['routine', 'Routine'], ['high', 'High'], ['critical', 'Critical']]} value={severity} onChange={setSeverity} /></Field>
        <Field label="Description" className="span2"><Textarea value={description} onChange={(e) => setDescription(e.target.value)} placeholder="In the patient's words, with times" autoFocus /></Field>
      </div>
      <p className="tiny muted mt-8">Acknowledgement SLA 15 min, resolution 48 h. High and critical complaints also notify Hinduja management.</p>
    </Modal>
  );
}

function EmergencyModal({ script, onClose, onRaise, busy }) {
  const [raised, setRaised] = useState(false);
  const raise = async () => { const r = await onRaise(); if (r !== undefined) setRaised(true); };
  return (
    <Modal title="Emergency at home" onClose={onClose}
      footer={raised ? <Button kind="primary" onClick={onClose}>Done</Button> : <><Button onClick={onClose}>Cancel</Button><Button kind="danger" icon="alert" disabled={busy} onClick={raise}>Raise emergency escalation now</Button></>}>
      {raised && <div className="cd-banner danger mb-12"><Icon name="flag" size={14} /><span><strong>Emergency escalation raised.</strong> Hinduja clinical, medical desk and supervisor notified. Stay on the line.</span></div>}
      <div className="upper mb-8">Script {script?.code || 'S-09'} · {script?.title || 'Emergency at home'}</div>
      <div className="cd-script">{script?.body || 'Do not give clinical advice. Ask the caller to dial 108 immediately, confirm the address and a callback number, raise the emergency escalation and stay on the line.'}</div>
    </Modal>
  );
}
