import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api.ts';
import { db, q, rpc } from '../lib/db.js';
import { useMode } from '../lib/ModeContext.jsx';
import { useAuth, roleAllows } from '../lib/auth.jsx';
import { useLoad } from '../lib/hooks.js';
import { dateTime, dayLong, toLocalInput, fromLocalInput } from '../lib/fmt.js';
import { pickupSummary } from '../lib/enquiry-items.js';
import { PageHead, Panel, Button, Badge, Modal, Field, Input, PhoneInput, Select, Textarea, Check, TableSkeleton, Empty, ErrorNote, useAction } from '../components/ui.jsx';
export const LABEL = { scheduled: 'Scheduled', dispatched: 'Dispatched', arrived: 'On site', delivered: 'Delivered', installed: 'Installed', active: 'Service active', completed: 'Completed', returned: 'Returned', cancelled: 'Cancelled' };
const NEXT = { staff: { scheduled: 'dispatched', dispatched: 'arrived', arrived: 'active', active: 'completed' }, equipment: { scheduled: 'dispatched', dispatched: 'delivered', delivered: 'installed', installed: 'active', active: 'completed', completed: 'returned' } };
export const ACTION = { dispatched: 'Dispatch / en route', arrived: 'Check in', delivered: 'Confirm delivery', installed: 'Confirm installation', active: 'Start service', completed: 'Complete service', returned: 'Confirm return', assign: 'Assign field staff', reschedule: 'Reschedule job', report_issue: 'Report a problem', resolve_issue: 'Resolve problem', cancelled: 'Cancel job' };
/** The next step a job can take (equipment without setup skips installation; a held rental goes straight to return). */
export const nextJobAction = (j) => (j.on_hold && j.resource_type==='equipment' && j.return_required && ['delivered','installed','active'].includes(j.status) ? 'returned'
  : j.resource_type==='equipment' && j.status==='delivered' && !j.setup_required ? (j.return_required ? 'active' : 'completed') : NEXT[j.resource_type]?.[j.status]);
