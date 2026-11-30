// ActivatedCasesDashboard.jsx — Separate management dashboard for activated service cases
import { useState, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { rpc } from '../lib/db.js';
import { useLoad } from '../lib/hooks.js';
import { useAuth } from '../lib/auth.jsx';
import { inr, num, pct, date, dateTime, istDateStr } from '../lib/fmt.js';
import {
  PageHead,
  Panel,
  Kpi,
  Segmented,
  Button,
  Modal,
  Field,
  Input,
  Badge,
  TableSkeleton,
  Empty,
  ErrorNote,
} from '../components/ui.jsx';

const RANGE_OPTIONS = [
  ['month', 'This month'],
  ['last_month', 'Last month'],
  ['week', 'This week'],
  ['custom', 'Custom'],
];

function getRangeBounds(preset, customFrom, customTo) {
  const todayStr = istDateStr(0);
  const now = new Date(Date.now() + 5.5 * 3600e3);

  if (preset === 'week') {
    const dayOfWeek = now.getUTCDay(); // 0 is Sun, 1 is Mon
    const diffToMon = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const monStr = istDateStr(diffToMon);
    const sunStr = istDateStr(diffToMon + 6);
    return {
      from: `${monStr}T00:00:00+05:30`,
      to: `${sunStr}T23:59:59.999+05:30`,
      label: 'This Week',
    };
  }

  if (preset === 'month') {
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();
    const monthName = now.toLocaleString('en-IN', { month: 'long', timeZone: 'Asia/Kolkata' });
    const fromStr = `${year}-${String(month + 1).padStart(2, '0')}-01T00:00:00+05:30`;
    const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const toStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}T23:59:59.999+05:30`;
    return {
      from: fromStr,
      to: toStr,
      label: monthName,
    };
  }

  if (preset === 'last_month') {
    const year = now.getUTCMonth() === 0 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
    const month = (now.getUTCMonth() + 11) % 12;
    const d = new Date(Date.UTC(year, month, 1));
    const monthName = d.toLocaleString('en-IN', { month: 'long', timeZone: 'Asia/Kolkata' });
    const fromStr = `${year}-${String(month + 1).padStart(2, '0')}-01T00:00:00+05:30`;
    const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const toStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}T23:59:59.999+05:30`;
    return {
      from: fromStr,
      to: toStr,
      label: monthName,
    };
  }

  // Custom range
  const f = customFrom || todayStr;
  const t = customTo || todayStr;
  const fromIso = `${f}T00:00:00+05:30`;
  const toIso = `${t}T23:59:59.999+05:30`;
  return {
    from: fromIso,
    to: toIso,
    label: `${date(fromIso)} – ${date(toIso)}`,
  };
}

function CustomRangeModal({ initialFrom, initialTo, onClose, onApply }) {
  const today = istDateStr(0);
  const [f, setF] = useState(initialFrom || today);
  const [t, setT] = useState(initialTo || today);

  const handleApply = (e) => {
    e.preventDefault();
    onApply(f <= t ? f : t, f <= t ? t : f);
    onClose();
  };

  return (
    <Modal title="Select custom reporting period" onClose={onClose}>
      <form onSubmit={handleApply} className="col gap-12">
        <div className="grid grid-2 gap-12">
          <Field label="From (IST)">
            <Input type="date" value={f} onChange={(e) => setF(e.target.value)} required />
          </Field>
          <Field label="To (IST)">
            <Input type="date" value={t} onChange={(e) => setT(e.target.value)} required />
          </Field>
        </div>
        <div className="row gap-8 mt-12" style={{ justifyContent: 'flex-end' }}>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" type="submit">Apply period</Button>
        </div>
      </form>
    </Modal>
  );
}

