// Task board: one screen per task stage. Same UI for all tasks, filtered by `task` prop.
// Access is enforced by can_see_case() RLS (only roles allowed for this task stage see the case).
import { useState, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { db, q, rpc } from '../lib/db.js';
import { useLoad } from '../lib/hooks.js';
import { useAuth } from '../lib/auth.jsx';
import { dateTime, STAGE_LABEL, ROLE_LABEL } from '../lib/fmt.js';
import { PageHead, Panel, Button, Badge, StageBadge, Skeleton, Empty, ErrorNote, Select, useToast } from '../components/ui.jsx';
import Icon from '../components/icons.jsx';

const COLS = 'id,case_no,patient_name,patient_age,patient_gender,service_names,services_requested,stage,priority,zone_name,sla_state,next_sla_due,total,owner_code,owner_name,investigator_name,intake_agent_name,created_at,source_channel,referral_subtype,quote_status,payment_status,open_escalations,open_complaints,branch';

const TASK_STAGES = [
  ['agent_task', 'Agent Task'],
  ['investigator_task', 'Investigator Task'],
  ['bmm_task', 'BMM Task'],
  ['doctor_task', 'Doctor Task'],
  ['field_task', 'Field Task'],
];

export default function TaskBoard({ task }) {
  const nav = useNavigate();
  const toast = useToast();
  const { profile, can } = useAuth();
  const [setTaskBusy, setSetTaskBusy] = useState(null);

  const list = useLoad(async () => {
    const rows = await q(db.from('v_cases').select(COLS).eq('stage', task).order('created_at', { ascending: false }).limit(200));
    return { rows };
  }, [task], ['cases', 'v_cases']);

  const rows = list.data?.rows || [];
  const stageLabel = STAGE_LABEL[task] || task;

  const changeTask = (id, toTask) => async () => {
    setTaskBusy(id);
    try {
      await rpc('set_case_task', { p_case: id, p_task: toTask, p_note: `Moved to ${STAGE_LABEL[toTask] || toTask} from ${stageLabel}` });
      toast.ok(`Case moved to ${STAGE_LABEL[toTask] || toTask}`);
      list.reload();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setTaskBusy(null);
    }
  };

  const canChange = (row) => {
    // the user's role must be allowed to see the target task stage
    return true; // the RPC enforces this server-side; the UI offers all targets
  };

  if (list.error) return <ErrorNote error={list.error} />;
  if (list.loading) return <Skeleton lines={6} />;
  if (!rows.length) return <Empty title={`No cases in ${stageLabel}`} />;

  return (
    <>
      <PageHead title={stageLabel} sub={rows.length + ' case' + (rows.length !== 1 ? 's' : '') + ' · newest first'}>
        <Select value="" onChange={(e) => {
          const t = e.target.value;
          if (t && t !== task) nav(`/task/${t}`);
        }} placeholder="Switch task board" aria-label="Switch task board"
          options={TASK_STAGES.filter(([t]) => t !== task).map(([t, l]) => [t, l])} />
      </PageHead>

      <Panel title="Cases" actions={[]}>
        <table className="table">
          <thead>
            <tr>
              <th>Case</th><th>Patient</th><th>Services</th><th>Stage</th><th>Priority</th><th>Zone</th><th>Owner</th><th>Created</th><th>Move to</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const ageGender = [r.patient_age, r.patient_gender].filter((x) => x != null && x !== '').join('/');
              return (
                <tr key={r.id}>
                  <td><a className="link" onClick={() => nav(`/cases/${r.id}`)}>{r.case_no}</a></td>
                  <td>{r.patient_name}{ageGender ? ` · ${ageGender}` : ''}</td>
                  <td>{r.service_names || r.services_requested || '–'}</td>
                  <td><StageBadge stage={r.stage} /></td>
                  <td><Badge kind={r.priority === 'urgent' ? 'danger' : ''}>{r.priority}</Badge></td>
                  <td>{r.zone_name || '–'}</td>
                  <td>{r.owner_code || r.owner_name || '–'}</td>
                  <td>{r.created_at ? dateTime(r.created_at) : '–'}</td>
                  <td>
                    <Select value="" onChange={changeTask(r.id, null)} placeholder="→" aria-label={`Move case ${r.case_no} to task`}
                      options={TASK_STAGES.filter(([t]) => t !== r.stage && t !== 'closed' && t !== 'cancelled').map(([t, l]) => [t, l])}
                      disabled={setTaskBusy === r.id} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Panel>
    </>
  );
}
