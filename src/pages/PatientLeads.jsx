// One patient's partner leads in the Dispatcher workspace (user, 12 Dec 2026): every lead of the case together, with
// Manpower and Equipment side by side. Staff are assigned day-wise (a person covers a range of the line's days; another
// person can take the rest), equipment runs as one continuous rental for its days. Each assignment is one job
// (plan_provider_job), so the case step, stage gates and closure rules count it like any other job.
import { useState } from 'react';
import { db, q, rpc } from '../lib/db.js';
import { useLoad } from '../lib/hooks.js';
import { date, dateTime, dayLong, dayStr, isDay, daySpan, PRODUCT_CATEGORIES } from '../lib/fmt.js';
import { Modal, Button, Badge, Field, Input, PhoneInput, Select, Check, TableSkeleton, ErrorNote, useAction } from '../components/ui.jsx';
import Icon from '../components/icons.jsx';
import { RefBadge, LeadActions } from './Leads.jsx';
import { JobAction, nextJobAction, jobDone, LABEL as JOB_LABEL, ACTION as JOB_ACTION } from './ProviderFulfilment.jsx';

// is_manpower_category() in SQL
export const MANPOWER = ['nursing', 'physio', 'caretaker_attendant', 'eldercare', 'icu', 'homecare'];
const PLANNABLE = ['accepted', 'scheduled', 'dispatched', 'in_progress'];
const MAX_DAYS = 120;

const addDays = (s, k) => new Date(Date.parse(s) + k * 86400e3).toISOString().slice(0, 10);
const istDay = (ts) => new Date(Date.parse(ts) + 5.5 * 3600e3).toISOString().slice(0, 10);
const shortDay = (s) => new Date(Date.parse(s)).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', timeZone: 'UTC' });
const weekday = (s) => new Date(Date.parse(s)).toLocaleDateString('en-IN', { weekday: 'short', timeZone: 'UTC' });
const at = (day, hhmm) => new Date(`${day}T${hhmm}:00+05:30`).toISOString();

// Shift windows (IST): start time, end time, end on the next day?
const SHIFTS = { day: ['08:00', '20:00', false, 'Day (08:00-20:00)'], night: ['20:00', '08:00', true, 'Night (20:00-08:00)'], '24h': ['08:00', '08:00', true, '24 hours (08:00-08:00)'] };
const shiftOf = (i) => {
  const s = String(i.shift || '').toLowerCase();
  if (s.includes('24') || (!s && i.cover_per_day === 2)) return '24h';
  return s.includes('night') ? 'night' : 'day';
};

/** The calendar days a line runs: its own start / end, else the case's requested start and the line's period. */
function lineDays(i, caseStart) {
  const s = dayStr(i.service_start_on) || dayStr(caseStart);
  if (!isDay(s)) return [];
  const n = daySpan(s, dayStr(i.service_end_on)) || i.period_days || 0;
  return Array.from({ length: Math.min(n, MAX_DAYS) }, (_, k) => addDays(s, k));
}
/** First and last day a job covers (a shift ending next morning belongs to the day it started). */
const jobSpan = (j) => {
  if (!j.scheduled_at) return null;
  const first = istDay(j.scheduled_at);
  const last = j.scheduled_end ? istDay(new Date(Date.parse(j.scheduled_end) - 9 * 3600e3).toISOString()) : first;
  return [first, last < first ? first : last];
};
const spanText = (sp) => {
  if (!sp) return 'Dates not set';
  const n = daySpan(sp[0], sp[1]) || 1;
  return sp[0] === sp[1] ? `${shortDay(sp[0])} (1 day)` : `${shortDay(sp[0])} to ${shortDay(sp[1])} (${n} days)`;
};

