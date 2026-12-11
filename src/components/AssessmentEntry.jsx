// AssessmentEntry.jsx – one patient_assessments row, shared by the case and patient History screens.
// Rows come from the bedside form (save_patient_assessment: diagnosis + exam) or from a completed
// coordinator review (diagnosis.source = 'coordinator_review': assessment, review_note, outcome).
import { Badge } from './ui.jsx';
import { diagnosisSummary } from '../lib/patient-history.js';

const LEVEL = { alert: 'Alert', drowsy: 'Drowsy', unresponsive: 'Unresponsive' };
const LINE = { catheter: 'Catheter', ryles_tube: "Ryle's tube", tracheostomy: 'Tracheostomy', iv_line: 'IV line', oxygen: 'Oxygen' };

function vitals(ex = {}) {
  const v = [];
  if (ex.bp_sys || ex.bp_dia) v.push(`BP ${ex.bp_sys ?? '?'}/${ex.bp_dia ?? '?'} mmHg`);
  if (ex.pulse) v.push(`Pulse ${ex.pulse} bpm`);
  if (ex.spo2) v.push(`SpO2 ${ex.spo2}%`);
  if (ex.temp_f) v.push(`Temp ${ex.temp_f} F`);
  if (ex.resp_rate) v.push(`RR ${ex.resp_rate}/min`);
  if (ex.sugar) v.push(`Sugar ${ex.sugar} mg/dL`);
  if (ex.consciousness) v.push(LEVEL[ex.consciousness] || ex.consciousness);
  if (ex.mobility) v.push(`Mobility: ${ex.mobility}`);
  if (ex.pressure_sores) v.push(`Pressure sores: ${ex.pressure_sores}`);
  if (Array.isArray(ex.lines) && ex.lines.length) v.push(`Lines: ${ex.lines.map((l) => LINE[l] || l).join(', ')}`);
  return v;
}

export const isReviewAssessment = (r) => r?.diagnosis?.source === 'coordinator_review';

export function assessmentTitle(r) {
  if (isReviewAssessment(r)) return 'Coordinator review';
  return r?.diagnosis?.primary || diagnosisSummary(r?.diagnosis) || (vitals(r?.exam).length ? 'Bedside assessment' : 'Diagnosis not recorded');
}

export default function AssessmentEntry({ r, author, extra = null }) {
  const d = r.diagnosis || {};
  const review = isReviewAssessment(r);
  // with a primary diagnosis as the title, each secondary add-on goes on its own line under it
  const addons = !review && d.primary ? [d.secondary].flat().filter(Boolean) : [];
  const v = vitals(r.exam || {});
  return <>
    <div className="row wrap">
      <span className="small strong">{assessmentTitle(r)}</span>
      {review && d.outcome && <Badge kind={d.outcome === 'recheck_with_patient' ? 'warn' : 'ok'}>{d.outcome === 'recheck_with_patient' ? 'Check with patient again' : 'Confirmed, provide service'}</Badge>}
    </div>
    <div className="tiny muted mt-4">Assessed by {author || 'Staff'}{extra}</div>
    {review && d.assessment && <div className="small pd-text mt-8"><span className="muted">Assessment & diagnosis: </span>{d.assessment}</div>}
    {review && d.review_note && <div className="small pd-text mt-4"><span className="muted">Clinical notes: </span>{d.review_note}</div>}
    {addons.map((a, i) => <div key={i} className="small pd-text mt-4"><span className="muted">Assessment addon: </span>{a}</div>)}
    {!review && d.primary && [d.comorbidities].flat().filter(Boolean).length > 0 && <div className="small mt-4"><span className="muted">Co-morbidities: </span>{[d.comorbidities].flat().filter(Boolean).join(', ')}</div>}
    {!review && d.notes && <div className="small pd-text mt-8">{d.notes}</div>}
    {v.length > 0 && <div className="small mt-8">{v.join(' · ')}</div>}
    {r.exam?.pressure_sore_note && <div className="small pd-text mt-4">{r.exam.pressure_sore_note}</div>}
    {r.exam?.notes && <div className="small pd-text mt-4">{r.exam.notes}</div>}
  </>;
}
