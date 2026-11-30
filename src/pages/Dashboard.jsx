// Hinduja live dashboard (slide 9): real-time KPIs with drill-down to the underlying cases.
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { db, q, rpc } from '../lib/db.js';
import { useLoad, useNow } from '../lib/hooks.js';
import { useAuth } from '../lib/auth.jsx';
import { inr, num, pct, istDayRange, istDateStr, date, dayLong, ago, time, SLA_LABEL } from '../lib/fmt.js';
import { PageHead, Panel, Kpi, Segmented, Button, Modal, Field, Input, Badge, StageBadge, SlaBadge, Countdown, TableSkeleton, Empty, AiTag } from '../components/ui.jsx';
import { Bars, HBars, Funnel, Meter } from '../components/charts.jsx';
import StaffWorkspace from '../components/StaffWorkspace.jsx';

const RANGES = [['today', 'Today'], ['yesterday', 'Yesterday'], ['7d', '7 days'], ['30d', '30 days']];
const rangeOf = (r) => ({ today: istDayRange(0), yesterday: istDayRange(-1), '7d': istDayRange(-6, 7), '30d': istDayRange(-29, 30) }[r]);
const customDayRange = (fromDay, toDay) => {
  const f = fromDay <= toDay ? fromDay : toDay;
  const t = fromDay <= toDay ? toDay : fromDay;
  const start = new Date(f + 'T00:00:00+05:30');
  const end = new Date(new Date(t + 'T00:00:00+05:30').getTime() + 86400e3);
  return [start.toISOString(), end.toISOString()];
};

function CustomDateModal({ initialDates, onClose, onApply }) {
  const today = istDateStr(0);
  const [f, setF] = useState(initialDates?.[0] || today);
  const [t, setT] = useState(initialDates?.[1] || today);

  const pickPreset = (presetFrom, presetTo) => {
    setF(presetFrom);
    setT(presetTo);
  };

  const handleApply = () => {
    if (!f || !t) return;
    const [cleanF, cleanT] = f <= t ? [f, t] : [t, f];
    onApply(cleanF, cleanT);
    onClose();
  };

  const days = f && t ? Math.round(Math.abs(new Date(t + 'T00:00:00Z') - new Date(f + 'T00:00:00Z')) / 86400e3) + 1 : 0;

  return (
    <Modal title="Select custom date range" onClose={onClose} footer={<>
      <Button onClick={onClose}>Cancel</Button>
      <Button kind="primary" disabled={!f || !t} onClick={handleApply}>Apply range</Button>
    </>}>
      <div className="grid g2 gap-12 mb-16">
        <Field label="From date (IST)">
          <Input type="date" value={f} onChange={(e) => setF(e.target.value)} autoFocus />
        </Field>
        <Field label="To date (IST)">
          <Input type="date" value={t} onChange={(e) => setT(e.target.value)} />
        </Field>
      </div>

      <div className="col gap-8 mb-12">
        <span className="tiny muted" style={{ textTransform: 'uppercase', letterSpacing: '0.04em', fontWeight: 600 }}>Quick presets</span>
        <div className="row wrap gap-6">
          <Button size="xs" kind="ghost" onClick={() => pickPreset(istDateStr(0), istDateStr(0))}>Today</Button>
          <Button size="xs" kind="ghost" onClick={() => pickPreset(istDateStr(-1), istDateStr(-1))}>Yesterday</Button>
          <Button size="xs" kind="ghost" onClick={() => pickPreset(istDateStr(-6), istDateStr(0))}>Last 7 days</Button>
          <Button size="xs" kind="ghost" onClick={() => pickPreset(istDateStr(-13), istDateStr(0))}>Last 14 days</Button>
          <Button size="xs" kind="ghost" onClick={() => pickPreset(istDateStr(-29), istDateStr(0))}>Last 30 days</Button>
          <Button size="xs" kind="ghost" onClick={() => pickPreset(today.slice(0, 7) + '-01', today)}>This month</Button>
          <Button size="xs" kind="ghost" onClick={() => {
            const d = new Date(today.slice(0, 7) + '-01T00:00:00Z');
            d.setUTCMonth(d.getUTCMonth() - 1);
            const start = d.toISOString().slice(0, 10);
            const endD = new Date(today.slice(0, 7) + '-01T00:00:00Z');
            endD.setUTCDate(0);
            const end = endD.toISOString().slice(0, 10);
            pickPreset(start, end);
          }}>Last month</Button>
        </div>
      </div>

      {f && t && (
        <div className="small muted">
          Selected: <strong>{f === t ? dayLong(f) : `${dayLong(f)} to ${dayLong(t)}`}</strong> · {days} {days === 1 ? 'day' : 'days'}
        </div>
      )}
    </Modal>
  );
}