const CARD = {
  staff: ['Staff Services', 'Attendant · Nurse · Physiotherapy'],
  equipment: ['Equipment Services', 'Rental · Sales · Delivery · Maintenance'],
};
/** The Staff Services / Equipment Services card: a filter on the Leads list (onClick), a column head in the patient view. */
export function ServiceCard({ kind, count, on = false, onClick }) {
  const [title, sub] = CARD[kind];
  const body = <>
    <Icon name={kind} size={26} className="svc-icon" />
    <div className="svc-title">{title}</div>
    <div className="svc-sub">{sub}</div>
    {count != null && <div className="svc-count muted">{count}</div>}
  </>;
  return onClick
    ? <button type="button" className={`svc-card ${kind} ${on ? 'on' : ''}`} aria-pressed={on} onClick={onClick}>{body}</button>
    : <div className={`svc-card ${kind}`}>{body}</div>;
}

export default function PatientLeads({ caseId, leads, onClose, onOpenCase, onOpenLead, reload }) {
  const first = leads[0];
  const partnerLeads = leads.filter((l) => l.provider_code !== 'SM');
  const [dialog, setDialog] = useState(null);
  const [run, busy] = useAction();
  const board = useLoad(async () => {
    const [items, portals] = await Promise.all([
      q(db.from('case_items').select('id,service_name,category,qty,unit,excluded,period_days,service_start_on,service_end_on,cover_per_day,shift,staff_count,partner_id').eq('case_id', caseId).order('created_at')),
      Promise.all(partnerLeads.map((l) => rpc('provider_portal', { p_referral: l.id }).catch(() => null))),
    ]);
    const leadOf = {}; const jobs = [];
    portals.forEach((p) => {
      (p?.leads || []).forEach((pl) => (pl.items || []).forEach((it) => { leadOf[it.id] = pl; }));
      jobs.push(...(p?.jobs || []));
    });
    return { items: items.filter((i) => !i.excluded), leadOf, jobs };
  }, [caseId, partnerLeads.map((l) => l.id).join()], ['case_items', 'partner_deployments', 'case_referrals']);

  const d = board.data;
  const jobsOf = (id) => (d?.jobs || []).filter((j) => j.case_item_id === id && j.status !== 'cancelled');
  const manpower = (d?.items || []).filter((i) => MANPOWER.includes(i.category));
  const equipment = (d?.items || []).filter((i) => PRODUCT_CATEGORIES.includes(i.category));
  const other = (d?.items || []).filter((i) => !MANPOWER.includes(i.category) && !PRODUCT_CATEGORIES.includes(i.category));
  const refresh = () => { board.reload(); reload?.(); };
  const reached = (j) => run(async () => { await rpc('provider_mark_reached', { p_deployment: j.id }); refresh(); }, 'Marked reached patient');
  const jobProps = { onAction: (job, action) => setDialog({ job, action, eventId: crypto.randomUUID() }), onReached: reached, busy };

  return (
    <Modal wide title={`${first.case_no} · ${first.patient_name}`} onClose={onClose}
      footer={<><Button onClick={onOpenCase}>Open full case</Button><div className="grow" /><Button onClick={onClose}>Close</Button></>}>
      <div className="small muted mb-8">
        {[[first.patient_age, first.patient_gender].filter(Boolean).join(''), first.patient_mobile, [first.address, first.locality, first.pincode].filter(Boolean).join(', ')].filter(Boolean).join(' · ')}
        {first.priority === 'urgent' && <> <Badge kind="danger">Urgent</Badge></>}
      </div>
      <div className="col gap-4 mb-12">
        {leads.map((l) => (
          <div key={l.id} className="row wrap gap-8 items-center" style={{ justifyContent: 'space-between' }}>
            <div className="row gap-8 items-center"><strong className="small">{l.provider_name}</strong><RefBadge status={l.status} />
              <span className="tiny muted truncate" style={{ maxWidth: 320 }}>{l.service_names || l.services_requested}</span></div>
            <div className="row gap-8 items-center"><Button size="xs" kind="ghost" onClick={() => onOpenLead(l)}>Details & notes</Button><LeadActions lead={l} onDone={refresh} /></div>
          </div>
        ))}
      </div>
      <ErrorNote error={board.error} />
      {board.loading && !d ? <TableSkeleton rows={4} cols={2} /> : (
        <>
          <div className="grid g2" style={{ gap: 16, alignItems: 'start' }}>
            <section className="col gap-12" aria-label="Manpower">
              <ServiceCard kind="staff" count={`${manpower.length} service${manpower.length === 1 ? '' : 's'}`} />
              {manpower.length ? manpower.map((i) => <StaffLine key={i.id} item={i} lead={d.leadOf[i.id]} jobs={jobsOf(i.id)} caseStart={first.requested_service_start_on} onSaved={refresh} {...jobProps} />)
                : <div className="small muted">No nurses, attendants or other staff on this case.</div>}
            </section>
            <section className="col gap-12" aria-label="Equipment">
              <ServiceCard kind="equipment" count={`${equipment.length} service${equipment.length === 1 ? '' : 's'}`} />
              {equipment.length ? equipment.map((i) => <EquipmentLine key={i.id} item={i} lead={d.leadOf[i.id]} jobs={jobsOf(i.id)} caseStart={first.requested_service_start_on} onSaved={refresh} {...jobProps} />)
                : <div className="small muted">No beds, equipment or consumables on this case.</div>}
            </section>
          </div>
          {other.length > 0 && <div className="small muted mt-12">Other services (follow the case stages): {other.map((i) => `${i.service_name} × ${i.qty}`).join(', ')}</div>}
        </>
      )}
      {dialog && <JobAction {...dialog} staff={[]} onClose={() => setDialog(null)} onDone={() => { setDialog(null); refresh(); }} />}
    </Modal>
  );
}

