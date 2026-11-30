// Patient summary and a single history across all visible cases.
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { db, q, rpc } from '../lib/db.js';
import { aiCall as summariseCall, aiStatus } from '../lib/api.js';
import { useDial } from '../lib/useDial.js';
import { useLoad } from '../lib/hooks.js';
import { useAuth } from '../lib/auth.jsx';
import { inr, num, dateLong, time, dayLong, dur, STAGE_LABEL, CHANNEL_LABEL, outcomeLabel } from '../lib/fmt.js';
import { currentPatientCase, diagnosisSummary, activePatientServices, renewalDay, patientHistory } from '../lib/patient-history.js';
import { PageHead, Panel, Badge, Button, StageBadge, SlaBadge, Modal, Field, Input, Select, Skeleton, TableSkeleton, Empty, ErrorNote, AiTag, useAction, useToast } from '../components/ui.jsx';
import Icon from '../components/icons.jsx';
import { AiCallState, SUMMARY_ROLES } from '../components/AiCallState.jsx';
import { FeedbackHistory } from './Feedback.jsx';
import FeedbackRequests from '../components/FeedbackRequests.jsx';
import PatientAssessment from '../components/PatientAssessment.jsx';

const dash = (v) => (v == null || v === '' ? '–' : v);
const GENDER = { M: 'Male', F: 'Female', O: 'Other' };
const PAY_MODE = { upi: 'UPI', link: 'Payment link', card: 'Card', cash: 'Cash', refund: 'Refund' };
const FILTERS = [['all', 'All'], ['cases', 'Cases'], ['assessments', 'Assessments'], ['observations', 'Observations'], ['calls', 'Calls'], ['payments', 'Payments'], ['complaints', 'Complaints']];

