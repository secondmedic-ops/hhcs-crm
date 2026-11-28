import { test, expect } from 'vitest';
import { activePatientServices, currentPatientCase, diagnosisSummary, patientHistory, renewalDay } from '../../src/lib/patient-history.js';

test('patient history merges case sources newest first and never includes provider calls', () => {
  const data = {
    cases: [{ id: 'case-old', stage: 'closed', created_at: '2026-01-01' }, { id: 'case-new', stage: 'deployment', created_at: '2026-11-01' }],
    assessments: [{ id: 'assessment', case_id: 'case-new', created_at: '2026-11-20' }],
    calls: [{ id: 'call', case_id: 'case-old', started_at: '2026-11-21' }],
    interactions: [
      { id: 'duplicate-call', call_id: 'call', channel: 'phone', occurred_at: '2026-11-21' },
      { id: 'old-phone', channel: 'phone', occurred_at: '2026-11-22' },
      { id: 'call-note', call_id: 'call', channel: 'note', occurred_at: '2026-11-21' },
      { id: 'note', channel: 'note', occurred_at: '2026-11-23' },
    ],
    stages: [{ id: 1, case_id: 'case-new', changed_at: '2026-11-24' }],
    payments: [{ id: 'payment', case_id: 'case-old', collected_at: '2026-11-25' }],
    complaints: [{ id: 'complaint', case_id: 'case-new', opened_at: '2026-11-26' }],
  };
  const history = patientHistory(data);
  expect(history.map((e) => e.type)).toEqual(['complaints', 'payments', 'stages', 'interactions', 'calls', 'calls', 'interactions', 'assessments', 'cases', 'cases']);
  expect(history.filter((e) => e.row.call_id).map((e) => e.row.id)).toEqual(['call-note']);
  expect(patientHistory(data, true).some((e) => e.type === 'calls' || e.row.call_id)).toBe(false);
  expect(currentPatientCase(data.cases)?.id).toBe('case-new');
  expect(currentPatientCase([data.cases[0]])).toBeUndefined();
});

test('summary uses inclusive service dates and supports stored diagnosis formats', () => {
  const cases = [{ id: 'live', stage: 'deployment' }, { id: 'closed', stage: 'closed' }, { id: 'quote', stage: 'pricing' }];
  const items = [
    { id: 'current', case_id: 'live', service_end_on: '2026-11-28' },
    { id: 'expired', case_id: 'live', service_end_on: '2026-11-27' },
    { id: 'dropped', case_id: 'live', excluded: true },
    { id: 'closed', case_id: 'closed' },
    { id: 'unbooked', case_id: 'quote' },
    { id: 'ongoing', case_id: 'live' },
  ];
  expect(activePatientServices(items, cases, '2026-11-28').map((i) => i.id)).toEqual(['current', 'ongoing']);
  expect(renewalDay('2026-12-31')).toBe('2027-01-01');
  expect(renewalDay(new Date('2026-02-28'))).toBe('2026-03-01');
  expect(renewalDay(null)).toBeNull();
  expect(diagnosisSummary({ primary: 'Sample condition', secondary: ['Finding A'], comorbidities: ['Finding B'] })).toBe('Sample condition · Finding A · Co-morbidities: Finding B');
  expect(diagnosisSummary({ comorbidities: 'Finding C' })).toBe('Co-morbidities: Finding C');
});