/** Why a line cannot be assigned yet, or null when it can. */
function blocked(lead) {
  if (!lead) return 'No partner lead covers this service yet.';
  if (lead.on_hold) return 'This lead is on hold.';
  if (!lead.can_manage) return 'Your login cannot assign this partner\'s work.';
  if (lead.status === 'new') return 'Accept the lead first.';
  return null;
}
const canPlan = (lead) => lead && !blocked(lead) && PLANNABLE.includes(lead.status);

function JobRow({ job: j, onAction, onReached, busy }) {
  const next = nextJobAction(j);
  const person = j.assigned_person_name || j.assigned_name;
  const staff = j.resource_type === 'staff';
  return (
    <div className="row gap-8 items-center" style={{ justifyContent: 'space-between', padding: '6px 0', borderTop: '1px solid var(--line)' }}>
      <div style={{ minWidth: 0 }}>
        <div className="small strong truncate">{staff ? (person || 'Person not named') : (j.equipment_model || j.service_name)}{staff && j.assigned_person_role ? ` · ${j.assigned_person_role}` : ''}</div>
        <div className="tiny muted">{spanText(jobSpan(j))}{!staff && person ? ` · delivery ${person}` : ''}{j.assigned_person_phone ? ` · ${j.assigned_person_phone}` : ''}</div>
        {j.reached_patient_at && <div className="tiny faint">reached {dateTime(j.reached_patient_at)}</div>}
      </div>
      <div className="row gap-4 items-center" style={{ flexWrap: 'wrap', justifyContent: 'flex-end' }}>
        <Badge kind={jobDone(j) ? 'ok' : 'info'}>{JOB_LABEL[j.status] || j.status}</Badge>
        {j.issue_open && <Badge kind="danger">Problem</Badge>}
        {j.can_manage && !jobDone(j) && !j.reached_patient_at && <Button size="xs" kind="ghost" disabled={busy} onClick={() => onReached(j)}>Reached patient</Button>}
        {j.can_manage && next && !j.issue_open && (!j.on_hold || next === 'returned') && (j.status !== 'completed' || j.return_required) && person
          && <Button size="xs" onClick={() => onAction(j, next)}>{JOB_ACTION[next]}</Button>}
        {j.can_manage && !jobDone(j) && (staff || ['scheduled', 'dispatched'].includes(j.status)) && <Button size="xs" kind="ghost" onClick={() => onAction(j, 'cancelled')}>Cancel</Button>}
      </div>
    </div>
  );
}