export default function PatientDetail() {
  const { id } = useParams();
  const nav = useNavigate();
  const toast = useToast();
  const { isOps, can, profile } = useAuth();
  const doDial = useDial();
  const provider = can('provider');
  const patientList = provider ? '/leads' : '/patients';
  const [filter, setFilter] = useState('all');
  const [edit, setEdit] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [run, busy] = useAction();
  const [summarising, setSummarising] = useState(null);

  useEffect(() => { rpc('log_access', { p_action: 'view_patient', p_entity: 'patient', p_entity_id: id, p_meta: {} }).catch(() => {}); }, [id]);

  const pat = useLoad(() => q(db.from('v_patients').select('*').eq('id', id).maybeSingle()), [id], ['patients']);
  const cases = useLoad(() => q(db.from('v_cases').select('id,case_no,stage,priority,sla_state,service_names,services_requested,amount_due,clinical_notes,created_at,updated_at,closed_at,booked_slot,requested_service_start_on,requested_service_end_on,owner_name,owner_code,investigator_name')
    .eq('patient_id', id).order('created_at', { ascending: false })), [id], ['cases', 'case_items', 'payments', 'profiles']);
  const calls = useLoad(() => provider ? [] : q(db.from('v_calls').select('id,direction,status,started_at,talk_seconds,agent_label,case_id,case_no,ai_summary,has_recording,disposition,ai_status,ai_error,ai_started_at')
    .eq('patient_id', id).order('started_at', { ascending: false })), [id, provider], ['calls']);
  const assessments = useLoad(() => can('agent', 'investigator', 'supervisor', 'medical_desk', 'admin') ? q(db.from('patient_assessments').select('id,case_id,diagnosis,created_by,created_at')
    .eq('patient_id', id).order('created_at', { ascending: false })) : [], [id, profile.role], ['patient_assessments']);
  const caseIds = (cases.data || []).map((c) => c.id);
  const authorIds = [...new Set((assessments.data || []).map((a) => a.created_by))];
  const authors = useLoad(() => authorIds.length ? q(db.from('profiles').select('id,full_name').in('id', authorIds)) : [], [id, authorIds.join(',')], ['profiles']);
  const authorName = Object.fromEntries((authors.data || []).map((a) => [a.id, a.full_name]));
  const byCase = Object.fromEntries((cases.data || []).map((c) => [c.id, c]));
  const caseFilter = 'patient_id.eq.' + id + (caseIds.length ? ',case_id.in.(' + caseIds.join(',') + ')' : '');
  const timeline = useLoad(() => {
    if (!cases.data) return null;
    let query = db.from('interactions').select('id,case_id,channel,direction,actor_label,summary,body,evidence,call_id,occurred_at').or(caseFilter);
    if (provider) query = query.neq('channel', 'phone').is('call_id', null);
    return q(query.order('occurred_at', { ascending: false }));
  }, [id, caseIds.join(','), !!cases.data, provider], ['interactions']);
  const complaints = useLoad(() => provider ? [] : cases.data ? q(db.from('complaints').select('id,case_id,ref_no,category,severity,description,status,opened_at,resolution').or(caseFilter).order('opened_at', { ascending: false })) : null,
    [id, caseIds.join(','), !!cases.data, provider], ['complaints']);
  const items = useLoad(() => !cases.data ? null : caseIds.length ? q(db.from('case_items').select('id,case_id,service_name,service_start_on,service_end_on,excluded').in('case_id', caseIds)) : [],
    [id, caseIds.join(','), !!cases.data], ['case_items']);
  const stages = useLoad(() => !cases.data ? null : caseIds.length ? q(db.from('case_stage_history').select('id,case_id,from_stage,to_stage,changed_at,note').in('case_id', caseIds)) : [],
    [id, caseIds.join(','), !!cases.data], ['case_stage_history']);
  const pays = useLoad(() => !cases.data ? null : caseIds.length ? q(db.from('payments').select('id,case_id,amount,mode,receipt_no,collected_at,reconciled,exception').in('case_id', caseIds).order('collected_at', { ascending: false })) : [],
    [id, caseIds.join(','), !!cases.data], ['payments']);
  const ai = useLoad(() => provider ? null : aiStatus().catch(() => null), [provider]);
  const summarise = async (callId) => { setSummarising(callId); await run(() => summariseCall(callId), 'AI summary ready'); setSummarising(null); calls.reload(); };
  const history = useMemo(() => patientHistory({ cases: cases.data || [], assessments: assessments.data || [], interactions: timeline.data || [], calls: calls.data || [], payments: pays.data || [], complaints: complaints.data || [], stages: stages.data || [] }, provider),
    [cases.data, assessments.data, timeline.data, calls.data, pays.data, complaints.data, stages.data, provider]);
  const sources = [cases, assessments, authors, timeline, calls, pays, complaints, stages];
  const loading = sources.some((s) => s.loading || (!s.data && !s.error)) && !cases.error;
  // AI configuration can be absent, and provider logins deliberately never load it.
  const current = currentPatientCase(cases.data || []);
  const latestAssessment = assessments.data?.[0];
  const latestNotes = [...(cases.data || [])].filter((c) => c.clinical_notes?.trim()).sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at))[0];
  const activeServices = activePatientServices(items.data || [], cases.data || []);
  const p = pat.data;
  const aiCall = (calls.data || []).find((c) => c.ai_summary);
  const openCase = (cid) => nav('/cases/' + cid);
  const caseLink = (cid) => cid && <a href={'/cases/' + cid} className="mono" onClick={(e) => { e.preventDefault(); openCase(cid); }}>{byCase[cid]?.case_no || 'Case'}</a>;
  const stamp = (d) => d ? dateLong(d) + ' · ' + time(d) + ' IST' : '–';
  const visible = history.filter((e) => filter === 'all' || e.type === filter || (filter === 'cases' && e.type === 'stages'));

  if (pat.loading) return <><Skeleton height={44} /><div className="pd-layout mt-16"><Panel><Skeleton lines={10} /></Panel><Panel><TableSkeleton rows={8} cols={2} /></Panel></div></>;
  if (!p) return <><PageHead title="Patient" /><ErrorNote error={pat.error} /><Empty title="Patient not found">The record may be outside your access. <a href={patientList}>Back to {provider ? 'leads' : 'patients'}</a></Empty></>;

  return <>
    <div className="row small muted mb-8 no-print"><a href={patientList} onClick={(e) => { e.preventDefault(); nav(patientList); }}>{provider ? 'Provider leads' : 'Patients'}</a><Icon name="chevron" size={12} /><span className="mono">{p.mrn}</span></div>
    <PageHead title={p.full_name} sub={<><span className="mono">{p.mrn || '–'}</span> · {p.age ?? '–'} y · {GENDER[p.gender] || '–'} · patient since {dateLong(p.created_at)}</>}>
      {isOps && <Button kind="call" icon="phone" onClick={() => run(async () => { const r = await doDial({ patient_id: id }, p.mobile || p.alt_mobile); toast(r?.mobile ? 'Opening your phone dialer' : 'Dialling through MyOperator · your phone rings first'); })} disabled={busy}>Call</Button>}
      {!provider && <Button icon="chat" onClick={() => nav('/whatsapp?patient=' + id)}>WhatsApp chat</Button>}
      {isOps && <Button icon="plus" onClick={() => nav('/console?new=1')}>New enquiry</Button>}
      {isOps && <Button icon="edit" onClick={() => setEdit(true)}>Edit details</Button>}
    </PageHead>
    <div className="pd-layout">
      <div className="col gap-12 pd-summary">
        <Panel title="Patient details">
          <ErrorNote error={pat.error} />
          <dl className="kv">
            <dt>Mobile</dt><dd className="mono">{dash(p.mobile)}</dd>
            <dt>Alt. mobile</dt><dd className="mono">{dash(p.alt_mobile)}</dd>
            <dt>Email</dt><dd>{dash(p.email)}</dd>
            <dt>Address</dt><dd>{dash(p.address)}</dd>
            <dt>Landmark</dt><dd>{dash(p.landmark)}</dd>
            <dt>Locality</dt><dd>{dash(p.locality)}</dd>
            <dt>Pincode</dt><dd className="mono">{dash(p.pincode)}</dd>
            <dt>Zone</dt><dd>{dash(p.zone_name)}</dd>
            <dt>City</dt><dd>{dash(p.city)}</dd>
            <dt>Cases</dt><dd>{cases.loading ? <Skeleton height={16} /> : num(cases.data?.length)}</dd>
            <dt>Lifetime value</dt><dd className="mono">{inr(p.lifetime_value)}</dd>
          </dl>
          {p.tags?.length > 0 && <div className="row wrap mt-12">{p.tags.map((t) => <Badge key={t} kind="outline">{t}</Badge>)}</div>}
        </Panel>
        <Panel title="Latest diagnosis and clinical notes">
          <ErrorNote error={assessments.error || authors.error || cases.error} />
          {assessments.loading || cases.loading ? <Skeleton lines={4} /> : <>
            {latestAssessment ? <><div className="small strong">{diagnosisSummary(latestAssessment.diagnosis) || 'Diagnosis not recorded'}</div><div className="tiny muted mt-4">{stamp(latestAssessment.created_at)} · {authorName[latestAssessment.created_by] || 'Staff'} · {caseLink(latestAssessment.case_id)}</div>{latestAssessment.diagnosis?.notes && <div className="small pd-text mt-8">{latestAssessment.diagnosis.notes}</div>}</> : <Empty title="No assessment available" />}
            {latestNotes ? <><div className="upper mt-12">Clinical notes · {caseLink(latestNotes.id)}</div><div className="small pd-text mt-4">{latestNotes.clinical_notes}</div></> : <div className="small muted mt-8">No clinical notes recorded.</div>}
          </>}
        </Panel>
        <Panel title="Current case">
          <ErrorNote error={cases.error} />
          {cases.loading ? <Skeleton lines={5} /> : current ? <>
            <div className="row wrap mb-8">{caseLink(current.id)}<StageBadge stage={current.stage} /><SlaBadge state={current.sla_state} /></div>
            <dl className="kv"><dt>investigator</dt><dd>{current.investigator_name || 'Unassigned'}</dd><dt>Owner</dt><dd>{current.owner_name || current.owner_code || 'Unassigned'}</dd><dt>Opened</dt><dd>{stamp(current.created_at)}</dd><dt>Amount due</dt><dd className="mono strong">{inr(current.amount_due)}</dd></dl>
            {(cases.data || []).filter((c) => c.id !== current.id && !['closed', 'cancelled'].includes(c.stage)).map((c) => <div key={c.id} className="small mt-8">Also open: {caseLink(c.id)} · <StageBadge stage={c.stage} /> · Due {inr(c.amount_due)}</div>)}
            
            {can('investigator', 'supervisor', 'medical_desk') && (
              <div className="mt-16">
                <div className="upper mb-8">Patient clinical assessment</div>
                <PatientAssessment
                  caseId={current.id}
                  patientId={id}
                  caseData={current}
                  assessmentsData={assessments.data}
                  onSaved={() => { assessments.reload(); pat.reload(); }}
                />
              </div>
            )}
          </> : <Empty title="No open case" />}
        </Panel>
        <Panel title="Active services">
          <ErrorNote error={items.error || cases.error} />
          {items.loading || cases.loading || (!items.data && !items.error && !cases.error) ? <Skeleton lines={5} /> : activeServices.length ? activeServices.map((i) => <div key={i.id} className="pd-service">
            <div className="small strong">{i.service_name}</div><div className="tiny muted mt-4">{caseLink(i.case_id)}</div>
            <dl className="kv small mt-8"><dt>Start</dt><dd>{dayLong(i.service_start_on)}</dd><dt>End</dt><dd>{dayLong(i.service_end_on)}</dd><dt>Renewal</dt><dd>{dayLong(renewalDay(i.service_end_on))}</dd></dl>
          </div>) : <Empty title="No active services" />}
        </Panel>
        <Panel title="Consent log">
          <dl className="kv"><dt>Verbal</dt><dd>{p.consent_verbal_at ? stamp(p.consent_verbal_at) : 'Not recorded'}</dd><dt>Digital</dt><dd>{p.consent_digital_at ? stamp(p.consent_digital_at) : 'Not recorded'}</dd></dl>
          {isOps && <Button size="sm" className="mt-12" onClick={() => run(() => rpc('record_consent', { p_patient: id, p_kind: 'verbal', p_call: aiCall?.id || null }), 'Verbal consent recorded').then(pat.reload)} disabled={busy}>Record verbal consent</Button>}
        </Panel>
      </div>
      <div className="col gap-12 pd-history">
        <Panel title="History" sub="Newest first · all dates and times in IST">
          <div className="row wrap pd-filters" role="group" aria-label="History filters">{FILTERS.filter(([key]) => !provider || key !== 'calls').map(([key, label]) => <button type="button" key={key} className={'pill-filter ' + (filter === key ? 'on' : '')} aria-pressed={filter === key} onClick={() => setFilter(key)}>{label}</button>)}</div>
          {sources.filter((s) => s.error).map((s, i) => <ErrorNote key={i} error={s.error} />)}
          {loading ? <TableSkeleton rows={8} cols={2} /> : !visible.length ? <Empty title={filter === 'observations' ? 'No observations recorded' : 'No history in this filter'} /> : <ol className="pd-events">{visible.map((e) => <li key={e.key} className="pd-event" data-history-type={e.type}>
            <div className="tiny muted mono mb-8">{stamp(e.at)}</div>
            <div className="row wrap small mb-8"><Badge kind="outline">{e.type === 'stages' ? 'Stage change' : e.type === 'interactions' ? CHANNEL_LABEL[e.row.channel] || e.row.channel : FILTERS.find(([key]) => key === e.type)?.[1]}</Badge>{caseLink(e.caseId)}</div>
            <HistoryEntry event={e} authorName={authorName} ai={ai.data} canRun={can(...SUMMARY_ROLES)} summarising={summarising} onSummarise={summarise} />
          </li>)}</ol>}
        </Panel>
        {!provider && <details className="panel" onToggle={(e) => setFeedbackOpen(e.currentTarget.open)}><summary className="pd-feedback">Customer feedback</summary>{feedbackOpen && <><FeedbackHistory patientId={id} /><FeedbackRequests patientId={id} /></>}</details>}
      </div>
    </div>
    {edit && <EditPatient p={p} onClose={() => setEdit(false)} onSaved={() => { setEdit(false); pat.reload(); }} />}
  </>;
}

