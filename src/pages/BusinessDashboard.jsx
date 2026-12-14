// Business dashboard (/business, sidebar: below Live dashboard). Seniors only: an administrator, or a supervisor /
// Hinduja management / Hinduja clinical login the admin switched on (Settings > Side panels > Business dashboard).
// Data: business_dashboard() in 20261130170000_business_dashboard.sql. Tiles follow the client's sketch:
// total | ongoing | stopped | margin (B2C, B2B Hinduja | SecondMedic per partner) | collection | outstanding | top services.
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { rpc } from '../lib/db.js';
import { useLoad } from '../lib/hooks.js';
import { inr, num, pct, STAGE_LABEL, istDateStr, dateLong } from '../lib/fmt.js';
import { PageHead, Panel, Segmented, Select, Input, Field, Badge, Skeleton, TableSkeleton, Empty, ErrorNote } from '../components/ui.jsx';
import { Bars, HBars } from '../components/charts.jsx';

// One solid colour per tile, reused in that tile's section below.
const TONE = {
  total: '#0e5e57', ongoing: '#2d5577', stopped: '#a3362e', margin: '#8a6a12',
  collection: '#2f6b3a', outstanding: '#b3541e', services: '#3d4f7c', refund: '#8e44ad',
};

const DECLINE_LABEL = {
  price: 'Price too high', timing: 'Timing does not suit', chose_other_provider: 'Chose another provider',
  not_needed: 'No longer needed', no_reply: 'Stopped replying', other: 'Other',
};
const MODE_LABEL = { upi: 'UPI', cash: 'Cash', card: 'Card', neft: 'NEFT', imps: 'IMPS', cheque: 'Cheque', link: 'Payment link', online: 'Online', other: 'Other' };
// Whole rupees on the tiles (exact paise stay in the tables below).
const inr0 = (n) => inr(n, { decimals: 0 });
const label = (map, v) => map[v] || String(v || '').replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