/** A nurse / attendant line: its days in a strip (green = covered, amber = nobody yet), the people on it and their
 *  day ranges, and a form to put a person on a range of days. */
function StaffLine({ item: i, lead, jobs, caseStart, onSaved, ...jobProps }) {
  const days = lineDays(i, caseStart);
  const need = Math.max(1, i.staff_count || 1);
  const spans = jobs.map(jobSpan);
  const cover = (day) => spans.filter((s) => s && s[0] <= day && day <= s[1]).length;
  const open = days.filter((x) => cover(x) < need);
  const [form, setForm] = useState(null);
  const startForm = (from, to) => setForm({ from, to: to || from, shift: shiftOf(i), name: '', phone: '', role: '' });
  const pick = (day) => {
    if (!canPlan(lead)) return;
    if (!form) return startForm(day);
    setForm((f) => (f.from === f.to && day > f.from ? { ...f, to: day } : { ...f, from: day, to: day }));
  };
  // first run of uncovered days, the usual next assignment
  const firstOpenRun = () => {
    if (!open.length) return [days[0] || '', days[days.length - 1] || ''];
    let k = days.indexOf(open[0]); const from = days[k];
    while (k + 1 < days.length && cover(days[k + 1]) < need) k += 1;
    return [from, days[k]];
  };
  const inSel = (day) => form && form.from && day >= form.from && day <= (form.to || form.from);
  const why = blocked(lead);
  return (
    <div className="panel" style={{ padding: 12 }}>
      <div className="row gap-8" style={{ justifyContent: 'space-between' }}>
        <strong className="small">{i.service_name}</strong>
        <span className="tiny muted nowrap">{need > 1 ? `${need} people · ` : ''}{SHIFTS[shiftOf(i)][3]}</span>
      </div>
      <div className="tiny muted">{days.length ? `${shortDay(days[0])} to ${shortDay(days[days.length - 1])} · ${days.length} days` : 'Service dates not set on the case'}{lead ? ` · ${lead.provider_name}` : ''}</div>
      {days.length > 0 && (
        <div className="row wrap mt-8" style={{ gap: 4 }} role="group" aria-label={`Days for ${i.service_name}`}>
          {days.map((day) => {
            const n = cover(day);
            const full = n >= need;
            return (
              <button key={day} type="button" onClick={() => pick(day)} disabled={!canPlan(lead)}
                title={`${dayLong(day)}: ${n} of ${need} assigned`}
                style={{ width: 46, padding: '3px 0', fontSize: 11, lineHeight: 1.2, borderRadius: 2, cursor: canPlan(lead) ? 'pointer' : 'default',
                  border: `1px solid ${inSel(day) ? 'var(--ink)' : 'var(--line)'}`, outline: inSel(day) ? '1px solid var(--ink)' : 'none',
                  background: full ? 'var(--ok-soft)' : 'var(--warn-soft)', color: 'var(--ink)' }}>
                <div className="faint">{weekday(day)}</div><div className="strong">{shortDay(day)}</div>
              </button>
            );
          })}
        </div>
      )}
      {days.length > 0 && <div className="tiny mt-4">{open.length ? <span className="warn-text">{open.length} of {days.length} days still need a person</span> : <span className="ok-text">Every day has a person</span>}</div>}
      <div className="mt-8">{jobs.map((j) => <JobRow key={j.id} job={j} {...jobProps} />)}</div>
      {why ? <div className="tiny muted mt-8">{why}</div> : canPlan(lead) && !form && (
        <Button size="sm" className="mt-8" onClick={() => { const [a, b] = firstOpenRun(); startForm(a, b); }}>{jobs.length ? 'Assign another person' : 'Assign person'}</Button>
      )}
      {form && <StaffForm item={i} lead={lead} days={days} form={form} setForm={setForm} cover={cover} need={need} onSaved={() => { setForm(null); onSaved(); }} />}
    </div>
  );
}