function HistoryEntry({ event: { type, row: r }, authorName, ai, canRun, summarising, onSummarise }) {
  if (type === 'cases') return <><div className="row wrap"><StageBadge stage={r.stage} /><span className="small">{r.service_names || r.services_requested || 'No services recorded'}</span></div><div className="small muted mt-8">investigator: {r.investigator_name || 'Unassigned'} · Owner: {r.owner_name || r.owner_code || 'Unassigned'}</div><div className="tiny muted mt-4">Start {dayLong(r.requested_service_start_on)} · End {dayLong(r.requested_service_end_on)}{r.closed_at && ' · Closed ' + dateLong(r.closed_at)}</div></>;
  if (type === 'assessments') return <><div className="small strong">{diagnosisSummary(r.diagnosis) || 'Diagnosis not recorded'}</div><div className="tiny muted mt-4">Assessed by {authorName[r.created_by] || 'Staff'}</div>{r.diagnosis?.notes && <div className="small pd-text mt-8">{r.diagnosis.notes}</div>}</>;
  if (type === 'stages') return <><div className="small strong">{STAGE_LABEL[r.from_stage] || 'Created'} → {STAGE_LABEL[r.to_stage] || r.to_stage}</div>{r.note && <div className="small pd-text mt-4">{r.note}</div>}</>;
  if (type === 'payments') return <><div className="row wrap"><span className="mono strong">{inr(r.amount)}</span><span className="small">{PAY_MODE[r.mode] || r.mode}</span><Badge kind={r.exception ? 'danger' : r.reconciled ? 'ok' : 'warn'}>{r.exception ? 'Exception' : r.reconciled ? 'Reconciled' : 'Pending reconciliation'}</Badge></div>{r.receipt_no && <div className="tiny mono muted mt-4">Receipt {r.receipt_no}</div>}</>;
  if (type === 'complaints') return <><div className="row wrap small"><strong>{r.ref_no || 'Complaint'}</strong><Badge kind={r.status === 'resolved' || r.status === 'closed' ? 'ok' : 'warn'}>{r.status}</Badge><span>{r.category} · {r.severity}</span></div><div className="small pd-text mt-8">{r.description}</div>{r.resolution && <div className="small pd-text mt-8">Resolution: {r.resolution}</div>}</>;
  if (type === 'calls' && r.started_at) return <><div className="row wrap small"><strong>{r.direction === 'inbound' ? 'Inbound' : 'Outbound'}</strong><Badge>{r.status}</Badge><span>{dur(r.talk_seconds)} talk time{r.agent_label ? ' · ' + r.agent_label : ''}</span></div>{r.ai_summary && <div className="small pd-text mt-8"><AiTag /> {r.ai_summary}</div>}<AiCallState call={r} enabled={ai?.enabled} canRun={canRun} busy={summarising === r.id} onRun={onSummarise} />{r.disposition && <div className="tiny muted mt-4">Outcome: {outcomeLabel(r.disposition)}</div>}</>;
  return <><div className="small strong">{r.summary}</div><div className="tiny muted mt-4">{r.actor_label}{r.direction !== 'internal' && ' · ' + r.direction}{r.evidence && ' · ' + r.evidence}</div>{r.body && <div className="small pd-text mt-8">{r.body}</div>}</>;
}

