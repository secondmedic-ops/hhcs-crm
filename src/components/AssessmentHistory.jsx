// AssessmentHistory.jsx – bedside assessments and coordinator reviews on a case, newest first.
// `assessments` is a useLoad object over patient_assessments (CaseDetail loads it).
// AssessmentHistoryList is the bare list (inside the PatientAssessment form, above Save);
// the default export wraps it in a Panel (case screen, when the form is not shown).
import { db, q } from '../lib/db.js';
import { useLoad } from '../lib/hooks.js';
import { dateTime } from '../lib/fmt.js';
import { Panel, Badge, Empty, Skeleton, ErrorNote } from './ui.jsx';
import AssessmentEntry from './AssessmentEntry.jsx';

export function AssessmentHistoryList({ assessments }) {
  const rows = assessments?.data || [];
  const ids = [...new Set(rows.map((a) => a.created_by))];
  const authors = useLoad(() => ids.length ? q(db.from('profiles').select('id,full_name').in('id', ids)) : [], [ids.join(',')], ['profiles']);
  const name = Object.fromEntries((authors.data || []).map((a) => [a.id, a.full_name]));
  return <>
    <ErrorNote error={assessments?.error} />
    {assessments?.loading && !assessments?.data ? <Skeleton lines={3} />
      : rows.length === 0 ? <Empty title="No assessment recorded yet" />
        : <div className="col gap-12">{rows.map((r) => (
          <div key={r.id}>
            <AssessmentEntry r={r} author={name[r.created_by]} extra={<> · {dateTime(r.created_at)}</>} />
          </div>
        ))}</div>}
  </>;
}

export default function AssessmentHistory({ assessments }) {
  const rows = assessments?.data || [];
  return (
    <Panel title="Assessment history" sub="Bedside assessments and coordinator reviews on this case, newest first"
      actions={rows.length > 0 && <Badge>{rows.length}</Badge>}>
      <AssessmentHistoryList assessments={assessments} />
    </Panel>
  );
}
