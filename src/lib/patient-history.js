import { dayStr, istDateStr } from './fmt.js';

export const currentPatientCase = (cases) => cases.find((c) => !['closed', 'cancelled'].includes(c.stage));

export function diagnosisSummary(d) {
  if (!d) return '';
  const list = (v) => Array.isArray(v) ? v.filter(Boolean).join(', ') : v;
  return [d.primary, list(d.secondary), list(d.comorbidities) && `Co-morbidities: ${list(d.comorbidities)}`].filter(Boolean).join(' · ');
}

export function activePatientServices(items, cases, today = istDateStr()) {
  const booked = new Set(cases.filter((c) => !['enquiry', 'pricing', 'closed', 'cancelled'].includes(c.stage)).map((c) => c.id));
  return items.filter((i) => booked.has(i.case_id) && !i.excluded && (!i.service_end_on || dayStr(i.service_end_on) >= today));
}

// Service end dates are inclusive; a continuation starts on the following calendar day.
export const renewalDay = (end) => end ? new Date(Date.parse(dayStr(end)) + 86400e3).toISOString().slice(0, 10) : null;

export function patientHistory({ cases = [], assessments = [], interactions = [], calls = [], payments = [], complaints = [], stages = [] }, provider = false) {
  const events = [];
  const add = (type, row, at, caseId = row.case_id) => events.push({ key: `${type}:${row.id}`, type, row, at, caseId });
  cases.forEach((r) => add('cases', r, r.created_at, r.id));
  assessments.forEach((r) => add('assessments', r, r.created_at));
  stages.forEach((r) => add('stages', r, r.changed_at));
  payments.forEach((r) => add('payments', r, r.collected_at));
  complaints.forEach((r) => add('complaints', r, r.opened_at));
  const callIds = new Set(calls.map((r) => r.id));
  if (!provider) calls.forEach((r) => add('calls', r, r.started_at));
  interactions.forEach((r) => {
    if (provider && (r.channel === 'phone' || r.call_id)) return;
    if (r.channel === 'phone' && r.call_id && callIds.has(r.call_id)) return;
    add(r.channel === 'phone' ? 'calls' : 'interactions', r, r.occurred_at);
  });
  return events.sort((a, b) => new Date(b.at) - new Date(a.at) || a.key.localeCompare(b.key));
}