function rangeFor(preset, from, to) {
  const today = istDateStr(0);
  const [y, m] = today.split('-').map(Number);
  const iso = (yy, mm, dd) => `${yy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  const last = (yy, mm) => new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  if (preset === 'last_month') { const py = m === 1 ? y - 1 : y, pm = m === 1 ? 12 : m - 1; return [iso(py, pm, 1), iso(py, pm, last(py, pm))]; }
  if (preset === 'quarter') { const qm = Math.floor((m - 1) / 3) * 3 + 1; return [iso(y, qm, 1), today]; }
  if (preset === 'year') { const fy = m >= 4 ? y : y - 1; return [iso(fy, 4, 1), today]; } // Indian financial year
  if (preset === 'custom') return [from <= to ? from : to, from <= to ? to : from];
  return [iso(y, m, 1), today];
}

function Tile({ tone, label: l, value, detail, onClick, text }) {
  return (
    <button type="button" className="bd-tile" style={{ '--tone': TONE[tone] }} onClick={onClick}>
      <span className="bd-tile-l">{l}</span>
      <span className={`bd-tile-v${text ? ' bd-tile-text' : ''}`}>{value ?? <span className="bd-sk" />}</span>
      <span className="bd-tile-d">{detail || ' '}</span>
    </button>
  );
}

const Section = ({ id, tone, title, sub, children, actions }) => (
  <section id={id} className="bd-section" style={{ '--tone': TONE[tone] }}>
    <Panel title={<div className="row gap-8"><span className="bd-swatch" aria-hidden="true" /><h3>{title}</h3></div>} sub={sub} actions={actions}>{children}</Panel>
  </section>
);

const Stat = ({ l, v, tone }) => (
  <div className="bd-stat"><span className="bd-stat-v" style={tone ? { color: TONE[tone] } : undefined}>{v}</span><span className="bd-stat-l">{l}</span></div>
);

export default function BusinessDashboard() {
  const nav = useNavigate();
  const [preset, setPreset] = useState('month');
  const [from, setFrom] = useState(() => istDateStr(-30));
  const [to, setTo] = useState(() => istDateStr(0));
  const [branch, setBranch] = useState('');
  const [pFrom, pTo] = useMemo(() => rangeFor(preset, from, to), [preset, from, to]);

  const load = useLoad(() => rpc('business_dashboard', { p_from: pFrom, p_to: pTo, p_branch: branch || null }),
    [pFrom, pTo, branch], ['cases', 'case_items', 'payments', 'workspaces']);
  const d = load.data;
  const c = d?.cases, m = d?.margin, col = d?.collection, out = d?.outstanding, rf = d?.refunds;
  const completed = rf?.completed, pending = rf?.pending;
  const go = (id) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const shareSet = m && m.hinduja_share_pct != null;
  const partners = d?.partners || [];

  return (
    <div className="bd">
      <PageHead title="Business dashboard" sub={`Hinduja Care@Home with SecondMedic · ${dateLong(pFrom)} to ${dateLong(pTo)}${branch ? ` · ${branch}` : ''}`}>
        <Segmented value={preset} onChange={setPreset} options={[['month', 'This month'], ['last_month', 'Last month'], ['quarter', 'This quarter'], ['year', 'This FY'], ['custom', 'Custom']]} />
        <Select value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="All branches" options={(d?.branches || []).map((b) => [b, b])} aria-label="Branch" />
      </PageHead>
      {preset === 'custom' && (
        <div className="row wrap gap-12 mb-12">
          <Field label="From"><Input type="date" value={from} max={istDateStr(0)} onChange={(e) => setFrom(e.target.value)} /></Field>
          <Field label="To"><Input type="date" value={to} max={istDateStr(0)} onChange={(e) => setTo(e.target.value)} /></Field>
        </div>
      )}
      <ErrorNote error={load.error} />

      <div className="bd-tiles">
        <Tile tone="total" label="Total cases" value={c && num(c.total)} detail={c && `${num(c.closed)} closed in period`} onClick={() => go('bd-cases')} />
        <Tile tone="ongoing" label="Ongoing cases" value={c && num(c.ongoing)} detail={c && `${pct(c.total ? (100 * c.ongoing) / c.total : null)} of all cases`} onClick={() => go('bd-cases')} />
        <Tile tone="stopped" label="Stopped cases" value={c && num(c.stopped)} detail={c && `${num(c.cancelled)} cancelled · ${num(c.declined)} declined quote`} onClick={() => go('bd-cases')} />
        <Tile tone="collection" label="Collection" value={col && inr0(col.amount)} detail={col && `${num(col.payments)} payments`} onClick={() => go('bd-money')} />
        <Tile tone="outstanding" label="Outstanding" value={out && inr0(out.amount)} detail={out && `${num(out.cases)} cases still owe`} onClick={() => go('bd-money')} />
        <Tile text tone="services" label="Top service" value={d && (d.top_services[0]?.service || 'None yet')} detail={d?.top_services[0] && `${inr0(d.top_services[0].revenue)} · ${num(d.top_services[0].bookings)} bookings`} onClick={() => go('bd-services')} />
        <Tile tone="refund" label="Refund" value={pending && inr0(pending.amount)} detail={completed && pending && `${inr0(completed.amount)} refunded · ${num(pending.cases)} pending`} onClick={() => go('bd-refunds')} />
        <Tile tone="margin" label="Margin" value={m && inr0(m.margin)} detail={m && (m.margin_pct != null ? `${pct(m.margin_pct, 1)} of B2C billing` : 'No costed bookings yet')} onClick={() => go('bd-margin')} />
      </div>

      <div id="bd-cases" className="bd-grid-3 mt-16">
        <Section tone="total" title="Cases opened" sub="New cases per day in the period">
          {d ? (c.total ? <Bars data={d.cases_daily} x="d" y="n" height={120} labelEvery={Math.max(1, Math.ceil(d.cases_daily.length / 8))} colors={[TONE.total]} /> : <Empty title="No cases opened in this period" />) : <Skeleton lines={5} />}
        </Section>
        <Section tone="ongoing" title="Ongoing by stage" sub="Open cases from this period, where they stand now">
          {d ? (d.ongoing_by_stage.length
            ? <HBars data={d.ongoing_by_stage.map((s) => ({ ...s, stage: STAGE_LABEL[s.stage] || s.stage }))} label="stage" value="n" color={TONE.ongoing} format={num} />
            : <Empty title="Nothing ongoing" />) : <Skeleton lines={5} />}
        </Section>
        <Section tone="stopped" title="Stopped cases" sub="Patient did not want the service: reasons given">
          {d ? (d.stop_reasons.length
            ? <HBars data={d.stop_reasons.map((r) => ({ ...r, reason: label(DECLINE_LABEL, r.reason) }))} label="reason" value="n" color={TONE.stopped} format={num} />
            : <Empty title="No stopped cases" />) : <Skeleton lines={5} />}
        </Section>
      </div>

      <div id="bd-money" className="bd-grid-2 mt-12">
        <Section tone="collection" title="Collection" sub="Payments received in the period">
          {!d ? <Skeleton lines={6} /> : (
            <>
              <div className="bd-stats">
                <Stat l="Collected" v={inr0(col.amount)} tone="collection" />
                <Stat l="Into Hinduja account" v={inr0(col.to_hinduja)} />
                <Stat l="Into SecondMedic account" v={inr0(col.to_secondmedic)} />
              </div>
              {col.payments > 0 ? (
                <>
                  <div className="mt-12"><Bars data={col.daily} x="d" y="amount" height={100} format={inr} labelEvery={Math.max(1, Math.ceil(col.daily.length / 8))} colors={[TONE.collection]} /></div>
                  <div className="mt-12"><HBars data={col.by_mode.map((x) => ({ ...x, mode: label(MODE_LABEL, x.mode) }))} label="mode" value="amount" format={inr} color={TONE.collection} sub={(x) => `· ${x.n}`} /></div>
                </>
              ) : <Empty title="No payments in this period" />}
            </>
          )}
        </Section>
        <Section tone="outstanding" title="Outstanding" sub="Still owed today on confirmed bookings, by days since booking">
          {!d ? <Skeleton lines={6} /> : (
            <>
              <div className="bd-stats">
                <Stat l="Outstanding" v={inr0(out.amount)} tone="outstanding" />
                <Stat l="Cases" v={num(out.cases)} />
              </div>
              {out.cases > 0 ? (
                <>
                  <div className="mt-12"><HBars data={out.ageing} label="label" value="amount" format={inr} color={TONE.outstanding} sub={(x) => `· ${x.n} cases`} /></div>
                  <div className="table-wrap mt-12"><table className="t bd-table">
                    <thead><tr><th>Case</th><th>Branch</th><th className="right">Billed</th><th className="right">Due</th><th className="right">Days</th></tr></thead>
                    <tbody>{out.top.map((r) => (
                      <tr key={r.id} className="click" onClick={() => nav(`/cases/${r.id}`)}>
                        <td className="mono">{r.case_no || '–'}</td><td>{r.branch || '–'}</td>
                        <td className="right mono">{inr(r.total)}</td><td className="right mono">{inr(r.due)}</td><td className="right mono">{num(r.age_days)}</td>
                      </tr>
                    ))}</tbody>
                  </table></div>
                </>
              ) : <Empty title="Nothing outstanding" />}
            </>
          )}
        </Section>
      </div>

      <div id="bd-services" className="mt-12">
        <Section tone="services" title="Top services" sub="By billed value on bookings confirmed in the period">
          {!d ? <TableSkeleton rows={5} cols={4} /> : d.top_services.length ? (
            <div className="bd-grid-2">
              <HBars data={d.top_services} label="service" value="revenue" format={inr} color={TONE.services} sub={(x) => `· ${x.bookings} bookings`} />
              <div className="table-wrap"><table className="t bd-table">
                <thead><tr><th>Service</th><th className="right">Bookings</th><th className="right">Units</th><th className="right">Billed</th></tr></thead>
                <tbody>{d.top_services.map((s) => (
                  <tr key={s.service}><td>{s.service}</td><td className="right mono">{num(s.bookings)}</td><td className="right mono">{num(s.qty)}</td><td className="right mono">{inr(s.revenue)}</td></tr>
                ))}</tbody>
              </table></div>
            </div>
          ) : <Empty title="No bookings confirmed in this period" />}
        </Section>
      </div>

      <div id="bd-refunds" className="bd-grid-2 mt-12">
        <Section tone="refund" title="Completed refund" sub="Refunds paid back to patients in this period">
          {!d ? <Skeleton lines={4} /> : (
            <>
              <div className="bd-stats">
                <Stat l="Cases" v={num(completed.cases)} tone="refund" />
                <Stat l="Refunded" v={inr0(completed.amount)} tone="refund" />
              </div>
              {completed.cases > 0 ? (
                <div className="table-wrap mt-12"><table className="t bd-table">
                  <thead><tr><th>Case</th><th>Branch</th><th className="right">Refunded</th><th className="right">Txn ref</th><th className="right">Date</th></tr></thead>
                  <tbody>{completed.list.map((r) => (
                    <tr key={r.id} className="click" onClick={() => nav(`/cases/${r.id}`)}>
                      <td className="mono">{r.case_no || '–'}</td><td>{r.branch || '–'}</td>
                      <td className="right mono">{inr(r.amount)}</td><td className="mono small">{r.txn_ref || '–'}</td><td className="right mono">{r.d || '–'}</td>
                    </tr>
                  ))}</tbody>
                </table></div>
              ) : <Empty title="No refunds paid back in this period" />}
            </>
          )}
        </Section>
        <Section tone="refund" title="Pending refund" sub="Money still owed back to patients as of today, largest first">
          {!d ? <Skeleton lines={4} /> : (
            <>
              <div className="bd-stats">
                <Stat l="Cases" v={num(pending.cases)} tone="refund" />
                <Stat l="Refund due" v={inr0(pending.amount)} tone="refund" />
              </div>
              {pending.cases > 0 ? (
                <div className="table-wrap mt-12"><table className="t bd-table">
                  <thead><tr><th>Case</th><th>Branch</th><th className="right">Collected</th><th className="right">Refund due</th><th className="right">Days waiting</th></tr></thead>
                  <tbody>{pending.list.map((r) => (
                    <tr key={r.id} className="click" onClick={() => nav(`/cases/${r.id}`)}>
                      <td className="mono">{r.case_no || '–'}</td><td>{r.branch || '–'}</td>
                      <td className="right mono">{inr(r.collected)}</td><td className="right mono">{inr(r.due)}</td><td className="right mono">{num(r.age_days)}</td>
                    </tr>
                  ))}</tbody>
                </table></div>
              ) : <Empty title="No pending refunds" />}
            </>
          )}
        </Section>
      </div>

      <div id="bd-margin" className="mt-12">
        <Section tone="margin" title="Margin" sub="Bookings confirmed in the period. Gross margin = patient billing after discount minus partner cost; not cash received.">
          {!d ? <TableSkeleton rows={5} cols={5} /> : (
            <div className="bd-margin">
              <div className="bd-margin-col">
                <div className="bd-head">B2C · patient billing</div>
                <div className="bd-stats">
                  <Stat l="Billed to patients" v={inr0(m.b2c_net_selling)} tone="margin" />
                  <Stat l="Bookings" v={num(m.bookings)} />
                  <Stat l="Partner cost (B2B)" v={inr0(m.b2b_buying)} />
                  <Stat l="Gross margin" v={m.margin_pct != null ? pct(m.margin_pct, 1) : '–'} tone="margin" />
                </div>
                {(m.incomplete_lines > 0 || m.assumed_lines > 0) && (
                  <div className="tiny muted mt-8">
                    {m.incomplete_lines > 0 && <>{num(m.incomplete_lines)} service lines left out (cost, unit or GST basis not settled). </>}
                    {m.assumed_lines > 0 && <>{num(m.assumed_lines)} lines use the assumed SecondMedic share (no partner rate yet).</>}
                  </div>
                )}
              </div>

              <div className="bd-margin-col">
                <div className="bd-head">B2B · Hinduja Hospitals (client)</div>
                <div className="bd-stats">
                  <Stat l={shareSet ? `Hinduja share · ${pct(m.hinduja_share_pct, 0)} of margin` : 'Hinduja share not set'} v={shareSet ? inr(m.hinduja_margin) : '–'} tone="total" />
                </div>
                {shareSet ? (
                  <table className="t bd-table mt-8"><thead><tr><th>Partner</th><th className="right">Hinduja share</th></tr></thead>
                    <tbody>{partners.map((v) => <tr key={v.partner_id || 'none'}><td>{v.partner}</td><td className="right mono">{inr(v.hinduja_margin)}</td></tr>)}</tbody>
                  </table>
                ) : <div className="tiny muted mt-8">The platform admin sets Hinduja's agreed share in Settings &gt; Side panels &gt; Business dashboard. Until then the whole margin shows under SecondMedic.</div>}
              </div>

              <div className="bd-margin-col bd-wide">
                <div className="bd-head">B2B · SecondMedic, margin per partner</div>
                <div className="bd-stats"><Stat l="SecondMedic margin" v={inr0(m.sm_margin)} tone="collection" /></div>
                {partners.length ? (
                  <div className="table-wrap"><table className="t bd-table mt-8">
                    <thead><tr><th>Partner</th><th className="right">Bookings</th><th className="right">Billed</th><th className="right">Partner cost</th><th className="right">SecondMedic margin</th><th className="right">Margin %</th></tr></thead>
                    <tbody>{partners.map((v) => (
                      <tr key={v.partner_id || 'none'}>
                        <td>{v.partner}{v.assumed_lines > 0 && <> <Badge kind="warn" title="Some lines are costed at the assumed SecondMedic share">Assumed</Badge></>}</td>
                        <td className="right mono">{num(v.bookings)}</td>
                        <td className="right mono">{inr(v.net_selling)}</td>
                        <td className="right mono">{inr(v.buying)}</td>
                        <td className="right mono">{inr(v.sm_margin)}</td>
                        <td className="right mono">{pct(v.margin_pct, 1)}</td>
                      </tr>
                    ))}</tbody>
                  </table></div>
                ) : <Empty title="No bookings confirmed in this period" />}
              </div>
            </div>
          )}
        </Section>
      </div>
      <div className="small faint mt-12">Times and dates in IST. Updates live as cases and payments change.</div>
    </div>
  );
}
