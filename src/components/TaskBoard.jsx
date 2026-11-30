// Task board: single screen showing the user's assigned task stage.
// Role determines which task they see. "Move to" offers only the NEXT workflow step(s).
// Access enforced by can_see_case() RLS (only roles allowed for this task stage see the case).
import { useState, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { db, q, rpc } from '../lib/db.js';
import { useLoad } from '../lib/hooks.js';
import { useAuth } from '../lib/auth.jsx';
import { dateTime, STAGE_LABEL, ROLE_LABEL } from '../lib/fmt.js';
import { PageHead, Panel, Button, Badge, StageBadge, Skeleton, Empty, ErrorNote, Select, useToast } from '../components/ui.jsx';
import Icon from '../components/icons.jsx';

const COLS = 'id,case_no,patient_name,patient_age,patient_gender,service_names,services_requested,stage,priority,zone_name,sla_state,next_sla_due,total,owner_code,owner_name,investigator_name,intake_agent_name,created_at,source_channel,referral_subtype,quote_status,payment_status,open_escalations,open_complaints,branch';

// Workflow: agent_task → investigator_task → {bmm_task, doctor_task, field_task}
const WORKFLOW = {
  agent_task: ['investigator_task'],
  investigator_task: ['bmm_task', 'doctor_task', 'field_task'],
  bmm_task: [],
  doctor_task: [],
  field_task: [],
};

// Role -> their assigned task
const ROLE_TASK = {
  agent: 'agent_task',
  telecaller: 'agent_task',
  investigator: 'investigator_task',
  supervisor: 'investigator_task',  // supervisors can act as investigators
  medical_desk: null,
  client_manager: null,
  client_clinical: null,
  admin: null,
  provider: null,
  field_staff: 'field_task',
  phlebotomist: 'field_task',
  nurse: 'field_task',
  physiotherapist: 'field_task',
  icu_nurse: 'field_task',
  eldercare_attendant: 'field_task',
  delivery_executive: 'field_task',
  doctor: 'doctor_task',
  ward_doctor: null,
};

export default function TaskBoard() {
  const nav = useNavigate();
  const toast = useToast();
  const { profile } = useAuth();
  const [setTaskBusy, setSetTaskBusy] = useState(null);

  const myTask = useMemo(() => {
    if (!profile) return 'agent_task';
    return ROLE_TASK[profile.role] || 'agent_task';
  }, [profile?.role]);

  const nextTasks = WORKFLOW[myTask] || [];

  const list = useLoad(async () => {
    const rows = await q(db.from('v_cases').select(COLS).eq('stage', myTask).order('created_at', { ascending: false }).limit(200));
    return { rows };
  }, [myTask], ['cases', 'v_cases']);

  const rows = list.data?.rows || [];
  const stageLabel = STAGE_LABEL[myTask] || myTask;

  const changeTask = (id, toTask) => async () => {
    setSetTaskBusy(id);
    try {
      await rpc('set_case_task', { p_case: id, p_task: toTask, p_note: `Moved to ${STAGE_LABEL[toTask] || toTask} from ${stageLabel}` });
      toast.ok(`Case moved to ${STAGE_LABEL[toTask] || toTask}`);
      list.reload();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSetTaskBusy(null);
    }
  };

  if (list.error) return <ErrorNote error={list.error} />;
  if (list.loading) return <Skeleton lines={6} />;
  if (!rows.length) return <Empty title={`No cases in ${stageLabel}`} />;

  return (
    <>
      <PageHead title={stageLabel} sub={rows.length + ' case' + (rows.length !== 1 ? 's' : '') + ' · newest first'} />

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
                    {nextTasks.length > 0 && (
                      <Select value="" onChange={changeTask(r.id, null)} placeholder="→" aria-label={`Move case ${r.case_no} to next task`}
                        options={nextTasks.map((t) => [t, STAGE_LABEL[t] || t])}
                        disabled={setTaskBusy === r.id} />
                    )}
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