export const jobDone = (j) => j.status==='returned' || j.status==='cancelled' || (j.status==='completed' && !j.return_required);
/** embedded: inside the BMM workspace (no page head); providerId: only that provider's leads and jobs. */
export default function ProviderFulfilment({ embedded = false, providerId = null } = {}) {
  const { profile } = useAuth();
  const { isDemo } = useMode();
  const [sp,setSp] = useSearchParams(), referral = sp.get('referral') || '';
 const [filter,setFilter] = useState('open'), [dialog,setDialog] = useState(null);
 const [run,busy] = useAction();
 const board = useLoad(() => rpc('provider_portal',{p_referral:referral || null}),[referral],['partner_deployments','provider_fulfilment_events','case_referrals','case_items','cases','profiles']);
 // live updates reload the board on every change; this is only a fallback for a dropped connection (free-plan query budget)
 useEffect(() => { const timer=setInterval(() => { if(document.visibilityState==='visible') board.reload(); },120000); return () => clearInterval(timer); },[referral]);
 const mine=(x) => !providerId || x.provider_id===providerId;
 const data=board.data || {}, leads=(data.leads || []).filter(mine), all=(data.jobs || []).filter(mine), staff=data.staff || [];
 const done=jobDone;
 const jobs=all.filter((j) => filter==='all' || (filter==='issues' ? j.issue_open : filter==='done' ? done(j) : !done(j)));
 const field=profile.role==='field_staff';
 const show=(job,action) => setDialog({job,action,eventId:crypto.randomUUID()});
 const finish=() => {setDialog(null);board.reload();};
 return <>
  {!embedded && <PageHead title={field ? 'My provider jobs' : 'Provider fulfilment'} sub="Field updates are shared live with Hinduja and SecondMedic. Each work order fulfils one agreed service unit." />}
  <ErrorNote error={board.error} />
  {field && !profile.provider_id && <LiveLocation jobs={all} />}
  <Panel title="Service plans" actions={<Button size="sm" onClick={board.reload}>Refresh</Button>}>
   <Field label="Provider lead"><Select value={referral} onChange={(e) => setSp(e.target.value ? {referral:e.target.value} : {})} placeholder="All visible leads" options={leads.map((r) => [r.id,r.case_no+' · '+r.provider_name])} /></Field>
   {board.loading ? <TableSkeleton rows={3} cols={4} /> : leads.length ? <div className="table-wrap"><table className="t compact">
    <thead><tr><th>Case / patient</th><th>Provider</th><th>Progress</th><th /></tr></thead><tbody>{leads.map((r) => <tr key={r.id}>
     <td><div className="mono small">{r.case_no}</div><div className="small">{r.patient_name}</div></td>
     <td className="small">{r.provider_name}<div><Badge>{r.status}</Badge>{r.on_hold && <Badge kind="warn">On hold</Badge>}</div></td>
     <td className="small">{r.completed} / {r.required} units completed</td>
     <td className="right">{r.can_manage && !r.on_hold && <>
      {r.status==='new' && roleAllows(['provider','supervisor','dispatcher'],profile.role) && <Button size="sm" disabled={busy} onClick={() => run(async () => {await rpc('accept_provider_lead',{p_id:r.id});board.reload();},'Lead accepted')}>Accept lead</Button>}
      {['accepted','scheduled','dispatched','in_progress'].includes(r.status) && <Button size="sm" onClick={() => setDialog({lead:r})}>Plan work order</Button>}
     </>}</td>
    </tr>)}</tbody></table></div> : <Empty title="No provider work assigned">{field ? 'Your provider manager assigns work orders to your login.' : 'Accept a provider lead, then plan its service units.'}</Empty>}
   <div className="tiny muted mt-8">Up to 100 recent visible leads. {data.job_count>500 ? 'Select a lead to narrow the first 500 jobs.' : ''}</div>
  </Panel>
  <Panel title={field ? 'My work orders' : 'Work orders'} actions={<Select value={filter} onChange={(e) => setFilter(e.target.value)} options={[['open','Open'],['issues','Problems'],['done','Completed / cancelled'],['all','All']]} />}>
   {board.loading ? <TableSkeleton rows={4} cols={4} /> : jobs.length ? <div className="col gap-12">{jobs.map((j) => {
    const next=nextJobAction(j);
    return <div key={j.id} className="panel" style={{padding:12}}>
     <div className="row between wrap gap-8"><strong>{j.service_name}</strong><div className="row gap-4"><Badge kind={done(j) ? 'ok' : 'info'}>{LABEL[j.status]}</Badge>{j.issue_open && <Badge kind="danger">Problem open</Badge>}{j.on_hold && <Badge kind="warn">On hold</Badge>}</div></div>
     <div className="small mt-8">{j.case_no} · {j.patient_name} · {j.provider_name}</div><div className="small muted">{j.address} {j.pincode}</div>
     <dl className="kv mt-8"><dt>Assigned person</dt><dd>{j.assigned_person_name || j.assigned_name || 'Not assigned'}{j.assigned_person_phone ? ` (${j.assigned_person_phone})` : ''}{j.assigned_person_role ? ` · ${j.assigned_person_role}` : ''}{j.assigned_person_start ? ` · starts ${j.assigned_person_start}` : ''}</dd><dt>Scheduled (IST)</dt><dd>{dateTime(j.scheduled_at)}{j.scheduled_end ? ' to '+dateTime(j.scheduled_end) : ''}</dd>
      {j.deliver_by && j.has_equipment && <><dt>Deliver by</dt><dd className={new Date(j.deliver_by) < new Date() ? 'danger-text' : new Date(j.deliver_by) < new Date(Date.now() + 2 * 3600000) ? 'warn-text' : ''}><strong>{dateTime(j.deliver_by)} IST</strong></dd></>}
      <dt>Unit</dt><dd>1 {j.unit || 'unit'} · {j.resource_type}{j.return_required ? ' · return required' : ''}</dd>
      {j.equipment_serial && <><dt>Serial</dt><dd>{j.equipment_serial}</dd></>}
      {j.assigned_confirmed_at && <><dt>Confirmed</dt><dd>{dateTime(j.assigned_confirmed_at)}</dd></>}
      {j.reached_patient_at && <><dt>Reached patient</dt><dd>{dateTime(j.reached_patient_at)}</dd></>}
      {j.arrived_at && !j.reached_patient_at && <><dt>Arrival</dt><dd>{dateTime(j.arrived_at)}</dd></>}
      {j.active_from && <><dt>Started</dt><dd>{dateTime(j.active_from)}</dd></>}
      {j.completed_at && <><dt>Completed</dt><dd>{dateTime(j.completed_at)}</dd></>}
      {j.confirmed_by && <><dt>Handover confirmed by</dt><dd>{j.confirmed_by}</dd></>}{j.return_confirmed_by && <><dt>Return confirmed by</dt><dd>{j.return_confirmed_by}</dd></>}
     </dl>
     {j.issue_note && <div className="small mt-8">{j.issue_open ? 'Problem: ' : 'Resolution: '}{j.issue_note}</div>}
     {j.note && <div className="small muted mt-8">{j.note}</div>}
     {(j.can_manage || field) && <div className="row wrap gap-8 mt-12">
      {j.can_manage && j.status==='scheduled' && !j.on_hold && <Button size="sm" onClick={() => show(j,'assign')}>Assign person</Button>}{j.can_manage && j.status==='scheduled' && !j.on_hold && <Button size='sm' onClick={() => show(j,'reschedule')}>Reschedule</Button>}
      {next && !j.issue_open && (!j.on_hold || next==='returned') && (j.status!=='completed' || j.return_required) && <Button size="sm" kind="primary" disabled={!j.assigned_staff_id && !(j.assigned_person_name && j.assigned_person_phone)} onClick={() => show(j,next)}>{ACTION[next]}</Button>}
      {!done(j) && !j.reached_patient_at && <Button size="sm" disabled={busy} onClick={() => run(async () => { await rpc('provider_mark_reached', { p_deployment: j.id }); board.reload(); }, 'Marked reached patient')}>Reached patient</Button>}
      {!done(j) && <Button size="sm" onClick={() => show(j,j.issue_open && j.can_manage ? 'resolve_issue' : 'report_issue')}>{j.issue_open && j.can_manage ? 'Resolve problem' : 'Report problem'}</Button>}
      {j.can_manage && !done(j) && (j.resource_type==='staff' || ['scheduled','dispatched'].includes(j.status)) && <Button size="sm" kind="ghost" onClick={() => show(j,'cancelled')}>Cancel / stop job</Button>}
     </div>}
    </div>;
   })}</div> : <Empty title="No work orders in this view" />}
  </Panel>
  <Panel title="Fulfilment history">{board.loading ? <TableSkeleton rows={3} cols={3} /> : (data.events || []).length ? <div className="table-wrap"><table className="t compact"><thead><tr><th>Time (IST)</th><th>Action / staff</th><th>Details</th></tr></thead><tbody>{data.events.map((e) => <tr key={e.id}>
   <td className="small nowrap">{dateTime(e.occurred_at)}</td><td className="small">{ACTION[e.action] || e.action}<div className="tiny muted">{e.actor_name}</div></td><td className="small">{e.from_status ? LABEL[e.from_status]+' → ' : ''}{LABEL[e.to_status]}{e.note && <div>{e.note}</div>}</td>
  </tr>)}</tbody></table></div> : <Empty title="No fulfilment events yet" />}</Panel>
  {dialog?.lead && <PlanForm lead={dialog.lead} staff={staff} onClose={() => setDialog(null)} onDone={finish} />}
  {dialog?.job && <JobAction {...dialog} staff={staff} onClose={() => setDialog(null)} onDone={finish} />}
 </>;
}
const UNDER_WAY=['dispatched','arrived','delivered','installed','active'];
/** Partner field staff: while the manager has switched live location on (profiles.location_sharing) and one of their
 *  jobs is under way, the latest GPS fix goes to the BMM team tracker once a minute (free-plan query budget). */