function EditPatient({ p, onClose, onSaved }) {
  const { profile } = useAuth();
  const masked = profile.role === 'agent';
  const [f, setF] = useState({
    full_name: p.full_name || '', age: p.age ?? '', gender: p.gender || '', email: p.email || '', alt_mobile: p.alt_mobile || '',
    address: p.address || '', landmark: p.landmark || '', locality: p.locality || '', pincode: p.pincode || '',
  });
  const [run, busy] = useAction();
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const pinOk = !f.pincode || /^\d{6}$/.test(f.pincode.trim());
  const save = () => run(async () => {
    const patch = {
      full_name: f.full_name.trim(), age: f.age === '' ? null : Number(f.age), gender: f.gender || null, email: f.email.trim() || null,
      address: f.address.trim() || null, landmark: f.landmark.trim() || null, locality: f.locality.trim() || null, pincode: f.pincode.trim() || null,
    };
    // never write back a masked number
    if (!masked && f.alt_mobile !== (p.alt_mobile || '')) patch.alt_mobile = f.alt_mobile.trim() || null;
    await q(db.from('patients').update(patch).eq('id', p.id));
    onSaved();
  }, 'Patient updated · change logged in the audit trail');
  return (
    <Modal title="Edit patient details" onClose={onClose} footer={<>
      <Button onClick={onClose}>Cancel</Button>
      <Button kind="primary" onClick={save} disabled={busy || !f.full_name.trim() || !pinOk}>Save changes</Button>
    </>}>
      <div className="form-grid">
        <Field label="Full name" className="span2"><Input value={f.full_name} onChange={set('full_name')} /></Field>
        <Field label="Age"><Input type="number" min="0" max="130" value={f.age} onChange={set('age')} /></Field>
        <Field label="Gender"><Select value={f.gender} onChange={set('gender')} placeholder="–" options={[['M', 'Male'], ['F', 'Female'], ['O', 'Other']]} /></Field>
        <Field label="Email"><Input type="email" value={f.email} onChange={set('email')} /></Field>
        <Field label="Alternate mobile" hint={masked ? 'masked for agents' : '10 digits'}><Input value={f.alt_mobile} onChange={set('alt_mobile')} disabled={masked} className="mono" /></Field>
        <Field label="Address" className="span2"><Input value={f.address} onChange={set('address')} placeholder="Flat, building, street" /></Field>
        <Field label="Landmark"><Input value={f.landmark} onChange={set('landmark')} /></Field>
        <Field label="Locality"><Input value={f.locality} onChange={set('locality')} /></Field>
        <Field label="Pincode" hint={pinOk ? 'sets the zone' : '6 digits'}><Input value={f.pincode} onChange={set('pincode')} className="mono" inputMode="numeric" maxLength={6} /></Field>
      </div>
      <div className="tiny faint mt-12">The primary mobile identifies the patient and is not edited here. Every field edit is recorded with old and new values.</div>
    </Modal>
  );
}