function StaffForm({ item: i, lead, days, form: f, setForm, cover, need, onSaved }) {
  const [run, busy] = useAction();
  const [rid] = useState(() => crypto.randomUUID());
  const set = (k) => (e) => setForm((x) => ({ ...x, [k]: e.target.value }));
  const [st, en, nextDay] = SHIFTS[f.shift];
  const valid = isDay(f.from) && isDay(f.to) && f.to >= f.from;
  const n = valid ? daySpan(f.from, f.to) : 0;
  const busyDays = valid ? Array.from({ length: n }, (_, k) => addDays(f.from, k)).filter((x) => cover(x) >= need).length : 0;
  const ok = valid && f.name.trim() && f.phone.trim();
  const save = () => run(async () => {
    await rpc('plan_provider_job', { p_referral: lead.id, p: {
      request_id: rid, case_item_id: i.id, resource_type: 'staff',
      assigned_person_name: f.name.trim(), assigned_person_phone: f.phone.trim(), assigned_person_role: f.role.trim(), assigned_person_start: f.from,
      scheduled_at: at(f.from, st), scheduled_end: at(nextDay ? addDays(f.to, 1) : f.to, en),
    } });
    onSaved();
  }, `${f.name.trim()} assigned for ${n} day${n === 1 ? '' : 's'}`);
  const dayOpts = days.map((x) => [x, `${weekday(x)} ${shortDay(x)}`]);
  return (
    <div className="col gap-8 mt-8" style={{ borderTop: '1px solid var(--line)', paddingTop: 8 }}>
      <div className="tiny muted">Click a day, then a later day, to choose the range; or pick them here.</div>
      <div className="grid g2" style={{ gap: 8 }}>
        {days.length ? <>
          <Field label="From day"><Select value={f.from} onChange={(e) => setForm((x) => ({ ...x, from: e.target.value, to: x.to < e.target.value ? e.target.value : x.to }))} options={dayOpts} /></Field>
          <Field label="To day"><Select value={f.to} onChange={set('to')} options={dayOpts.filter(([x]) => x >= f.from)} /></Field>
        </> : <>
          <Field label="From day"><Input type="date" value={f.from} onChange={set('from')} /></Field>
          <Field label="To day"><Input type="date" value={f.to} min={f.from} onChange={set('to')} /></Field>
        </>}
        <Field label="Person name"><Input value={f.name} onChange={set('name')} placeholder="Full name" autoFocus /></Field>
        <Field label="Phone number"><PhoneInput value={f.phone} onChange={set('phone')} placeholder="10-digit mobile" /></Field>
        <Field label="Role / qualification"><Input value={f.role} onChange={set('role')} placeholder="e.g. GNM Nurse" /></Field>
        <Field label="Shift"><Select value={f.shift} onChange={set('shift')} options={Object.entries(SHIFTS).map(([k, v]) => [k, v[3]])} /></Field>
      </div>
      {valid && <div className="tiny">{n} day{n === 1 ? '' : 's'}: {dayLong(f.from)}{n > 1 ? ` to ${dayLong(f.to)}` : ''}
        {busyDays > 0 && <span className="warn-text"> · {busyDays} of these day{busyDays === 1 ? ' is' : 's are'} already covered</span>}</div>}
      <div className="row gap-8">
        <Button size="sm" kind="primary" disabled={!ok || busy} onClick={save}>Assign for these days</Button>
        <Button size="sm" onClick={() => setForm(null)}>Cancel</Button>
      </div>
    </div>
  );
}