function LiveLocation({jobs}) {
  const {profile}=useAuth();
  const { isDemo } = useMode();
  const me=useLoad(() => q(db.from('profiles').select('location_sharing').eq('id',profile.id).maybeSingle()),[profile.id],['profiles']);
  const on=!!me.data?.location_sharing;
  const mine=jobs.filter((j) => j.assigned_staff_id===profile.id);
  const job=mine.find((j) => j.status==='dispatched') || mine.find((j) => UNDER_WAY.includes(j.status));
  const [state,setState]=useState({kind:'waiting'});
  const fix=useRef(null);
  useEffect(() => {
   if(!on || !job || isDemo) return;
  if(!navigator.geolocation) { setState({kind:'error',text:'This browser cannot share location.'}); return; }
  let last=0;
  const send=async () => {
   const p=fix.current;
   if(!p || Date.now()-last<55000) return;
   last=Date.now();
   let batteryPct=null;
   try {
     if(typeof navigator.getBattery === 'function') {
       const b=await navigator.getBattery();
       batteryPct=Math.round(b.level * 100);
     }
   } catch { /* battery unsupported */ }
   api.pingLocation({lat:p.latitude,lng:p.longitude,accuracy:p.accuracy,speed:p.speed,heading:p.heading,battery_pct:batteryPct,case_id:job.case_id})
    .then((r) => setState({kind:'sent',at:r?.recorded_at}))
    .catch((e) => setState({kind:'error',text:e?.message || 'Location could not be sent.'}));
  };
  const watch=navigator.geolocation.watchPosition((pos) => {fix.current=pos.coords;send();},
   (e) => setState({kind:'error',text:e.code===1 ? 'Location is blocked. Allow location for this site in your browser settings.' : 'Location is not available. Turn on GPS.'}),
   {enableHighAccuracy:true,timeout:20000,maximumAge:30000});
  const timer=setInterval(send,60000);
  return () => {navigator.geolocation.clearWatch(watch);clearInterval(timer);};
 },[on,job?.id,job?.case_id]);
 if(me.loading || !on) return null;
 return <div className="panel small mb-12" style={{padding:10}}>
  <strong>Live location is on for your login.</strong> {job
   ? <>Your position is shared with your manager once a minute while job {job.case_no} is under way. {state.kind==='sent' ? 'Last sent '+dateTime(state.at)+'.' : state.kind==='error' ? <span className="danger-text">{state.text}</span> : 'Waiting for GPS.'}</>
   : 'Nothing is shared until one of your jobs is dispatched.'}
 </div>;
}
const SHIFT={day:'Day shift',night:'Night shift','24h':'24-hour'};
/** What was agreed for this lead's case, shown beside the work-order form: dates, requirements, patient, partners. */
function CaseBrief({lead,itemId}) {
 const {profile}=useAuth();
 const info=useLoad(async () => {
  const [c,refs,items]=await Promise.all([
   q(db.from('v_cases').select('patient_name,patient_age,patient_gender,patient_mobile,caller_name,caller_relation,caller_mobile_display,address,patient_landmark,patient_locality,pincode,service_location,hospital_name,hospital_building,hospital_floor,hospital_ward,hospital_room,hospital_bed,branch,booked_slot,preferred_slot,requested_service_start_on,requested_service_end_on,expected_discharge_on,deliver_by,has_equipment,priority,services_requested,additional_info,clinical_notes,coordinator_name').eq('id',lead.case_id).maybeSingle()),
   q(db.from('v_referrals').select('id,provider_name,service_names,status').eq('case_id',lead.case_id)),
   q(db.from('case_items').select('id,service_name,qty,unit,period_days,service_start_on,service_end_on,cover_per_day,shift,visit_time,scheduled_at,duty_location,pickup_ward,pickup_room,pickup_bed,discharge_at').eq('case_id',lead.case_id)),
  ]);
  return {c,refs,items};
 },[lead.case_id]);
 if(info.loading) return <TableSkeleton rows={6} cols={2} />;
 const c=info.data?.c;
 if(!c) return <ErrorNote error={info.error || 'Case details are not available to your login yet.'} />;
 const none=<span className="muted">Not given</span>;
 const start=c.booked_slot || lead.scheduled_at || c.preferred_slot;
 const partners=info.data.refs.filter((r) => !['declined','cancelled'].includes(r.status));
 const agreed=info.data.items.filter((i) => (lead.items || []).some((l) => l.id===i.id));
 const hospital=[c.hospital_name || c.branch,c.hospital_building,c.hospital_floor,c.hospital_ward && `Ward ${c.hospital_ward}`,c.hospital_room && `Room ${c.hospital_room}`,c.hospital_bed && `Bed ${c.hospital_bed}`].filter(Boolean).join(', ');
 const row=(label,value) => value ? <><dt>{label}</dt><dd>{value}</dd></> : null;
 return <section aria-label="Case details" className="panel" style={{padding:12}}>
  <div className="section-title mb-8">Case details</div>
  <dl className="kv">
   <dt>Start date & time</dt><dd><strong>{start ? dateTime(start)+' IST' : c.requested_service_start_on ? dayLong(c.requested_service_start_on) : none}</strong></dd>
   {row('Requested start',start && c.requested_service_start_on && dayLong(c.requested_service_start_on))}
   <dt>End date</dt><dd><strong>{c.requested_service_end_on ? dayLong(c.requested_service_end_on) : none}</strong></dd>
   {row('Deliver by',c.has_equipment && c.deliver_by && dateTime(c.deliver_by)+' IST')}
   {row('Discharge',c.expected_discharge_on && dayLong(c.expected_discharge_on))}
   <dt>Requirements</dt><dd style={{whiteSpace:'pre-wrap'}}>{[c.services_requested,c.additional_info].filter(Boolean).join('\n') || none}</dd>
   {row('Clinical notes',c.clinical_notes)}
   <dt>Selected partner{partners.length>1 ? 's' : ''}</dt><dd>{partners.length ? partners.map((r) => <div key={r.id}><strong>{r.provider_name}</strong>{partners.length>1 && r.service_names ? <span className="muted"> · {r.service_names}</span> : null}</div>) : lead.provider_name}</dd>
   <dt>Services</dt><dd>{agreed.length ? agreed.map((i) => <div key={i.id} className="mb-8">
    <span style={{fontWeight:i.id===itemId ? 600 : undefined}}>{i.service_name} × {i.qty}{i.unit ? ' '+i.unit : ''}</span>
    <div className="tiny muted">{[i.service_start_on && dayLong(i.service_start_on)+(i.service_end_on ? ' to '+dayLong(i.service_end_on) : ''),i.period_days && `${i.period_days} days`,SHIFT[i.shift] || i.shift,i.cover_per_day===2 && '24-hour cover',i.visit_time && `Visit time ${String(i.visit_time).slice(0,5)}`,i.scheduled_at && dateTime(i.scheduled_at)+' IST',pickupSummary(i)].filter(Boolean).join(' · ')}</div>
   </div>) : none}</dd>
   <dt>Patient</dt><dd><strong>{c.patient_name}</strong>{[c.patient_age,c.patient_gender].filter(Boolean).length ? <span className="muted"> · {[c.patient_age,c.patient_gender].filter(Boolean).join(' ')}</span> : null}{c.patient_mobile && <div className="mono small">{c.patient_mobile}</div>}</dd>
   {row('Customer',(c.caller_name || c.caller_mobile_display) && [c.caller_name,c.caller_relation,profile.role!=='provider' && c.caller_mobile_display].filter(Boolean).join(' · '))}
   {c.service_location==='hospital' && row('Hospital',hospital)}
   <dt>Address</dt><dd>{[c.address,c.patient_landmark,c.patient_locality,c.pincode].filter(Boolean).join(', ') || none}</dd>
   {row('Coordinator',c.coordinator_name)}
   {row('Priority',c.priority==='urgent' && <Badge kind="danger">Urgent</Badge>)}
  </dl>
 </section>;
}
function PlanForm({lead,staff,onClose,onDone}) {
 const items=(lead.items || []).filter((i) => i.planned<i.qty);
 const [f,setF]=useState({request_id:crypto.randomUUID(),case_item_id:items[0]?.id || '',resource_type:['beds','equipment','consumables'].includes(items[0]?.category) ? 'equipment' : 'staff',assigned_staff_id:'',assigned_person_name:'',assigned_person_phone:'',assigned_person_role:'',assigned_person_start:'',scheduled_at:toLocalInput(lead.scheduled_at || new Date()),scheduled_end:'',equipment_model:'',return_required:true,setup_required:true});
 const [run,busy]=useAction(), set=(key) => (e) => setF({...f,[key]:e.target.type==='checkbox' ? e.target.checked : e.target.value});
 const save=() => run(async () => {await rpc('plan_provider_job',{p_referral:lead.id,p:{...f,scheduled_at:fromLocalInput(f.scheduled_at),scheduled_end:f.scheduled_end ? fromLocalInput(f.scheduled_end) : null}});onDone();},'Work order planned');
 return <Modal wide title={'Plan one service unit · '+lead.case_no} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={busy || !f.case_item_id || !f.scheduled_at || (f.resource_type==='staff' && !f.scheduled_end)} onClick={save}>Plan work order</Button></>}>
  <div className="grid g2" style={{alignItems:'start',gap:16}}><CaseBrief lead={lead} itemId={f.case_item_id} /><div>
  <div className="form-grid">
   <Field label="Included service" className="span2"><Select value={f.case_item_id} onChange={set('case_item_id')} options={items.map((i) => [i.id,i.name+' · '+i.planned+'/'+i.qty+' units planned · '+i.unit])} placeholder="All units already planned" /></Field>
   <Field label="Resource"><Select value={f.resource_type} onChange={set('resource_type')} options={[['staff','Staff / service visit'],['equipment','Product / equipment']]} /></Field>
   <Field label={f.resource_type==='equipment' ? 'Delivery person name' : 'Assigned person name'}><Input value={f.assigned_person_name} onChange={set('assigned_person_name')} placeholder="Full name" /></Field>
   <Field label={f.resource_type==='equipment' ? 'Delivery person phone' : 'Assigned person phone'}><PhoneInput value={f.assigned_person_phone} onChange={set('assigned_person_phone')} placeholder="Mobile number" /></Field>
   {f.resource_type==='staff' && <><Field label="Role / qualification"><Input value={f.assigned_person_role} onChange={set('assigned_person_role')} placeholder="e.g. GNM Nurse" /></Field><Field label="Start date"><Input type="date" value={f.assigned_person_start} onChange={set('assigned_person_start')} /></Field></>}
   <Field label="Scheduled start (IST)"><Input type="datetime-local" value={f.scheduled_at} onChange={set('scheduled_at')} /></Field>
   <Field label={f.resource_type==='staff' ? 'Shift / visit end (IST)' : 'Rental / service end (IST, optional)'}><Input type="datetime-local" value={f.scheduled_end} onChange={set('scheduled_end')} /></Field>
   {f.resource_type==='equipment' && <><Field label="Product / model"><Input value={f.equipment_model} onChange={set('equipment_model')} /></Field><Check label="Installation / setup required" checked={f.setup_required} onChange={set('setup_required')} /><Check label="Return / collection required" checked={f.return_required} onChange={set('return_required')} /></>}
  </div><p className="small muted">Plan each agreed shift, visit or product unit separately. Type the person name and phone directly.</p></div></div>
 </Modal>;
}
export function JobAction({job,action,eventId,staff,onClose,onDone}) {
 const [f,setF]=useState({note:'',equipment_serial:job.equipment_serial || '',confirmed_by:'',handover_confirmed:false,assigned_staff_id:job.assigned_staff_id || '',assigned_person_name:job.assigned_person_name || '',assigned_person_phone:job.assigned_person_phone || '',assigned_person_role:job.assigned_person_role || '',assigned_person_start:job.assigned_person_start || '',scheduled_at:toLocalInput(job.scheduled_at),scheduled_end:toLocalInput(job.scheduled_end)});
 const [run,busy]=useAction(), confirmation=['completed','returned'].includes(action) || (action==='cancelled' && !['scheduled','dispatched'].includes(job.status)), reason=['report_issue','resolve_issue','cancelled'].includes(action);
 const set=(key) => (e) => setF({...f,[key]:e.target.type==='checkbox' ? e.target.checked : e.target.value});
 const hasTypedPerson = Boolean(f.assigned_person_name?.trim() && f.assigned_person_phone?.trim());
 const ok=(!reason || f.note.trim()) && (!confirmation || (f.confirmed_by.trim() && f.handover_confirmed)) && (action!=='delivered' || f.equipment_serial.trim()) && (action!=='assign' || f.assigned_staff_id || hasTypedPerson) && (action!=='reschedule' || (f.scheduled_at && (job.resource_type!=='staff' || f.scheduled_end)));
 const save=() => run(async () => {await rpc('update_provider_job',{p_id:job.id,p_event:eventId,p_version:job.version,p_action:action,p:{...f,scheduled_at:f.scheduled_at ? fromLocalInput(f.scheduled_at) : null,scheduled_end:f.scheduled_end ? fromLocalInput(f.scheduled_end) : null}});onDone();},'Fulfilment updated');
 return <Modal title={ACTION[action]+' · '+job.service_name} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={busy || !ok} onClick={save}>Save</Button></>}>
  {action==='assign' && <div className="form-grid"><Field label="Person name"><Input value={f.assigned_person_name} onChange={set('assigned_person_name')} placeholder="Full name" /></Field><Field label="Phone number"><PhoneInput value={f.assigned_person_phone} onChange={set('assigned_person_phone')} placeholder="Mobile number" /></Field>{job.resource_type==='staff' && <><Field label="Role / qualification"><Input value={f.assigned_person_role} onChange={set('assigned_person_role')} placeholder="e.g. GNM Nurse" /></Field><Field label="Start date"><Input type="date" value={f.assigned_person_start} onChange={set('assigned_person_start')} /></Field></>}</div>}
  {action==='reschedule' && <div className='form-grid'><Field label='Start (IST)'><Input type='datetime-local' value={f.scheduled_at} onChange={set('scheduled_at')} /></Field><Field label='End (IST)'><Input type='datetime-local' value={f.scheduled_end} onChange={set('scheduled_end')} /></Field></div>}
  {action==='delivered' && <Field label="Equipment serial / batch reference"><Input value={f.equipment_serial} onChange={set('equipment_serial')} maxLength={200} /></Field>}
  {confirmation && <><Field label="Recipient / handover confirmation name"><Input value={f.confirmed_by} onChange={set('confirmed_by')} maxLength={200} /></Field><Check label={action==='returned' ? 'Return and collection confirmed' : action==='cancelled' ? 'Safe handover confirmed before stopping care' : 'Agreed work completed and handover confirmed'} checked={f.handover_confirmed} onChange={set('handover_confirmed')} /></>}
  <Field label={reason ? 'Problem, resolution or cancellation reason' : 'Progress note (optional)'}><Textarea rows={3} value={f.note} onChange={set('note')} maxLength={2000} /></Field>
  <div className="small muted mt-8">Your login and update time are recorded. Reload a changed job before saving.</div>
 </Modal>;
}