export default function ActivatedCasesDashboard() {
  const { profile } = useAuth();
  const [preset, setPreset] = useState('month');
  const [customFrom, setCustomFrom] = useState(() => istDateStr(-30));
  const [customTo, setCustomTo] = useState(() => istDateStr(0));
  const [customOpen, setCustomOpen] = useState(false);
  const [statusFilter, setStatusFilter] = useState('all');

  const range = useMemo(
    () => getRangeBounds(preset, customFrom, customTo),
    [preset, customFrom, customTo]
  );

  const dashLoad = useLoad(
    () => rpc('activated_cases_dashboard', {
      p_from: range.from,
      p_to: range.to,
      p_range: preset,
      p_period_label: range.label,
    }),
    [range.from, range.to, preset, range.label],
    ['cases', 'case_items', 'assignments', 'payments']
  );

  const data = dashLoad.data;
  const summary = data?.summary || {
    total_activated: 0,
    running_cases: 0,
    ended_cases: 0,
    paused_cases: 0,
    total_margin: null,
    margin_pct: 0,
    can_see_margin: false,
    statement: 'Loading activated cases summary…',
  };

  const rawCases = data?.cases || [];

  const filteredCases = useMemo(() => {
    if (statusFilter === 'all') return rawCases;
    return rawCases.filter((c) => c.status_category === statusFilter);
  }, [rawCases, statusFilter]);

  const canSeeMargin = data?.can_see_margin ?? summary.can_see_margin;

  const statement = summary.total_activated === 0
    ? `During ${range.label}, no service cases were activated.`
    : `During ${range.label}, ${summary.total_activated} cases were activated, ${summary.running_cases} are running, ${summary.ended_cases} have ended${canSeeMargin && summary.total_margin != null ? `, and the total margin is ${inr(summary.total_margin)} (${summary.margin_pct}%)` : ''}.`;

  const STATUS_TABS = [
    ['all', `All (${rawCases.length})`],
    ['running', `Running (${summary.running_cases || 0})`],
    ['ended', `Ended (${summary.ended_cases || 0})`],
    ['paused', `Paused (${summary.paused_cases || 0})`],
  ];

  return (
    <div className="col gap-16" style={{ maxWidth: 1200, margin: '0 auto', paddingBottom: 40 }}>
      <PageHead
        title="Activated Cases Dashboard"
        sub="Cases where home care services have actually started · distinct from call center intake"
      >
        <div className="row gap-8" style={{ alignItems: 'center' }}>
          {preset === 'custom' && (
            <Button size="sm" icon="calendar" onClick={() => setCustomOpen(true)}>
              {range.label}
            </Button>
          )}
          <Segmented
            options={RANGE_OPTIONS}
            value={preset}
            onChange={(val) => {
              if (val === 'custom') setCustomOpen(true);
              setPreset(val);
            }}
          />
        </div>
      </PageHead>

      {customOpen && (
        <CustomRangeModal
          initialFrom={customFrom}
          initialTo={customTo}
          onClose={() => setCustomOpen(false)}
          onApply={(f, t) => {
            setCustomFrom(f);
            setCustomTo(t);
            setPreset('custom');
          }}
        />
      )}

      {dashLoad.error && <ErrorNote error={dashLoad.error} />}

      {/* Narrative Management Statement */}
      <Panel tight className="bg-subtle" style={{ borderLeft: '4px solid var(--accent, #0284c7)' }}>
        <div className="p-16">
          <div className="small muted mb-4" style={{ textTransform: 'uppercase', letterSpacing: '0.05em', fontWeight: 600 }}>
            Management Overview · {range.label}
          </div>
          <div style={{ fontSize: '1.15rem', fontWeight: 500, lineHeight: 1.5, color: 'var(--text, #0f172a)' }}>
            {dashLoad.loading ? 'Updating figures…' : statement}
          </div>
          {!canSeeMargin && (
            <div className="tiny muted mt-6">
              Commercial gross margins are confidential to SecondMedic operations and investigator accounts.
            </div>
          )}
        </div>
      </Panel>

      {/* KPI Cards */}
      <div className="kpis">
        <Kpi
          label="Total Activated"
          value={dashLoad.loading ? '…' : num(summary.total_activated)}
          detail={`Started during ${range.label}`}
          tone="ok"
          onClick={() => setStatusFilter('all')}
        />
        <Kpi
          label="Currently Running"
          value={dashLoad.loading ? '…' : num(summary.running_cases)}
          detail="Live ongoing home care"
          tone={summary.running_cases > 0 ? 'ok' : ''}
          onClick={() => setStatusFilter('running')}
        />
        <Kpi
          label="Stopped / Ended"
          value={dashLoad.loading ? '…' : num(summary.ended_cases)}
          detail="Service duration concluded"
          onClick={() => setStatusFilter('ended')}
        />
        <Kpi
          label="Paused Cases"
          value={dashLoad.loading ? '…' : num(summary.paused_cases)}
          detail="Temporarily on hold"
          tone={summary.paused_cases > 0 ? 'warn' : ''}
          onClick={() => setStatusFilter('paused')}
        />
        <Kpi
          label="Total Margin"
          value={
            dashLoad.loading
              ? '…'
              : canSeeMargin && summary.total_margin != null
              ? inr(summary.total_margin)
              : 'Confidential'
          }
          detail={
            canSeeMargin && summary.total_margin != null
              ? `${summary.margin_pct}% gross margin`
              : 'SecondMedic internal only'
          }
          tone={canSeeMargin && summary.total_margin > 0 ? 'ok' : ''}
        />
      </div>

      {/* Activated Cases Table */}
      <Panel
        title={`Activated Service Cases (${filteredCases.length})`}
        sub={`Cases activated between ${date(range.from)} and ${date(range.to)}`}
        actions={
          <Segmented
            options={STATUS_TABS}
            value={statusFilter}
            onChange={setStatusFilter}
          />
        }
      >
        {dashLoad.loading ? (
          <TableSkeleton rows={6} cols={6} />
        ) : filteredCases.length === 0 ? (
          <Empty title="No activated cases in this period">
            No home services started during {range.label}. Change the date range or check the Live Dashboard for call-center enquiries.
          </Empty>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Case No</th>
                  <th>Patient</th>
                  <th>Location</th>
                  <th>Activated At (IST)</th>
                  <th>Status</th>
                  <th>Services</th>
                  <th style={{ textAlign: 'right' }}>Selling Total</th>
                  {canSeeMargin && <th style={{ textAlign: 'right' }}>Margin</th>}
                </tr>
              </thead>
              <tbody>
                {filteredCases.map((c) => {
                  const loc = [
                    c.hospital_name,
                    c.hospital_building,
                    c.hospital_floor,
                    c.hospital_block,
                    c.hospital_ward,
                    c.hospital_bed ? `bed ${c.hospital_bed}` : '',
                  ].filter(Boolean).join(', ');

                  return (
                    <tr key={c.id}>
                      <td>
                        <Link to={`/cases/${c.id}`} style={{ fontWeight: 600, color: 'var(--accent, #0284c7)' }}>
                          {c.case_no}
                        </Link>
                      </td>
                      <td>
                        <div style={{ fontWeight: 500 }}>{c.patient_name || 'Patient'}</div>
                        {c.stage && <div className="tiny muted">Stage: {c.stage}</div>}
                      </td>
                      <td className="small" style={{ maxWidth: 220 }}>
                        {loc || <span className="muted">—</span>}
                      </td>
                      <td className="small" style={{ whiteSpace: 'nowrap' }}>
                        {dateTime(c.activated_at)}
                      </td>
                      <td>
                        {c.status_category === 'running' && <Badge kind="ok">Running</Badge>}
                        {c.status_category === 'ended' && <Badge kind="muted">Ended</Badge>}
                        {c.status_category === 'paused' && <Badge kind="warn">Paused</Badge>}
                        {!['running', 'ended', 'paused'].includes(c.status_category) && (
                          <Badge>{c.status_category || c.journey_state}</Badge>
                        )}
                      </td>
                      <td className="small" style={{ maxWidth: 220 }}>
                        {c.services_summary || <span className="muted">—</span>}
                      </td>
                      <td className="small" style={{ textAlign: 'right', whiteSpace: 'nowrap', fontWeight: 500 }}>
                        {c.selling_total != null ? inr(c.selling_total) : '—'}
                      </td>
                      {canSeeMargin && (
                        <td className="small" style={{ textAlign: 'right', whiteSpace: 'nowrap', fontWeight: 600 }}>
                          {c.can_see_margin && c.margin != null ? inr(c.margin) : <span className="muted">Confidential</span>}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