/** An equipment line: one continuous rental per unit for the line's days. */
function EquipmentLine({ item: i, lead, jobs, caseStart, onSaved, ...jobProps }) {
  const days = lineDays(i, caseStart);
  const units = Math.max(1, Math.min(i.qty || 1, 20));
  const [form, setForm] = useState(null);
  const why = blocked(lead);
  const missing = Math.max(0, units - jobs.length);
  return (
    <div className="panel" style={{ padding: 12 }}>
      <div className="row gap-8" style={{ justifyContent: 'space-between' }}>
        <strong className="small">{i.service_name}</strong>
        <span className="tiny muted nowrap">{units} {i.unit && units === 1 ? String(i.unit).replace(/^per\s+/i, '') : units === 1 ? 'unit' : 'units'}</span>
      </div>
      <div className="tiny muted">{days.length ? `Continuous: ${shortDay(days[0])} to ${shortDay(days[days.length - 1])} · ${days.length} days` : 'Rental dates not set on the case'}{lead ? ` · ${lead.provider_name}` : ''}</div>
      <div className="mt-8">{jobs.map((j) => <JobRow key={j.id} job={j} {...jobProps} />)}</div>
      {missing > 0 && <div className="tiny warn-text mt-4">{missing} of {units} not dispatched yet</div>}
      {why ? <div className="tiny muted mt-8">{why}</div> : canPlan(lead) && missing > 0 && !form && (
        <Button size="sm" className="mt-8" onClick={() => setForm({ from: days[0] || '', to: days[days.length - 1] || '', time: '10:00', model: '', name: '', phone: '', setup: i.category !== 'consumables', ret: i.category !== 'consumables' })}>
          Dispatch {units > 1 ? `unit ${jobs.length + 1}` : 'equipment'}
        </Button>
      )}
      {form && <EquipmentForm item={i} lead={lead} form={form} setForm={setForm} onSaved={() => { setForm(null); onSaved(); }} />}
    </div>
  );
}

function EquipmentForm({ item: i, lead, form: f, setForm, onSaved }) {
  const [run, busy] = useAction();
  const [rid] = useState(() => crypto.randomUUID());
  const set = (k) => (e) => setForm((x) => ({ ...x, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));
  const valid = isDay(f.from) && isDay(f.to) && f.to >= f.from && /^\d{2}:\d{2}$/.test(f.time);
  const n = valid ? daySpan(f.from, f.to) : 0;
  // a delivery person's name is what marks the line as assigned (case step B2)
  const ok = valid && f.name.trim() && f.phone.trim();
  const save = () => run(async () => {
    await rpc('plan_provider_job', { p_referral: lead.id, p: {
      request_id: rid, case_item_id: i.id, resource_type: 'equipment', equipment_model: f.model.trim(),
      assigned_person_name: f.name.trim(), assigned_person_phone: f.phone.trim(),
      scheduled_at: at(f.from, f.time), scheduled_end: at(f.to, '23:59'), setup_required: f.setup, return_required: f.ret,
    } });
    onSaved();
  }, `Equipment planned for ${n} day${n === 1 ? '' : 's'}`);
  return (
    <div className="col gap-8 mt-8" style={{ borderTop: '1px solid var(--line)', paddingTop: 8 }}>
      <div className="grid g2" style={{ gap: 8 }}>
        <Field label="From"><Input type="date" value={f.from} onChange={set('from')} /></Field>
        <Field label="To"><Input type="date" value={f.to} min={f.from} onChange={set('to')} /></Field>
        <Field label="Delivery time (IST)"><Input type="time" value={f.time} onChange={set('time')} /></Field>
        <Field label="Product / model"><Input value={f.model} onChange={set('model')} placeholder="e.g. Airvo 2" /></Field>
        <Field label="Delivery person name"><Input value={f.name} onChange={set('name')} placeholder="Full name" /></Field>
        <Field label="Delivery person phone"><PhoneInput value={f.phone} onChange={set('phone')} placeholder="10-digit mobile" /></Field>
      </div>
      <div className="row wrap gap-12"><Check label="Installation / setup" checked={f.setup} onChange={set('setup')} /><Check label="Pick up at the end" checked={f.ret} onChange={set('ret')} /></div>
      {valid && <div className="tiny">Continuous rental, {n} day{n === 1 ? '' : 's'}: delivered {date(at(f.from, f.time))} {f.time}, through {dayLong(f.to)}</div>}
      <div className="row gap-8">
        <Button size="sm" kind="primary" disabled={!ok || busy} onClick={save}>Plan delivery</Button>
        <Button size="sm" onClick={() => setForm(null)}>Cancel</Button>
      </div>
    </div>
  );
}