export default function Dashboard() {
  const nav = useNavigate();
  const { profile, workspace, isClient, can } = useAuth();
  const [range, setRange] = useState('today');
  const [customDates, setCustomDates] = useState(() => [istDateStr(-6), istDateStr(0)]);
  const [customOpen, setCustomOpen] = useState(false);
  const now = useNow(30000);
  const feedback = useLoad(() => rpc('customer_feedback_summary'), [], ['feedback_requests', 'feedback_responses']);
  const [from, to] = range === 'custom' ? customDayRange(customDates[0], customDates[1]) : (rangeOf(range) || istDayRange(0));
  const live = ['calls', 'cases', 'callbacks', 'escalations', 'complaints', 'payments', 'approvals'];
  const { data: k, error } = useLoad(() => rpc('dashboard_kpis', { p_from: from, p_to: to }), [from, to, profile?.id], live);
  const isSenior = can('supervisor', 'medical_desk', 'client_manager', 'client_clinical', 'administrator', 'admin');
  const watch = useLoad(() => {
    let query = db.from('v_cases').select('id,case_no,patient_name,stage,priority,sla_state,next_sla_due,next_sla_key,zone_name,service_names,owner_code,open_escalations,created_by,owner_id,investigator_id')
      .not('stage', 'in', '(closed,cancelled)').neq('sla_state', 'ok');
    if (!isSenior && profile?.id) {
      query = query.or(`created_by.eq.${profile.id},owner_id.eq.${profile.id},investigator_id.eq.${profile.id}`);
    }
    return q(query.order('next_sla_due', { ascending: true }).limit(8));
  }, [isSenior, profile?.id], ['cases']);
  const esc = useLoad(() => q(db.from('v_escalations').select('*').neq('status', 'resolved').order('raised_at', { ascending: false }).limit(5)), [], ['escalations']);

  const c = k?.calls || {};
  const answeredPct = c.total ? (100 * c.answered) / c.total : null;
  const caseLink = (params) => `/cases?${new URLSearchParams(params)}`;

  const fromDay = range === 'custom' ? customDates[0] : range === 'today' ? istDateStr(0) : range === 'yesterday' ? istDateStr(-1) : range === '7d' ? istDateStr(-6) : istDateStr(-29);
  const toDay = range === 'custom' ? customDates[1] : range === 'yesterday' ? istDateStr(-1) : istDateStr(0);

  const customBtnLabel = range === 'custom'
    ? (customDates[0] === customDates[1]
        ? date(customDates[0] + 'T00:00:00+05:30')
        : `${date(customDates[0] + 'T00:00:00+05:30')} – ${date(customDates[1] + 'T00:00:00+05:30')}`)
    : 'Custom date';

  const hourly = Array.from({ length: 16 }, (_, i) => {
    const h = i + 7;
    const row = (k?.hourly || []).find((x) => x.h === h) || {};
    return { h: String(h).padStart(2, '0'), calls: row.calls || 0, missed: row.missed || 0 };
  });

  return (
    <>
      <PageHead title="Live dashboard" sub={<>{workspace?.name} · updated {k ? ago(k.generated_at, now) : '…'} · every number opens the cases behind it</>}>
        <Button
          size="sm"
          icon="calendar"
          className={range === 'custom' ? 'on' : ''}
          onClick={() => setCustomOpen(true)}
          title={range === 'custom' ? 'Change custom date range' : 'Select custom date range'}
        >
          {customBtnLabel}
        </Button>
        <Segmented options={RANGES} value={range} onChange={setRange} />
      </PageHead>
      {customOpen && (
        <CustomDateModal
          initialDates={customDates}
          onClose={() => setCustomOpen(false)}
          onApply={(f, t) => {
            setCustomDates([f, t]);
            setRange('custom');
          }}
        />
      )}
      {can('supervisor') && <div className="mb-12"><StaffWorkspace /></div>}
      {error && <div className="badge danger mb-12">{error}</div>}

      <div className="kpis">
        <Kpi family="feedback" label="Customer Feedback · Calls" value={feedback.data && (feedback.data.responses ? `${Number(feedback.data.average).toFixed(2)} / 5` : 'No ratings yet')} detail={feedback.error || (feedback.data && `${feedback.data.responses} submitted responses · all time`)} to="/feedback-list?experience=call" />
        <Kpi family="feedback" label="Customer Feedback · Services" value={feedback.data && (feedback.data.service?.responses ? `${Number(feedback.data.service.average).toFixed(2)} / 5` : 'No ratings yet')} detail={feedback.error || (feedback.data && `${feedback.data.service?.responses || 0} submitted responses · all time`)} to="/feedback-list?experience=service" />
        <Kpi family="calls" label="Calls" value={k && num(c.total)} detail={k && `${c.inbound} in · ${c.outbound} out`} to="/calls" />
        <Kpi family="calls" label="Answered" value={k && pct(answeredPct)} detail={k && `${c.answered_30s} within 30 s`} tone={answeredPct != null && answeredPct < 90 ? 'warn' : 'ok'} to="/calls" />
        <Kpi family="calls" label="Missed / abandoned" value={k && `${c.missed}/${c.abandoned}`} detail="auto-queued for callback" tone={c.missed + c.abandoned > 0 ? 'warn' : ''} to="/callbacks" />
        <Kpi family="callbacks" label="Callbacks pending" value={k && num(k.callbacks_pending)} detail={k && `${k.callbacks_overdue} overdue`} tone={k?.callbacks_overdue ? 'danger' : ''} to="/callbacks" />
        <Kpi family="booking" label="Bookings" value={k && num(k.bookings)} detail={k && inr(k.commercial.booking_value)} to={caseLink({ stage: 'booking,deployment,completion,payment,closure,closed' })} />
        <Kpi family="booking" label="In progress" value={k && num(k.in_progress)} detail="deployed or on site" to={caseLink({ stage: 'deployment,completion' })} />
        <Kpi family="sla" label="Within SLA" value={k && pct(k.sla.pct, 0)} detail={k && `${k.sla.breached} breached · ${k.at_risk} at risk`} tone={k?.sla.pct != null && k.sla.pct < 90 ? 'warn' : 'ok'} to={caseLink({ stage: 'deployment,completion' })} />
        <Kpi family="risk" label="Open complaints" value={k && num(k.complaints_open)} detail={k && `${k.complaints_new} new in period`} tone={k?.complaints_open ? 'warn' : ''} to="/complaints" />
        <Kpi family="risk" label="Clinical escalations" value={k && num(k.escalations_open.clinical)} detail={k && `${k.escalations_open.operational} operational open`} tone={k?.escalations_open.clinical ? 'danger' : 'ok'} to="/escalations" />
        <Kpi family="revenue" label="Collections" value={k && inr(k.collections)} detail={k && `${k.unreconciled} unreconciled`} to={caseLink({ stage: 'payment' })} />
        <Kpi family="revenue" label="Outstanding" value={k && inr(k.commercial.outstanding)} detail="completed, not collected" tone={k?.commercial.outstanding > 0 ? 'warn' : ''} to={caseLink({ stage: 'payment' })} />
        <Kpi family="approval" label="Approvals waiting" value={k && num(k.approvals_pending)} detail={isClient ? 'needs your decision' : 'with Hinduja approver'} tone={k?.approvals_pending ? 'warn' : ''} to="/approvals" />
      </div>

      <div className="grid g-main-side mt-16">
        <div className="col gap-12">
          <div className="grid g2">
            <Panel title="Enquiry funnel" sub="Enquiry → quote → booking → completion">
              {k ? <Funnel steps={[
                { label: 'Enquiries', value: k.funnel.enquiries, onClick: () => nav(caseLink({ from: fromDay, to: toDay })) },
                { label: 'Quoted', value: k.funnel.quoted },
                { label: 'Booked', value: k.funnel.booked },
                { label: 'Completed', value: k.funnel.completed },
                { label: 'Closed', value: k.funnel.closed },
              ]} /> : <TableSkeleton rows={5} cols={1} />}
              {k && <div className="small muted mt-12">Conversion {pct(k.funnel.enquiries ? (100 * k.funnel.booked) / k.funnel.enquiries : null)} · {k.funnel.cancelled} cancelled</div>}
            </Panel>
            <Panel title="SLA compliance" sub="Draft matrix · targets for joint finalisation">
              {k ? <div className="col gap-12">
                {k.sla_by_policy.filter((s) => s.met + s.breached + s.running > 0).slice(0, 7).map((s) => (
                  <Meter key={s.key} label={<span>{s.label} <span className="faint">{s.key === 'missed_callback' ? 'per callback deadline' : `≤ ${s.target_minutes >= 120 ? `${s.target_minutes / 60} h` : `${s.target_minutes} min`}`}</span></span>}
                    value={s.met + s.breached ? (100 * s.met) / (s.met + s.breached) : null} target={90} />
                ))}
                {!k.sla_by_policy.some((s) => s.met + s.breached + s.running) && <Empty title="No SLA events in this period" />}
              </div> : <TableSkeleton rows={5} cols={1} />}
            </Panel>
          </div>

          <Panel title="Calls by hour" sub="Answered and missed / abandoned, IST" actions={<span className="row small muted"><span className="dot" style={{ color: 'var(--accent)' }} /> calls <span className="dot" style={{ color: 'var(--danger)' }} /> missed</span>}>
            <Bars data={hourly} x="h" y="calls" y2="missed" height={120} labelEvery={1} />
          </Panel>

          <Panel title="Needs attention now" sub="Open cases at risk or past SLA, soonest deadline first" tight>
            {watch.loading ? <TableSkeleton rows={4} cols={6} /> : watch.data?.length ? (
              <div className="table-wrap"><table className="t">
                <thead><tr><th>Case</th><th>Patient</th><th>Stage</th><th>Zone</th><th>SLA</th><th>Next deadline</th><th>Owner</th></tr></thead>
                <tbody>{watch.data.map((r) => (
                  <tr key={r.id} className="click" onClick={() => nav(`/cases/${r.id}`)}>
                    <td className="mono">{r.case_no}{r.priority === 'urgent' && <> <Badge kind="danger">U</Badge></>}</td>
                    <td className="truncate" style={{ maxWidth: 180 }}>{r.patient_name}</td>
                    <td><StageBadge stage={r.stage} /></td>
                    <td>{r.zone_name || '–'}</td>
                    <td><SlaBadge state={r.sla_state} /></td>
                    <td>{r.next_sla_due ? <Countdown due={r.next_sla_due} label={r.next_sla_key} /> : <span className="muted small">–</span>}</td>
                    <td className="mono small">{r.owner_code || '–'}</td>
                  </tr>
                ))}</tbody>
              </table></div>
            ) : <Empty title="All open cases are within SLA" />}
          </Panel>
        </div>

        <div className="col gap-12">
          <Panel title="Open escalations" actions={<a href="/escalations" onClick={(e) => { e.preventDefault(); nav('/escalations'); }} className="small">All</a>} tight>
            {esc.loading ? <div className="panel-body"><TableSkeleton rows={3} cols={1} /></div> : esc.data?.length ? esc.data.map((e) => (
              <div key={e.id} className="list-row click" onClick={() => nav(e.case_id ? `/cases/${e.case_id}` : '/escalations')}>
                <Badge kind={['clinical', 'emergency'].includes(e.type) ? 'danger' : 'warn'}>L{e.level} · {e.type}</Badge>
                <div className="grow"><div className="small truncate">{e.trigger_text}</div><div className="tiny muted">{e.case_no || '–'} · {ago(e.raised_at, now)}</div></div>
              </div>
            )) : <Empty title="No open escalations" />}
          </Panel>

          <Panel title="Geography" sub="Enquiries by zone in period">
            {k ? (k.by_zone.length ? <HBars data={k.by_zone} label="zone" value="cases" sub={(d) => `· ${d.booked} booked${d.breached ? ` · ${d.breached} breached` : ''}`} /> : <Empty title="No enquiries yet" />) : <TableSkeleton rows={4} cols={1} />}
          </Panel>

          <Panel title="Service mix" sub="Sample, X-ray, ECG by booked value">
            {k ? (k.by_service.length ? <HBars data={k.by_service.map((s) => ({ ...s, category: { lab: 'Sample collection', xray: 'Portable X-ray', ecg: 'ECG at home', visit: 'Visit charges', other: 'Other' }[s.category] || s.category }))} label="category" value="value" format={inr} /> : <Empty title="No services yet" />) : <TableSkeleton rows={3} cols={1} />}
          </Panel>

          <Panel title="Channel mix">
            {k ? <div className="row wrap gap-12">{Object.entries(k.by_channel).map(([ch, n]) => <div key={ch} className="col" style={{ gap: 0 }}><span className="mono" style={{ fontSize: 18 }}>{n}</span><span className="small muted">{ch}</span></div>)}
              {!Object.keys(k.by_channel).length && <span className="muted small">No enquiries yet</span>}</div> : <TableSkeleton rows={1} cols={3} />}
          </Panel>
          <div className="small faint">Times in IST · {time(now)} · <AiTag>AI</AiTag> summaries appear on each case and call.</div>
        </div>
      </div>
    </>
  );
}
export { SLA_LABEL };
