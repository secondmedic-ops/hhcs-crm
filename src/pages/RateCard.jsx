// Settings > Rate card: selling rates (B2C, Hinduja-approved), buying rates (B2B, what SecondMedic pays each provider)
// and Import rates (Excel / CSV: map columns, server check and preview, then submit). Buying rates are confidential:
// the database returns them only to SecondMedic supervisors, coordinators and the platform admin.
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import * as XLSX from 'xlsx';
import { RATE_FIELDS as FIELDS, mapRateHeaders as autoMap, sheetCategory } from '../../cloudflare/src/domain/rate-sheet.ts';
import { db, q, rpc } from '../lib/db.js';
import { useLoad } from '../lib/hooks.js';
import { SERVICE_GROUPS, serviceGroup } from '../lib/service-groups.js';
import ServiceSelect from '../components/ServiceSelect.jsx';
import { roleAllows, useAuth } from '../lib/auth.jsx';
import { inr, dateTime, dateLong, ago, istDateStr } from '../lib/fmt.js';
import {
  deriveUnit,
  deriveCode,
  parseUnitText,
  cleanServiceName,
  buildSheetContext,
  KNOWN_UNITS,
  normText,
} from '../../cloudflare/src/domain/rate-parser.ts';
import {
  Panel, Badge, Button, Modal, Field, Input, Select, Textarea, Segmented, Kpi, TableSkeleton, Skeleton, Empty, ErrorNote, useAction,
} from '../components/ui.jsx';

function normKey(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

const VENDOR_COL_MAP = {
  service_code: ['servicecode', 'service_code', 'code', 'itemcode', 'item_code', 'serviceequipment', 'service_equipment'],
  service_name: ['servicename', 'service_name', 'name', 'description', 'itemname', 'item_name', 'service/equipment'],
  variant: ['variant', 'type'],
  unit: ['unit', 'billingunit', 'billing_unit', 'uom'],
  b2c: ['vendorpriceb2c', 'vendor_price_b2c', 'b2c', 'sellingprice', 'selling_price', 'patientprice', 'patient_price', 'rate', 'vendorprice', 'vendor_price'],
  b2c_tax: ['b2cgstbasis', 'b2c_gst_basis', 'b2c_tax', 'gstbasisb2c', 'gst_basis_b2c'],
  b2b: ['buyingrateb2b', 'buying_rate_b2b', 'b2b', 'buyingrate', 'buying_rate', 'costprice', 'cost_price'],
  b2b_tax: ['b2bgstbasis', 'b2b_gst_basis', 'b2b_tax', 'gstbasisb2b', 'gst_basis_b2b'],
  effective_from: ['effectivefrom', 'effective_from', 'fromdate', 'from_date', 'effectivedate', 'effective_date'],
};

function findCol(row, keys) {
  const normRow = {};
  for (const k of Object.keys(row)) {
    normRow[normKey(k)] = row[k];
  }
  for (const key of keys) {
    if (normRow[key] !== undefined && normRow[key] !== '') return normRow[key];
  }
  return '';
}

function findVendorCol(row, provider) {
  const normRow = {};
  for (const k of Object.keys(row)) {
    normRow[normKey(k)] = k;
  }
  const provCode = normKey(provider.code);
  const provName = normKey(provider.name);
  for (const [normKey_, origKey] of Object.entries(normRow)) {
    if (normKey_.includes(provCode) || normKey_.includes(provName)) {
      return origKey;
    }
  }
  return null;
}

function resolveService(row, services, mappedCols) {
  const codeVal = mappedCols.service_code ? String(row[mappedCols.service_code] || '').trim() : '';
  const nameVal = mappedCols.service_name ? String(row[mappedCols.service_name] || '').trim() : '';
  const unitVal = mappedCols.unit ? String(row[mappedCols.unit] || '').trim() : '';
  const variantVal = mappedCols.variant ? String(row[mappedCols.variant] || '').trim() : '';

  if (codeVal) {
    const match = services.find(s => s.code === codeVal);
    if (match) return { service: match, matchedBy: 'code' };
  }
  if (nameVal) {
    const exact = services.find(s => s.name.toLowerCase() === nameVal.toLowerCase());
    if (exact) return { service: exact, matchedBy: 'name' };
    const partial = services.filter(s => s.name.toLowerCase().includes(nameVal.toLowerCase()) || nameVal.toLowerCase().includes(s.name.toLowerCase()));
    if (partial.length === 1) return { service: partial[0], matchedBy: 'name_partial' };
    if (partial.length > 1 && unitVal) {
      const withUnit = partial.filter(s => s.unit && s.unit.toLowerCase() === unitVal.toLowerCase());
      if (withUnit.length === 1) return { service: withUnit[0], matchedBy: 'name_unit' };
    }
    if (partial.length > 0) return { service: null, matchedBy: 'ambiguous', candidates: partial };
  }
  return { service: null, matchedBy: 'none' };
}

export const RATE_MANAGERS = ['supervisor', 'admin', 'dispatcher'];
const BUYING_VIEWERS = ['supervisor', 'coordinator', 'admin'];
const CAT = { lab: 'Sample collection', xray: 'Portable X-ray', ecg: 'ECG at home', visit: 'Visit charges', nursing: 'Nursing', physio: 'Physiotherapy',
  beds: 'Hospital beds', eldercare: 'Elder care', homecare: 'Other home care', equipment: 'Equipment', icu: 'ICU setup', consumables: 'Consumables', other: 'Other',
  caretaker_attendant: 'Caretaker / Attendant', ambulance: 'Ambulance' };
const GST = { incl_gst: 'Includes GST', excl_gst: 'GST extra', no_gst: 'No GST charged' };
const GST_OPTS = Object.entries(GST);
const day = (d) => (d ? dateLong(`${String(d).slice(0, 10)}T00:00:00+05:30`) : '–');
const STATUS = { new: ['info', 'New'], changed: ['warn', 'Changed'], unchanged: ['', 'Unchanged'] };
const BY_CATEGORY = '*category';

export function RatesTab() {
  const { profile } = useAuth();
  const [sp, setSp] = useSearchParams();
  const views = [
    ['selling', 'Selling rates (B2C)', null],
    ['vendor', 'Vendor prices', null],
    ['buying', 'Buying rates (B2B)', BUYING_VIEWERS],
    ['import', 'Import rates', RATE_MANAGERS],
  ].filter(([, , roles]) => !roles || roleAllows(roles, profile.role));
  const view = views.some(([k]) => k === sp.get('view')) ? sp.get('view') : 'selling';
  return (
    <div className="col gap-12">
      {views.length > 1 && <div className="row"><Segmented value={view} onChange={(v) => setSp({ tab: 'rates', view: v }, { replace: true })} options={views.map(([k, l]) => [k, l])} /></div>}
      {view === 'selling' && <SellingRates />}
      {view === 'vendor' && <VendorPrices />}
      {view === 'buying' && <BuyingRates />}
      {view === 'import' && <ImportRates />}
    </div>
  );
}

// ------------------------------------------------------------------ selling (B2C)
function SellingRates() {
  const { can } = useAuth();
  const editor = can('supervisor', 'admin');
  const [cat, setCat] = useState('');
  const [req, setReq] = useState(null);
  const svc = useLoad(() => q(db.from('services').select('*').order('category').order('code')), [], ['services']);
  const sched = useLoad(() => q(db.from('service_price_history').select('id,service_id,price,tax_basis,effective_from').eq('status', 'scheduled').order('effective_from')), [], ['service_price_history']);
  const pend = useLoad(() => (can('supervisor', 'coordinator', 'client_manager', 'admin')
    ? q(db.from('v_approvals').select('id,kind,title,payload,status,requested_at,requested_by_name,decided_at,decision_note').in('kind', ['rate_change', 'rate_import']).order('requested_at', { ascending: false }).limit(10))
    : Promise.resolve([])), [], ['approvals']);
  const rows = (svc.data || []).filter((s) => !cat || serviceGroup(s) === cat);
  const byId = Object.fromEntries((svc.data || []).map((s) => [s.id, s]));
  return (
    <div className="grid g-main-side">
      <Panel tight title={<div className="panel-pills-scroll"><Segmented value={cat} onChange={setCat} options={[['', 'All'], ...SERVICE_GROUPS]} /></div>}
        actions={<span className="small muted">{rows.length} services</span>}>
        <ErrorNote error={svc.error} />
        {svc.loading ? <TableSkeleton rows={10} cols={8} /> : rows.length ? (
          <div className="table-wrap"><table className="t">
            <thead><tr><th>Code</th><th>Service</th><th>Unit</th><th className="num">Price</th><th>GST</th><th className="num">TAT</th><th className="num">Ver.</th><th>Approved</th>{editor && <th />}</tr></thead>
            <tbody>{rows.map((s) => (
              <tr key={s.id} className={s.active ? '' : 'muted'}>
                <td className="mono small">{s.code}</td>
                <td>{s.name}{!s.active && <> <Badge>inactive</Badge></>}{s.description && <div className="tiny muted">{s.description}</div>}<div className="tiny muted">{CAT[s.category] || s.category}</div></td>
                <td className="small nowrap">per {s.unit}</td>
                <td className="num">{Number(s.price) > 0 ? inr(s.price) : <span className="warn-text tiny">Not priced</span>}</td>
                <td className="small nowrap">{GST[s.tax_basis] || <span className="faint">Not confirmed</span>}</td>
                <td className="num">{s.tat_hours ? `${s.tat_hours} h` : '–'}</td>
                <td className="num">v{s.version}</td>
                <td className="nowrap small">{s.approved_at ? dateTime(s.approved_at) : <Badge kind="warn">Not approved</Badge>}</td>
                {editor && <td className="right"><Button size="xs" onClick={() => setReq(s)}>Request change</Button></td>}
              </tr>
            ))}</tbody>
          </table></div>
        ) : <Empty title="No services in this category" />}
      </Panel>
      <div className="col gap-12">
        <Panel title="Locked rate card">
          <div className="small">Selling prices change only after Hinduja approval; there is no free-text price field anywhere in the CRM. A quote copies the price, version, unit and GST basis at the moment a service is added, and keeps them when the rate card changes later. A draft quote can be refreshed on purpose from the case.</div>
          {editor && <div className="tiny faint mt-8">Use Request change on a row, or Import rates for a whole sheet. Hinduja management approves or rejects in Approvals.</div>}
        </Panel>
        <Panel title="Approved, starting later" tight>
          {sched.loading ? <div className="panel-body"><Skeleton lines={2} /></div> : sched.data?.length ? sched.data.map((h) => (
            <div key={h.id} className="list-row">
              <div className="grow small"><span className="mono">{byId[h.service_id]?.code}</span> {byId[h.service_id]?.name}<div className="tiny muted">{GST[h.tax_basis] || 'GST basis kept'}</div></div>
              <div className="right small"><div className="mono strong">{inr(h.price)}</div><div className="tiny muted">from {day(h.effective_from)}</div></div>
            </div>
          )) : <Empty title="No scheduled selling prices" />}
        </Panel>
        <Panel title="Price change requests" tight>
          {pend.loading ? <div className="panel-body"><Skeleton lines={3} /></div> : pend.data?.length ? pend.data.map((a) => (
            <div key={a.id} className="list-row" style={{ alignItems: 'flex-start' }}>
              <div className="grow">
                <div className="small">{a.title}</div>
                <div className="tiny muted">{a.requested_by_name || '–'} · {ago(a.requested_at)}{a.payload?.reason ? ` · ${a.payload.reason}` : ''}</div>
              </div>
              <Badge kind={a.status === 'approved' ? 'ok' : a.status === 'pending' ? 'warn' : a.status === 'rejected' ? 'danger' : ''}>{a.status}</Badge>
            </div>
          )) : <Empty title="No price change requests" />}
        </Panel>
      </div>
      {req && <RateChange s={req} onClose={() => setReq(null)} onDone={() => { setReq(null); pend.reload(); }} />}
    </div>
  );
}

function RateChange({ s, onClose, onDone }) {
  const [price, setPrice] = useState(String(s.price));
  const [reason, setReason] = useState('');
  const [run, busy] = useAction();
  const n = Number(price);
  const ok = price !== '' && n >= 0 && n !== Number(s.price) && reason.trim().length >= 5;
  const send = () => run(async () => { await rpc('request_rate_change', { p_service: s.id, p_new_price: n, p_reason: reason.trim() }); onDone(); }, 'Sent to Hinduja management for approval');
  return (
    <Modal title={`Request price change · ${s.code}`} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" onClick={send} disabled={!ok || busy}>Send for approval</Button></>}>
      <div className="small mb-12">{s.name} · per {s.unit} · current price <span className="mono strong">{inr(s.price)}</span> · v{s.version}</div>
      <div className="form-grid">
        <Field label="Proposed price (₹)"><Input type="number" min="0" step="1" className="mono" value={price} onChange={(e) => setPrice(e.target.value)} autoFocus /></Field>
        <Field label="Change"><Input disabled className="mono" value={price === '' ? '–' : `${n >= s.price ? '+' : ''}${inr(n - s.price)} (${s.price ? (((n - s.price) / s.price) * 100).toFixed(1) : '–'}%)`} /></Field>
        <Field label="Reason" className="span2" hint="seen by the approver"><Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Lab partner revised reagent cost from 1 November" /></Field>
      </div>
      <div className="tiny faint mt-8">The price stays unchanged until Hinduja approves. Open quotes keep the price they were created with.</div>
    </Modal>
  );
}

// ------------------------------------------------------------------ vendor selling prices
function VendorPrices() {
  const { profile, can } = useAuth();
  const isProvider = profile?.role === 'provider';
  const manager = can('coordinator', 'supervisor', 'admin') && !isProvider;
  // Uploading / downloading a vendor's price sheet is administrator only.
  const adminVendor = can('administrator') && !isProvider;
  const today = istDateStr(0);

  const [groupBy, setGroupBy] = useState('service');
  const [prov, setProv] = useState(isProvider ? (profile?.provider_id || '') : '');
  const [cat, setCat] = useState('');
  const [timing, setTiming] = useState('active');
  const [find, setFind] = useState('');
  const [edit, setEdit] = useState(null);
  const [ending, setEnding] = useState(null);
  const [uploadModal, setUploadModal] = useState(false);

  const downloadPriceSheet = () => {
    const p = P[prov];
    if (!p) return;
    const wb = XLSX.utils.book_new();
    const rows = (svcs.data || []).filter((s) => s.active).map((s) => {
      const offer = (offers.data || []).find((o) => o.provider_id === prov && o.service_id === s.id && o.status === 'active' && o.effective_from <= today && (!o.effective_to || o.effective_to > today));
      return {
        'Service Code': s.code,
        'Service Name': s.name,
        'Variant': offer?.variant || 'Standard',
        'Unit': offer?.unit || s.unit,
        'Vendor price (B2C)': offer?.price ?? '',
        'B2C GST basis': offer?.tax_basis || s.tax_basis || 'incl_gst',
        'Buying rate (B2B)': '',
        'B2B GST basis': 'incl_gst',
        'Lead time (hours)': offer?.lead_time_hours || '',
        'Effective From': today,
      };
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Prices');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
      ['Instructions'],
      ['1. Edit Vendor price (B2C) or Buying rate (B2B) as needed.'],
      ['2. Empty price cell = leave price unchanged.'],
      ['3. Do not change Service Code or Unit.'],
    ]), 'Instructions');
    XLSX.writeFile(wb, `Vendor-price-sheet-${p.code}.xlsx`);
  };
  const offers = useLoad(() => q(db.from('vendor_offers').select('*').order('effective_from', { ascending: false }).range(0, 4999)), [], ['vendor_offers']);
  const svcs = useLoad(() => q(db.from('services').select('id,code,name,category,unit,price,tax_basis,active').order('code')), [], ['services']);
  const provs = useLoad(() => q(db.from('providers').select('id,code,name,active').order('code')), [], ['providers']);
  const zones = useLoad(() => q(db.from('zones').select('id,name,code').order('name')), [], ['zones']);

  const S = Object.fromEntries((svcs.data || []).map((s) => [s.id, s]));
  const P = Object.fromEntries((provs.data || []).map((p) => [p.id, p]));
  const Z = Object.fromEntries((zones.data || []).map((z) => [z.id, z.name]));

  const stateOf = (r) => {
    if (r.status === 'replaced') return ['', 'Replaced'];
    if (r.status === 'ended' || (r.effective_to && r.effective_to <= today)) return ['', 'Ended'];
    if (r.effective_from > today) return ['info', 'Starts later'];
    if (r.status === 'paused') return ['warn', 'Paused'];
    return ['ok', 'Active today'];
  };

  const f = find.trim().toLowerCase();
  const allRows = offers.data || [];

  const filtered = allRows.filter((r) => {
    const s = S[r.service_id] || {};
    const p = P[r.provider_id] || {};
    if (prov && r.provider_id !== prov) return false;
    if (cat && serviceGroup(s) !== cat) return false;

    if (timing === 'active') {
      if (r.status !== 'active' || r.effective_from > today || (r.effective_to && r.effective_to <= today)) return false;
    } else if (timing === 'scheduled') {
      if (r.status !== 'active' || r.effective_from <= today) return false;
    } else if (timing === 'ended') {
      if (!(r.status === 'ended' || r.status === 'replaced' || (r.effective_to && r.effective_to <= today))) return false;
    }

    if (f) {
      const match = `${s.code || ''} ${s.name || ''} ${p.code || ''} ${p.name || ''} ${r.variant || ''}`.toLowerCase();
      if (!match.includes(f)) return false;
    }

    return true;
  });

  return (
    <div className="col gap-12">
      <Panel
        tight
        title={
          <div className="row wrap items-center" style={{ gap: 8 }}>
            <Segmented value={groupBy} onChange={setGroupBy} options={[['service', 'By service'], ['vendor', 'By vendor']]} />
            <Segmented
              value={timing}
              onChange={setTiming}
              options={[['active', 'Active today'], ['scheduled', 'Starts later'], ['ended', 'Ended / Replaced'], ['all', 'All']]}
            />
            {!isProvider && (
              <Select
                value={prov}
                onChange={(e) => setProv(e.target.value)}
                options={[['', 'All vendors'], ...(provs.data || []).map((p) => [p.id, p.code + ' · ' + p.name])]}
                style={{ width: 180 }}
                aria-label="Filter vendor"
              />
            )}
            <Select
              value={cat}
              onChange={(e) => setCat(e.target.value)}
              options={[['', 'All categories'], ...SERVICE_GROUPS]}
              style={{ width: 180 }}
              aria-label="Filter category"
            />
            <Input
              placeholder="Search code, name, variant"
              value={find}
              onChange={(e) => setFind(e.target.value)}
              style={{ width: 200 }}
              aria-label="Search vendor offers"
            />
          </div>
        }
        actions={
          <div className="row gap-8 items-center">
            {prov && (
              <>
                {adminVendor && <Button size="sm" icon="download" onClick={downloadPriceSheet}>Download price sheet</Button>}
                {adminVendor && <Button size="sm" icon="upload" onClick={() => setUploadModal(true)}>Upload prices</Button>}
              </>
            )}
            {manager && <Button size="sm" kind="primary" icon="plus" onClick={() => setEdit({})}>Set vendor price</Button>}
          </div>
        }
        sub="Patient-facing selling prices by vendor. Each line on a case is priced according to the vendor chosen by the agent."
      >
        <ErrorNote error={offers.error} />
        {offers.loading || svcs.loading || provs.loading ? (
          <TableSkeleton rows={8} cols={9} />
        ) : filtered.length ? (
          <div className="table-wrap">
            <table className="t compact">
              <thead>
                <tr>
                  {groupBy === 'service' ? (
                    <>
                      <th>Service</th>
                      <th>Vendor</th>
                    </>
                  ) : (
                    <>
                      <th>Vendor</th>
                      <th>Service</th>
                    </>
                  )}
                  <th>Variant</th>
                  <th>Unit</th>
                  <th className="num">Patient price</th>
                  <th>GST</th>
                  <th>Lead time</th>
                  <th>Zones</th>
                  <th>From</th>
                  <th>To</th>
                  <th>State</th>
                  {manager && <th />}
                </tr>
              </thead>
              <tbody>
                {filtered.map((r) => {
                  const s = S[r.service_id] || {};
                  const p = P[r.provider_id] || {};
                  const [k, l] = stateOf(r);
                  const isEndingAllowed = r.status === 'active' && !(r.effective_to && r.effective_to <= today);
                  const zoneNames = (r.zone_ids || []).map((zid) => Z[zid] || zid).join(', ');
                  return (
                    <tr key={r.id} className={r.status === 'replaced' ? 'muted' : ''}>
                      {groupBy === 'service' ? (
                        <>
                          <td><span className="mono small">{s.code}</span> {s.name}{r.note && <div className="tiny muted">{r.note}</div>}</td>
                          <td className="mono small font-bold">{p.code || '–'}</td>
                        </>
                      ) : (
                        <>
                          <td className="mono small font-bold">{p.code || '–'}</td>
                          <td><span className="mono small">{s.code}</span> {s.name}{r.note && <div className="tiny muted">{r.note}</div>}</td>
                        </>
                      )}
                      <td className="small">{r.variant || '–'}</td>
                      <td className="small nowrap">per {r.unit}</td>
                      <td className="num font-bold">{inr(r.price)}</td>
                      <td className="small nowrap">{GST[r.tax_basis] || r.tax_basis || '–'}</td>
                      <td className="small">{r.lead_time_hours != null ? `${r.lead_time_hours}h` : '–'}</td>
                      <td className="small" title={zoneNames || 'All zones'}>{zoneNames ? (zoneNames.length > 20 ? zoneNames.slice(0, 20) + '…' : zoneNames) : <span className="faint">All</span>}</td>
                      <td className="small nowrap">{day(r.effective_from)}</td>
                      <td className="small nowrap">{r.effective_to ? day(r.effective_to) : <span className="faint">open</span>}</td>
                      <td><Badge kind={k}>{l}</Badge></td>
                      {manager && (
                        <td className="right nowrap">
                          {isEndingAllowed && (
                            <>
                              <Button
                                size="xs"
                                kind="ghost"
                                onClick={() => setEdit({ provider_id: r.provider_id, service_id: r.service_id, variant: r.variant, unit: r.unit, price: r.price, tax_basis: r.tax_basis, lead_time_hours: r.lead_time_hours })}
                              >
                                New price
                              </Button>
                              <Button size="xs" kind="ghost" onClick={() => setEnding(r)}>End</Button>
                            </>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty title="No vendor prices found">
            {manager ? 'Click "Set vendor price" to add the first vendor selling offer.' : 'No vendor prices match the current filters.'}
          </Empty>
        )}
      </Panel>

      {edit && (
        <SetVendorPrice
          init={edit}
          services={(svcs.data || []).filter((s) => s.active)}
          providers={(provs.data || []).filter((p) => p.active)}
          zones={zones.data || []}
          onClose={() => setEdit(null)}
          onDone={() => { setEdit(null); offers.reload(); }}
        />
      )}
      {ending && (
        <EndVendorPrice
          r={ending}
          label={`${P[ending.provider_id]?.code} · ${S[ending.service_id]?.code}${ending.variant ? ` (${ending.variant})` : ''}`}
          onClose={() => setEnding(null)}
          onDone={() => { setEnding(null); offers.reload(); }}
        />
      )}
      {uploadModal && P[prov] && (
        <UploadVendorPricesModal
          provider={P[prov]}
          services={(svcs.data || []).filter((s) => s.active)}
          onClose={() => setUploadModal(false)}
          onDone={() => { setUploadModal(false); offers.reload(); }}
        />
      )}
    </div>
  );
}

function UploadVendorPricesModal({ provider, services, onClose, onDone }) {
  const [file, setFile] = useState(null);
  const [sheetName, setSheetName] = useState('');
  const [sheets, setSheets] = useState([]);
  const [rawRows, setRawRows] = useState([]);
  const [check, setCheck] = useState(null);
  const [wb, setWb] = useState(null);
  const [run, busy] = useAction();
  const [mapping, setMapping] = useState({
    service_code: '',
    service_name: '',
    variant: '',
    unit: '',
    b2c_col: '',
    b2c_tax: '',
    b2b_col: '',
    b2b_tax: '',
    effective_from: '',
  });
  const [rateType, setRateType] = useState({}); // vendor col -> 'b2c' | 'b2b'
  const [serviceResolutions, setServiceResolutions] = useState({}); // rowIdx -> { service_id, matchedBy, candidates }
  const [colKey, setColKey] = useState(0); // forces re-map when mapping changes

  const detectCols = useMemo(() => {
    if (!rawRows.length) return [];
    return Object.keys(rawRows[0]).filter(k => k && String(k).trim() !== '');
  }, [rawRows]);

  const vendorCol = useMemo(() => findVendorCol(rawRows[0], provider), [rawRows, provider]);

  const handleFile = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setFile(f);
    const buf = await f.arrayBuffer();
    const wb = XLSX.read(buf);
    setWb(wb);
    setSheets(wb.SheetNames);
    const targetSheet = wb.SheetNames[0];
    setSheetName(targetSheet);
    const json = XLSX.utils.sheet_to_json(wb.Sheets[targetSheet], { defval: '' });
    setRawRows(json);
    setCheck(null);
    setMapping({
      service_code: '',
      service_name: '',
      variant: '',
      unit: '',
      b2c_col: '',
      b2c_tax: '',
      b2b_col: '',
      b2b_tax: '',
      effective_from: '',
    });
    setRateType({});
    setServiceResolutions({});
    setColKey(c => c + 1);
  };

  const changeSheet = (nextSheet) => {
    setSheetName(nextSheet);
    setCheck(null);
    if (wb && wb.Sheets[nextSheet]) {
      setRawRows(XLSX.utils.sheet_to_json(wb.Sheets[nextSheet], { defval: '' }));
    } else {
      setRawRows([]);
    }
    setMapping({
      service_code: '',
      service_name: '',
      variant: '',
      unit: '',
      b2c_col: '',
      b2c_tax: '',
      b2b_col: '',
      b2b_tax: '',
      effective_from: '',
    });
    setRateType({});
    setServiceResolutions({});
    setColKey(c => c + 1);
  };

  const autoMap = () => {
    if (!rawRows.length) return;
    const row0 = rawRows[0];
    const cols = detectCols;
    const normCols = {};
    for (const c of cols) normCols[normKey(c)] = c;

    const newMapping = { ...mapping };
    // service_code
    for (const k of VENDOR_COL_MAP.service_code) if (normCols[k]) { newMapping.service_code = normCols[k]; break; }
    // service_name
    for (const k of VENDOR_COL_MAP.service_name) if (normCols[k] && normCols[k] !== newMapping.service_code) { newMapping.service_name = normCols[k]; break; }
    // variant
    for (const k of VENDOR_COL_MAP.variant) if (normCols[k]) { newMapping.variant = normCols[k]; break; }
    // unit
    for (const k of VENDOR_COL_MAP.unit) if (normCols[k]) { newMapping.unit = normCols[k]; break; }
    // b2c
    for (const k of VENDOR_COL_MAP.b2c) if (normCols[k]) { newMapping.b2c_col = normCols[k]; break; }
    // b2c_tax
    for (const k of VENDOR_COL_MAP.b2c_tax) if (normCols[k]) { newMapping.b2c_tax = normCols[k]; break; }
    // b2b
    for (const k of VENDOR_COL_MAP.b2b) if (normCols[k]) { newMapping.b2b_col = normCols[k]; break; }
    // b2b_tax
    for (const k of VENDOR_COL_MAP.b2b_tax) if (normCols[k]) { newMapping.b2b_tax = normCols[k]; break; }
    // effective_from
    for (const k of VENDOR_COL_MAP.effective_from) if (normCols[k]) { newMapping.effective_from = normCols[k]; break; }

    // vendor-specific column
    const vCol = vendorCol;
    if (vCol && !normCols[vCol].includes('service') && !normCols[vCol].includes('code') && !normCols[vCol].includes('name')) {
      // Check if it looks like a rate column (contains rate/price/cost or is numeric-heavy)
      const sample = rawRows[1]?.[vCol];
      const looksLikeRate = sample !== undefined && sample !== '' && !isNaN(Number(sample));
      if (looksLikeRate) {
        // Require explicit B2B/B2C selection
      }
    }

    setMapping(newMapping);
    setColKey(c => c + 1);
  };

  const buildMappedRows = () => {
    return rawRows.map((r, idx) => {
      const res = serviceResolutions[idx];
      const svcCode = mapping.service_code ? String(r[mapping.service_code] || '').trim() : '';
      const svcName = mapping.service_name ? String(r[mapping.service_name] || '').trim() : '';
      const variant = mapping.variant ? String(r[mapping.variant] || '').trim() : 'Standard';
      const unit = mapping.unit ? String(r[mapping.unit] || '').trim() : '';

      let service_id = res?.service?.id || null;
      let matchedBy = res?.matchedBy || 'none';

      // If no resolution yet, try auto-resolve
      if (!service_id && (svcCode || svcName)) {
        const resolved = resolveService(r, services, mapping);
        if (resolved.service) {
          service_id = resolved.service.id;
          matchedBy = resolved.matchedBy;
        } else if (resolved.candidates) {
          matchedBy = 'ambiguous';
        }
      }

      // Determine rate type for vendor column
      let b2c = null, b2b = null, b2c_tax = 'incl_gst', b2b_tax = 'incl_gst';
      const vCol = vendorCol;

      if (vCol && r[vCol] !== undefined && r[vCol] !== '') {
        const val = Number(r[vCol]);
        if (!isNaN(val)) {
          const rt = rateType[vCol] || 'b2c';
          if (rt === 'b2c') {
            b2c = val;
            b2c_tax = mapping.b2c_tax ? String(r[mapping.b2c_tax] || 'incl_gst') : 'incl_gst';
          } else {
            b2b = val;
            b2b_tax = mapping.b2b_tax ? String(r[mapping.b2b_tax] || 'incl_gst') : 'incl_gst';
          }
        }
      } else {
        // Standard columns
        if (mapping.b2c_col && r[mapping.b2c_col] !== undefined && r[mapping.b2c_col] !== '') {
          b2c = Number(r[mapping.b2c_col]);
          b2c_tax = mapping.b2c_tax ? String(r[mapping.b2c_tax] || 'incl_gst') : 'incl_gst';
        }
        if (mapping.b2b_col && r[mapping.b2b_col] !== undefined && r[mapping.b2b_col] !== '') {
          b2b = Number(r[mapping.b2b_col]);
          b2b_tax = mapping.b2b_tax ? String(r[mapping.b2b_tax] || 'incl_gst') : 'incl_gst';
        }
      }

      return {
        row_num: idx + 2,
        service_code: svcCode,
        service_name: svcName,
        service_id,
        matchedBy,
        variant,
        unit,
        b2c,
        b2c_tax,
        b2b,
        b2b_tax,
        effective_from: mapping.effective_from ? String(r[mapping.effective_from] || istDateStr(0)) : istDateStr(0),
        _raw: r,
      };
    });
  };

  const mappedRows = useMemo(buildMappedRows, [rawRows, mapping, rateType, serviceResolutions, colKey, vendorCol, services]);

  const runCheck = () => run(async () => {
    if (!rawRows.length) throw new Error('No rows found in sheet');
    const serverRows = mappedRows.map(r => ({
      service_code: r.service_code,
      service_id: r.service_id,
      variant: r.variant || 'Standard',
      unit: r.unit,
      b2c: r.b2c,
      b2c_tax: r.b2c_tax,
      b2b: r.b2b,
      b2b_tax: r.b2b_tax,
      effective_from: r.effective_from,
    }));
    const res = await rpc('vendor_price_import_check', { p_provider: provider.id, p_rows: serverRows, p_options: {} });
    setCheck(res);
  }, 'Prices checked');

  const submitImport = () => run(async () => {
    const wb = XLSX.utils.book_new();
    const today = istDateStr(0);
    const backupRows = services.map((s) => ({
      'Service Code': s.code,
      'Service Name': s.name,
    }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(backupRows), 'Current Prices');
    XLSX.writeFile(wb, `Vendor-prices-backup-${provider.code}-${today}.xlsx`);

    const serverRows = mappedRows.map(r => ({
      service_code: r.service_code,
      service_id: r.service_id,
      variant: r.variant || 'Standard',
      unit: r.unit,
      b2c: r.b2c,
      b2c_tax: r.b2c_tax,
      b2b: r.b2b,
      b2b_tax: r.b2b_tax,
      effective_from: r.effective_from,
    }));
    await rpc('submit_vendor_price_import', { p_provider: provider.id, p_rows: serverRows, p_file_name: file.name, p_options: {} });
    onDone();
  }, 'Prices imported');

  const hasVendorCol = vendorCol && mapping.b2c_col === '' && mapping.b2b_col === '';
  const needsRateTypeSelection = hasVendorCol && rawRows.some(r => r[vendorCol] !== undefined && r[vendorCol] !== '' && !isNaN(Number(r[vendorCol])));
  const hasAmbiguous = mappedRows.some(r => r.matchedBy === 'ambiguous' || r.matchedBy === 'none' && (r.service_code || r.service_name));
  const hasUnresolved = mappedRows.some(r => !r.service_id && (r.service_code || r.service_name));
  const readyToSubmit = check?.ok && !hasAmbiguous && !hasUnresolved && (!needsRateTypeSelection || (rateType[vendorCol] && Object.keys(rateType).length > 0));

  return (
    <Modal title={`Upload prices · ${provider.code} (${provider.name})`} onClose={onClose}
      footer={<>
        <Button onClick={onClose}>Cancel</Button>
        <Button size="sm" kind="outline" onClick={autoMap} disabled={busy || !rawRows.length}>Auto-map columns</Button>
        {check && check.ok && readyToSubmit && (
          <Button kind="primary" disabled={busy} onClick={submitImport}>Download backup & Submit import</Button>
        )}
      </>}>
      <div className="col gap-12 small">
        <Field label="Price sheet file (.xlsx or .csv)">
          <input type="file" accept=".xlsx,.xls,.csv" onChange={handleFile} />
        </Field>
        {file && (
          <div className="row gap-8 items-center">
            <Field label="Worksheet">
              <Select value={sheetName} onChange={(e) => changeSheet(e.target.value)} options={sheets.map((s) => [s, s])} />
            </Field>
            <Button size="sm" kind="primary" disabled={busy || !rawRows.length} onClick={runCheck}>Check file</Button>
          </div>
        )}
        {rawRows.length > 0 && (
          <details className="small" open>
            <summary>Column mapping</summary>
            <div className="col gap-4 mt-4 p-8 bg-subtle radius-4">
              <div className="form-grid">
                <Field label="Service Code column">
                  <Select value={mapping.service_code} onChange={(e) => setMapping(m => ({ ...m, service_code: e.target.value }))} options={[['', '— auto —'], ...detectCols.map(c => [c, c])]} />
                </Field>
                <Field label="Service Name column">
                  <Select value={mapping.service_name} onChange={(e) => setMapping(m => ({ ...m, service_name: e.target.value }))} options={[['', '— auto —'], ...detectCols.map(c => [c, c])]} />
                </Field>
                <Field label="Variant column">
                  <Select value={mapping.variant} onChange={(e) => setMapping(m => ({ ...m, variant: e.target.value }))} options={[['', '— auto —'], ...detectCols.map(c => [c, c])]} />
                </Field>
                <Field label="Unit column">
                  <Select value={mapping.unit} onChange={(e) => setMapping(m => ({ ...m, unit: e.target.value }))} options={[['', '— auto —'], ...detectCols.map(c => [c, c])]} />
                </Field>
                <Field label="B2C column (patient price)">
                  <Select value={mapping.b2c_col} onChange={(e) => setMapping(m => ({ ...m, b2c_col: e.target.value }))} options={[['', '— auto —'], ...detectCols.map(c => [c, c])]} />
                </Field>
                <Field label="B2C GST basis column">
                  <Select value={mapping.b2c_tax} onChange={(e) => setMapping(m => ({ ...m, b2c_tax: e.target.value }))} options={[['', '— auto —'], ...detectCols.map(c => [c, c])]} />
                </Field>
                <Field label="B2B column (buying rate)">
                  <Select value={mapping.b2b_col} onChange={(e) => setMapping(m => ({ ...m, b2b_col: e.target.value }))} options={[['', '— auto —'], ...detectCols.map(c => [c, c])]} />
                </Field>
                <Field label="B2B GST basis column">
                  <Select value={mapping.b2b_tax} onChange={(e) => setMapping(m => ({ ...m, b2b_tax: e.target.value }))} options={[['', '— auto —'], ...detectCols.map(c => [c, c])]} />
                </Field>
                <Field label="Effective From column">
                  <Select value={mapping.effective_from} onChange={(e) => setMapping(m => ({ ...m, effective_from: e.target.value }))} options={[['', '— auto —'], ...detectCols.map(c => [c, c])]} />
                </Field>
              </div>
              {vendorCol && (
                <div className="mt-4 p-6 bg-info-subtle radius-4">
                  <div className="small strong">Detected vendor column: <span className="mono">{vendorCol}</span></div>
                  {needsRateTypeSelection && (
                    <div className="mt-4">
                      <label className="check inline">
                        <input type="radio" name={`rateType-${vendorCol}`} checked={rateType[vendorCol] === 'b2c'} onChange={() => setRateType(rt => ({ ...rt, [vendorCol]: 'b2c' }))} />
                        This column is <strong>B2C (patient selling price)</strong>
                      </label>
                      <label className="check inline" style={{marginLeft: 16}}>
                        <input type="radio" name={`rateType-${vendorCol}`} checked={rateType[vendorCol] === 'b2b'} onChange={() => setRateType(rt => ({ ...rt, [vendorCol]: 'b2b' }))} />
                        This column is <strong>B2B (buying rate)</strong>
                      </label>
                      <div className="tiny muted mt-2">Select exactly one. Vendor-name columns don't indicate B2B vs B2C.</div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </details>
        )}
        {rawRows.length > 0 && (
          <details className="small" open>
            <summary>Service resolution preview ({mappedRows.filter(r => r.service_id).length}/{mappedRows.length} resolved)</summary>
            <div className="mt-4 p-8 bg-subtle radius-4 max-h-60 overflow-auto">
              <table className="t compact small">
                <thead><tr><th>Row</th><th>Code</th><th>Name</th><th>Variant</th><th>Unit</th><th>Matched</th><th>B2C</th><th>B2B</th></tr></thead>
                <tbody>
                  {mappedRows.slice(0, 50).map((r, i) => (
                    <tr key={r.row_num} className={r.matchedBy === 'ambiguous' ? 'warn-bg' : r.matchedBy === 'none' && (r.service_code || r.service_name) ? 'danger-bg' : ''}>
                      <td>{r.row_num}</td>
                      <td className="mono">{r.service_code || '—'}</td>
                      <td>{r.service_name || '—'}</td>
                      <td>{r.variant || 'Standard'}</td>
                      <td>{r.unit || '—'}</td>
                      <td>
                        {r.matchedBy === 'code' && <Badge kind="ok">Code</Badge>}
                        {r.matchedBy === 'name' && <Badge kind="ok">Name</Badge>}
                        {r.matchedBy === 'name_partial' && <Badge kind="info">Partial</Badge>}
                        {r.matchedBy === 'name_unit' && <Badge kind="info">Name+Unit</Badge>}
                        {r.matchedBy === 'ambiguous' && <Badge kind="warn">Ambiguous</Badge>}
                        {r.matchedBy === 'none' && !r.service_code && !r.service_name && <span className="muted">—</span>}
                        {r.matchedBy === 'none' && (r.service_code || r.service_name) && <Badge kind="danger">No match</Badge>}
                      </td>
                      <td className="num">{r.b2c != null ? inr(r.b2c) : '—'}</td>
                      <td className="num">{r.b2b != null ? inr(r.b2b) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {mappedRows.length > 50 && <div className="tiny muted mt-4">Showing first 50 of {mappedRows.length} rows</div>}
            </div>
          </details>
        )}
        {check && (
          <div className="p-10 bg-subtle radius-4">
            <div><strong>Check result:</strong> {check.ok ? <Badge kind="ok">Passed validation</Badge> : <Badge kind="danger">Has errors</Badge>}</div>
            <div>Total rows checked: {check.rows?.length || 0}</div>
            {check.rows?.some((r) => (r.errors?.length || 0) > 0 || (r.warnings?.length || 0) > 0) && (
              <div className="col gap-6 mt-8">
                {check.rows.map((r) => (
                  (r.errors?.length || 0) > 0 || (r.warnings?.length || 0) > 0 ? (
                    <div key={r.row_num} className="small">
                      <strong>Row {r.row_num}{r.service_code ? ` · ${r.service_code}` : ''}</strong>
                      {r.errors?.map((e, i) => <div key={`e${i}`} className="danger-text">Error: {e}</div>)}
                      {r.warnings?.map((w, i) => <div key={`w${i}`} className="warn-text">Warning: {w}</div>)}
                    </div>
                  ) : null
                ))}
              </div>
            )}
            {needsRateTypeSelection && !rateType[vendorCol] && (
              <div className="warn-text mt-4">Select B2C or B2B for the vendor column to proceed.</div>
            )}
            {hasAmbiguous && (
              <div className="warn-text mt-4">Resolve ambiguous or unmatched services before submitting.</div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

function SetVendorPrice({ init, services, providers, zones, onClose, onDone }) {
  const [run, busy] = useAction();
  const today = istDateStr(0);
  const [f, setF] = useState({
    provider_id: init.provider_id || (providers[0]?.id || ''),
    service_id: init.service_id || '',
    variant: init.variant || '',
    unit: init.unit || '',
    price: init.price != null ? String(init.price) : '',
    tax_basis: init.tax_basis || 'incl_gst',
    lead_time_hours: init.lead_time_hours != null ? String(init.lead_time_hours) : '',
    zone_id: '',
    from: today,
    note: '',
  });

  const set = (k) => (e) => setF((prev) => ({ ...prev, [k]: e.target.value }));
  const s = services.find((x) => x.id === f.service_id);

  useEffect(() => {
    if (s && !f.unit) {
      setF((prev) => ({ ...prev, unit: s.unit || 'unit' }));
    }
  }, [s, f.unit]);

  const ok = f.provider_id && f.service_id && /^\d+(\.\d{1,2})?$/.test(f.price.trim()) && f.from && (f.unit || s?.unit);

  const save = () => run(async () => {
    await rpc('set_vendor_offer', {
      p: {
        provider_id: f.provider_id,
        service_id: f.service_id,
        variant: f.variant.trim() || null,
        unit: f.unit.trim() || s?.unit || 'unit',
        price: Number(f.price),
        tax_basis: f.tax_basis || null,
        lead_time_hours: f.lead_time_hours !== '' ? Number(f.lead_time_hours) : null,
        zone_ids: f.zone_id ? [f.zone_id] : null,
        effective_from: f.from,
        note: f.note.trim() || null,
      },
    });
    onDone();
  }, 'Vendor price saved');

  return (
    <Modal
      title="Set vendor price"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!ok || busy} onClick={save}>Save vendor price</Button>
        </>
      }
    >
      <div className="form-grid">
        <Field label="Vendor">
          <Select value={f.provider_id} onChange={set('provider_id')} placeholder="Choose vendor" options={providers.map((p) => [p.id, `${p.code} · ${p.name}`])} />
        </Field>
        <Field label="Service">
          <ServiceSelect services={services}
            value={f.service_id}
            onChange={(e) => {
              const sid = e.target.value;
              const chosen = services.find((x) => x.id === sid);
              setF((prev) => ({ ...prev, service_id: sid, unit: chosen?.unit || prev.unit }));
            }}
            placeholder="Choose service"
            labelFor={(x) => `${x.code} · ${x.name}${x.unit ? ` (${x.unit})` : ''}`}
          />
        </Field>
        <Field label="Variant" hint="optional, e.g. 12h day, Semi-fowler">
          <Input value={f.variant} onChange={set('variant')} placeholder="e.g. 12h Day shift" />
        </Field>
        <Field label="Unit" hint="defaults to service unit">
          <Input value={f.unit} onChange={set('unit')} placeholder="day, shift, month, visit..." />
        </Field>
        <Field label="Patient price (₹)">
          <Input className="mono" inputMode="decimal" value={f.price} onChange={set('price')} placeholder="0.00" />
        </Field>
        <Field label="GST basis">
          <Select value={f.tax_basis} onChange={set('tax_basis')} options={GST_OPTS} />
        </Field>
        <Field label="Effective from">
          <Input type="date" value={f.from} onChange={set('from')} />
        </Field>
        <Field label="Lead time (hours)" hint="SLA to start">
          <Input type="number" min="0" value={f.lead_time_hours} onChange={set('lead_time_hours')} placeholder="e.g. 24" />
        </Field>
        <Field label="Zone restriction" hint="optional, limit to a specific zone">
          <Select value={f.zone_id} onChange={set('zone_id')} placeholder="All zones (no restriction)" options={zones.map((z) => [z.id, z.name])} />
        </Field>
        <Field label="Internal note" className="span2">
          <Input value={f.note} onChange={set('note')} placeholder="e.g. Special contracted price for Q4" />
        </Field>
      </div>
      <div className="tiny faint mt-8">
        This is the selling price charged to the patient when this vendor is selected on a case line. A new price dated today or earlier takes effect immediately, closing any previous version for this vendor, service, and variant.
      </div>
    </Modal>
  );
}

function EndVendorPrice({ r, label, onClose, onDone }) {
  const [run, busy] = useAction();
  const [end, setEnd] = useState(istDateStr(1));
  return (
    <Modal
      title={`End vendor price · ${label}`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="danger" disabled={busy || !end} onClick={() => run(async () => {
            await rpc('set_vendor_offer', { p: { action: 'end', id: r.id, end_date: end } });
            onDone();
          }, 'Vendor price ended')}>End price</Button>
        </>
      }
    >
      <div className="small mb-12">{inr(r.price)} per {r.unit}, in force from {day(r.effective_from)}. From the end date, quotes will no longer see this offer.</div>
      <Field label="Last day + 1 (first day without this price)"><Input type="date" value={end} min={String(r.effective_from).slice(0, 10)} onChange={(e) => setEnd(e.target.value)} /></Field>
    </Modal>
  );
}

// ------------------------------------------------------------------ buying (B2B)
function BuyingRates() {
  const { can } = useAuth();
  const manager = can('supervisor', 'admin');
  const today = istDateStr(0);
  const [prov, setProv] = useState('');
  const [find, setFind] = useState('');
  const [hist, setHist] = useState(false);
  const [edit, setEdit] = useState(null);
  const [ending, setEnding] = useState(null);
  const rates = useLoad(() => q(db.from('provider_rates').select('*').order('effective_from', { ascending: false }).range(0, 4999)), [], ['provider_rates']);
  const svcs = useLoad(() => q(db.from('services').select('id,code,name,category,unit,price,tax_basis,active').order('code')), [], ['services']);
  const provs = useLoad(() => q(db.from('providers').select('id,code,name,active').order('code')), [], ['providers']);
  const S = Object.fromEntries((svcs.data || []).map((s) => [s.id, s]));
  const P = Object.fromEntries((provs.data || []).map((p) => [p.id, p]));
  const stateOf = (r) => (r.status === 'replaced' ? ['', 'Replaced'] : r.effective_from > today ? ['info', 'Starts later']
    : r.effective_to && r.effective_to <= today ? ['', 'Ended'] : ['ok', 'In force']);
  const f = find.trim().toLowerCase();
  const rows = (rates.data || []).filter((r) => (hist || (r.status === 'valid' && !(r.effective_to && r.effective_to <= today)))
    && (!prov || r.provider_id === prov)
    && (!f || `${S[r.service_id]?.code} ${S[r.service_id]?.name}`.toLowerCase().includes(f)))
    .sort((a, b) => (`${P[a.provider_id]?.code}${S[a.service_id]?.code}${a.effective_from}` < `${P[b.provider_id]?.code}${S[b.service_id]?.code}${b.effective_from}` ? -1 : 1));
  return (
    <div className="col gap-12">
      <Panel tight title={<div className="row wrap" style={{ gap: 8 }}>
          <Segmented value={prov} onChange={setProv} options={[['', 'All providers'], ...(provs.data || []).map((p) => [p.id, p.code])]} />
          <Input placeholder="Find service" value={find} onChange={(e) => setFind(e.target.value)} style={{ width: 180 }} aria-label="Find service" />
          <label className="check small"><input type="checkbox" checked={hist} onChange={(e) => setHist(e.target.checked)} />Show ended and replaced</label>
        </div>}
        actions={manager && <Button size="sm" kind="primary" icon="plus" onClick={() => setEdit({})}>Set buying rate</Button>}
        sub="What SecondMedic pays each provider per rate-card unit. Confidential: not shown to Hinduja, agents, field staff, medical desk or partners.">
        <ErrorNote error={rates.error} />
        {rates.loading || svcs.loading ? <TableSkeleton rows={8} cols={9} /> : rows.length ? (
          <div className="table-wrap"><table className="t compact">
            <thead><tr><th>Provider</th><th>Service</th><th>Unit</th><th className="num">B2B rate</th><th>GST</th><th>From</th><th>To</th><th>State</th><th className="num">B2C now</th>{manager && <th />}</tr></thead>
            <tbody>{rows.map((r) => {
              const s = S[r.service_id] || {}; const [k, l] = stateOf(r);
              return (
                <tr key={r.id} className={r.status === 'replaced' ? 'muted' : ''}>
                  <td className="mono small">{P[r.provider_id]?.code || '–'}</td>
                  <td><span className="mono small">{s.code}</span> {s.name}{r.note && <div className="tiny muted">{r.note}</div>}</td>
                  <td className="small nowrap">per {r.unit}{s.unit && s.unit !== r.unit && <div className="tiny danger-text">rate card is now per {s.unit}</div>}</td>
                  <td className="num">{inr(r.rate)}</td>
                  <td className="small nowrap">{GST[r.tax_basis]}</td>
                  <td className="small nowrap">{day(r.effective_from)}</td>
                  <td className="small nowrap">{r.effective_to ? day(r.effective_to) : <span className="faint">open</span>}</td>
                  <td><Badge kind={k}>{l}</Badge></td>
                  <td className="num small">{Number(s.price) > 0 ? inr(s.price) : <span className="faint">not priced</span>}</td>
                  {manager && <td className="right nowrap">{r.status === 'valid' && !(r.effective_to && r.effective_to <= today) && <>
                    <Button size="xs" kind="ghost" onClick={() => setEdit({ provider_id: r.provider_id, service_id: r.service_id })}>New rate</Button>
                    <Button size="xs" kind="ghost" onClick={() => setEnding(r)}>End</Button></>}</td>}
                </tr>
              );
            })}</tbody>
          </table></div>
        ) : <Empty title="No buying rates yet">Set them one by one, or import a sheet under Import rates.</Empty>}
      </Panel>
      {edit && <SetBuyingRate init={edit} services={svcs.data || []} providers={(provs.data || []).filter((p) => p.active)} rates={rates.data || []} onClose={() => setEdit(null)} />}
      {ending && <EndRate r={ending} label={`${P[ending.provider_id]?.code} · ${S[ending.service_id]?.code}`} onClose={() => setEnding(null)} />}
    </div>
  );
}

function SetBuyingRate({ init, services, providers, rates, onClose }) {
  const [run, busy] = useAction();
  const today = istDateStr(0);
  const [f, setF] = useState({ provider_id: init.provider_id || '', service_id: init.service_id || '', rate: '', from: today, gst: '', note: '' });
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const s = services.find((x) => x.id === f.service_id);
  const cur = rates.find((r) => r.status === 'valid' && r.provider_id === f.provider_id && r.service_id === f.service_id && s && r.unit === s.unit
    && r.effective_from <= f.from && (!r.effective_to || r.effective_to > f.from));
  const ok = f.provider_id && f.service_id && /^\d+(\.\d{1,2})?$/.test(f.rate.trim()) && f.from && f.gst;
  const save = () => run(async () => {
    await rpc('set_provider_rate', { p_provider: f.provider_id, p_service: f.service_id, p_rate: Number(f.rate), p_effective_from: f.from, p_tax_basis: f.gst, p_note: f.note.trim() || null });
    onClose();
  }, 'Buying rate saved');
  return (
    <Modal title="Set buying rate" onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={!ok || busy} onClick={save}>Save</Button></>}>
      <div className="form-grid">
        <Field label="Provider"><Select value={f.provider_id} onChange={set('provider_id')} placeholder="Choose" options={providers.map((p) => [p.id, `${p.code} · ${p.name}`])} /></Field>
        <Field label="Service"><ServiceSelect services={services} value={f.service_id} onChange={set('service_id')} placeholder="Choose" labelFor={(x) => `${x.code} · ${x.name} · per ${x.unit}`} /></Field>
        <Field label={`B2B rate (₹)${s ? ` per ${s.unit}` : ''}`}><Input className="mono" inputMode="decimal" value={f.rate} onChange={set('rate')} placeholder="0.00" /></Field>
        <Field label="Applies from"><Input type="date" value={f.from} onChange={set('from')} /></Field>
        <Field label="GST basis"><Select value={f.gst} onChange={set('gst')} placeholder="Choose" options={GST_OPTS} /></Field>
        <Field label="Note" hint="optional"><Input value={f.note} onChange={set('note')} placeholder="e.g. BMM letter of 12 Oct" /></Field>
      </div>
      <div className="tiny faint mt-8">{cur ? `In force on that date: ${inr(cur.rate)} (${GST[cur.tax_basis]}) from ${day(cur.effective_from)}. The new rate ends it the day before.` : 'No rate in force for this provider and service on that date.'} The unit is the rate-card unit and is never converted. Bookings already made keep the cost they captured.</div>
    </Modal>
  );
}

function EndRate({ r, label, onClose }) {
  const [run, busy] = useAction();
  const [end, setEnd] = useState(istDateStr(1));
  return (
    <Modal title={`End buying rate · ${label}`} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button kind="danger" disabled={busy || !end} onClick={() => run(async () => { await rpc('end_provider_rate', { p_rate: r.id, p_end: end }); onClose(); }, 'Rate ended')}>End rate</Button></>}>
      <div className="small mb-12">{inr(r.rate)} per {r.unit}, in force from {day(r.effective_from)}. From the end date new quotes find no rate for this provider and show the cost as missing.</div>
      <Field label="Last day + 1 (first day without this rate)"><Input type="date" value={end} min={String(r.effective_from).slice(0, 10)} onChange={(e) => setEnd(e.target.value)} /></Field>
    </Modal>
  );
}

// ------------------------------------------------------------------ import
const CAT_IN = { lab: 'lab', 'sample collection': 'lab', 'blood test': 'lab', 'blood tests': 'lab', xray: 'xray', 'x-ray': 'xray', 'portable x-ray': 'xray',
  ecg: 'ecg', 'ecg at home': 'ecg', visit: 'visit', 'visit charges': 'visit', nursing: 'nursing', physio: 'physio', physiotherapy: 'physio', beds: 'beds',
  'hospital beds': 'beds', eldercare: 'eldercare', 'elder care': 'eldercare', homecare: 'homecare', 'home care': 'homecare', 'other home care': 'homecare',
  equipment: 'equipment', icu: 'icu', 'icu setup': 'icu', consumables: 'consumables', other: 'other',
  'caretaker / attendant': 'caretaker_attendant', 'caretaker and attendant': 'caretaker_attendant', 'caretaker': 'caretaker_attendant', 'attendant': 'caretaker_attendant', caretaker_attendant: 'caretaker_attendant',
  ambulance: 'ambulance' };
const pad = (n) => String(n).padStart(2, '0');
// rate-card codes: letters and digits joined by hyphens, at most 30, cut at a word where it can be
const codeWords = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
function fitCode(s, n) {
  if (s.length <= n) return s;
  const cut = s.slice(0, n + 1).lastIndexOf('-');
  return (cut >= n / 2 ? s.slice(0, cut) : s.slice(0, n)).replace(/-+$/, '');
}
/** Code for a name; with a unit (the same name sold in several units) the unit's first words stay on the end. */
function suggestCode(name, unit) {
  if (!unit) return fitCode(codeWords(name), 30);
  const u = fitCode(codeWords(unit), 10);
  return `${fitCode(codeWords(name), 29 - u.length)}-${u}`;
}
const unitWords = (u) => String(u || '').trim().replace(/^per\s+/i, '');
/** A starting category for a new service, from its name. Shown for review; the person confirming decides. */
function guessCategory(name) {
  const n = String(name || '').toLowerCase();
  const rules = [[/telemonitor|holter|abpm/, 'homecare'], [/x[- ]?ray/, 'xray'], [/\becg\b/, 'ecg'], [/physio/, 'physio'],
    [/nurs|dressing|picc/, 'nursing'], [/attendant|caretaker|care taker/, 'caretaker_attendant'], [/elder/, 'eldercare'], [/ambulance/, 'ambulance'], [/doctor/, 'homecare'],
    [/\bbeds?\b/, 'beds'], [/oxygen|concentrator|cylinder|airvo|hfnc|monitor|ventilator|bipap|cpap|stellar|lumis|pump|suction|mattress|wheelchair|walker|commode/, 'equipment'],
    [/blood|\blab\b|sample/, 'lab']];
  return (rules.find(([re]) => re.test(n)) || [])[1] || '';
}

/** Cell text as the sheet shows it: numbers unformatted, date cells as YYYY-MM-DD, spreadsheet errors as #N/A etc. */
function cellText(c) {
  if (!c) return '';
  if (c.t === 'e') return c.w || '#ERROR';
  if (c.t === 'n') {
    if (c.z && XLSX.SSF.is_date(c.z)) { const d = XLSX.SSF.parse_date_code(c.v); if (d) return `${d.y}-${pad(d.m)}-${pad(d.d)}`; }
    return String(c.v);
  }
  if (c.t === 'd' && c.v instanceof Date) return `${c.v.getFullYear()}-${pad(c.v.getMonth() + 1)}-${pad(c.v.getDate())}`;
  if (c.t === 'b') return c.v ? 'TRUE' : 'FALSE';
  return String(c.v ?? c.w ?? '').trim();
}
function sheetGrid(ws) {
  if (!ws || !ws['!ref']) return { cols: [], rows: [] };
  const r = XLSX.utils.decode_range(ws['!ref']);
  const cols = []; for (let C = r.s.c; C <= r.e.c; C++) cols.push(XLSX.utils.encode_col(C));
  const rows = [];
  for (let R = r.s.r; R <= r.e.r; R++) {
    const cells = []; for (let C = r.s.c; C <= r.e.c; C++) cells.push(cellText(ws[XLSX.utils.encode_cell({ r: R, c: C })]));
    rows.push({ n: R + 1, cells });
  }
  return { cols, rows };
}
const firstHeader = (rows) => Math.max(0, rows.findIndex((r) => r.cells.filter(Boolean).length >= 2));

function ImportRates() {
  const [run, busy] = useAction();
  const [file, setFile] = useState(null);        // { name, wb, sheet, grid, head }
  const [map, setMap] = useState({});
  // Effective From starts at today (IST), visible and editable; the GST basis is never assumed
  const [opts, setOpts] = useState({ buy_tax_basis: '', sell_tax_basis: '', effective_from: istDateStr(0), provider_code: '', buy_pct_of_sell: '' });
  const [resolve, setResolve] = useState({});    // file row -> { service_id } | { new_service } | { provider_id }
  const [check, setCheck] = useState(null);      // server preview
  const [stale, setStale] = useState(false);
  const [filter, setFilter] = useState('all');
  const [fixing, setFixing] = useState(null);
  const [reviewing, setReviewing] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [done, setDone] = useState(null);
  const svcs = useLoad(() => q(db.from('services').select('id,code,name,category,unit,price,tax_basis,active').order('code')), [], ['services']);
  const provs = useLoad(() => q(db.from('providers').select('id,code,name,active,categories').order('code')), []);
  const hist = useLoad(() => q(db.from('rate_imports').select('id,file_name,sheet_name,summary,buy_status,sell_status,created_at,approval_id').order('created_at', { ascending: false }).limit(15)), [], ['rate_imports', 'approvals']);
  const mappings = useLoad(() => q(db.from('rate_unit_mappings').select('service_name,unit,unit_key,code')), [], ['rate_unit_mappings']);

  const touch = () => { setStale(true); setDone(null); };
  const openFile = async (f) => {
    setCheck(null); setDone(null); setResolve({}); setStale(false);
    if (!f) return;
    if (!/\.(xlsx|csv)$/i.test(f.name)) throw new Error('Choose an .xlsx or .csv file');
    const csv = /\.csv$/i.test(f.name);
    const wb = XLSX.read(await f.arrayBuffer(), { type: 'array', cellDates: false, raw: csv });
    const sheet = wb.SheetNames.find((n) => wb.Sheets[n]?.['!ref']) || wb.SheetNames[0];
    pickSheet({ name: f.name, wb }, sheet);
  };
  const pickSheet = (base, sheet, headAt) => {
    const grid = sheetGrid(base.wb.Sheets[sheet]);
    const head = headAt ?? firstHeader(grid.rows);
    setFile({ ...base, sheet, grid, head });
    setMap(autoMap(grid.rows[head]?.cells || []));
    setCheck(null); setResolve({}); setStale(false);
  };
  const headers = file ? (file.grid.rows[file.head]?.cells || []) : [];
  const dataRows = useMemo(() => (file ? file.grid.rows.slice(file.head + 1).filter((g) => FIELDS.some(([k]) => map[k] !== '' && map[k] != null && g.cells[Number(map[k])])) : []), [file, map]);
  const sent = useMemo(() => {
    if (!file) return [];
    const ctx = buildSheetContext(file.grid.rows, file.head, map, mappings.data || []);
    return dataRows.map((g) => {
      const o = { row: g.n };
      for (const [k] of FIELDS) if (map[k] !== '' && map[k] != null) o[k] = g.cells[Number(map[k])] ?? '';
      // If unit not in dedicated column, auto-detect from rate cell, header, section, or name
      if (!o.unit || String(o.unit).trim() === '') {
        const du = deriveUnit(
          { row: g.n, unit: o.unit, service_type: o.service_type, category: o.category, b2b: o.b2b, b2c: o.b2c, service_name: o.service_name },
          ctx,
          svcs.data || []
        );
        if (du.unitLabel) {
          o.unit = du.unitLabel;
        }
      }
      return { ...o, ...(resolve[g.n] || {}) };
    });
  }, [dataRows, map, resolve, file, mappings.data, svcs.data]);
  const sentBy = useMemo(() => Object.fromEntries(sent.map((o) => [o.row, o])), [sent]);
  // "By category" in the Provider choice = the provider_by_routing option (the server picks by the case-routing categories)
  const options = () => {
    const o = Object.fromEntries(Object.entries(opts).filter(([, v]) => v));
    if (o.provider_code === BY_CATEGORY) { delete o.provider_code; o.provider_by_routing = true; }
    return o;
  };
  const runCheck = () => run(async () => {
    const r = await rpc('rate_import_check', { p_rows: sent, p_options: options() });
    setCheck(r); setStale(false); setFilter(r.ok ? 'changes' : 'errors');
  });
  const submit = () => run(async () => {
    const r = await rpc('submit_rate_import', { p_rows: sent, p_options: options(), p_file_name: file.name, p_sheet: file.sheet });
    setDone(r); setConfirm(false); hist.reload();
  }, null);

  const rowsOut = check?.rows || [];
  const shown = rowsOut.filter((r) => filter === 'all' || (filter === 'errors' ? r.errors.length : filter === 'warnings' ? r.warnings.length
    : ['new', 'changed'].includes(r.buy?.status) || ['new', 'changed'].includes(r.sell?.status)));
  // rows whose service is not on the rate card (unknown code, or a sheet without codes) and not resolved yet
  const unknownCodes = rowsOut.filter((r) => !r.service_id && !resolve[Number(r.row)]?.new_service
    && r.errors.some((e) => e.startsWith('Unknown service code') || e.startsWith('No service code')));
  const confirmNew = (defs) => {
    const next = { ...resolve };
    for (const [row, ns] of Object.entries(defs)) {
      next[row] = ns.service_id
        ? { ...(next[row] || {}), service_id: ns.service_id, unit: ns.unit }
        : { ...(next[row] || {}), new_service: ns };
    }
    setResolve(next); setReviewing(false); touch();
  };
  const s = check?.summary;
  const changes = s ? s.buy_new + s.buy_changed + s.sell_new + s.sell_changed : 0;
  const hasB2b = (map.b2b !== '' && map.b2b != null) || opts.buy_pct_of_sell.trim() !== '';
  const routing = (provs.data || []).filter((p) => p.active && p.categories?.length).map((p) => `${p.code}: ${p.categories.map((c) => CAT[c] || c).join(', ')}`).join(' · ');
  const hasB2c = map.b2c !== '' && map.b2c != null;
  const mapped = (k) => map[k] !== '' && map[k] != null;
  // What the server would refuse for the whole file, caught before the check (a raw price sheet has no codes, dates or GST basis)
  const blockers = [
    hasB2b && !opts.buy_tax_basis && 'Choose whether the B2B rates include GST.',
    hasB2c && !opts.sell_tax_basis && 'Choose whether the B2C rates include GST.',
    !mapped('effective_from') && !opts.effective_from && 'Set Effective From (no date column in this file).',
    hasB2b && !mapped('provider_code') && !opts.provider_code && 'Choose the Provider (or "By category"): B2B rates need the provider they are paid to.',
    !hasB2b && !hasB2c && 'Match a B2B Rate or B2C Rate column.',
  ].filter(Boolean);
  const notes = [
    mapped('service_type') && 'Type is kept separate from Unit. Equipment Hire uses monthly rates and the existing short-rental rule (15% extra below 30 days). Confirm other missing billing units during review. B2B starting prices do not change patient selling prices.',
    !mapped('service_code') && 'No Service Code column: after the check, review the rows as new services in one list (codes are suggested), or upload the prepared import file that has the codes.',
    hasB2c && !hasB2b && 'No B2B rates: only selling prices are submitted. Set "B2B = % of B2C" to derive buying rates.',
  ].filter(Boolean);

  const template = async () => {
    const [svc, prov] = await Promise.all([q(db.from('services').select('code,name,category,unit,price,tax_basis,active').order('code')), q(db.from('providers').select('code,name,active').order('code'))]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Service/ Equipment', 'Category', 'Type', 'Quotation Start (B2B)']]), 'Rates');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
      ['Column', 'What to enter'],
      ['Service Code', 'The rate-card code (sheet "Rate card"). A new code is added only when you confirm it as a new service in the preview.'],
      ['Service Name', 'For reading and for new services. Existing services are found by code, never by name.'],
      ['Service/ Equipment', 'Service name from the latest price list. Review new services before submitting.'],
      ['Category', 'Latest sheet groups: Manpower, Doctor Visit, Equipment Hire, Diagnostics. Review the suggested operational category used for routing.'],
      ['Type', 'Keep the source type, such as 12 hours or Respiratory. Equipment Hire uses the existing monthly base and 15% short-rental extra below 30 days. Confirm other missing units during review.'],
      ['Quotation Start (B2B)', 'Starting buying rate in rupees. This never populates B2C; choose provider, GST basis and effective date in the import screen.'],
      ['Provider Code', 'Who SecondMedic pays (sheet "Providers"). Needed on every row with a B2B rate.'],
      ['Category', 'For new services: ' + Object.values(CAT).join(', ') + '.'],
      ['Unit', 'Must equal the rate-card unit of the service (e.g. shift, day, visit, test). "Per day" and "day" are the same; nothing is converted.'],
      ['B2B Rate', 'What SecondMedic pays this provider per unit, in rupees. Blank = no change, or the share of B2C set in the import screen (B2B = % of B2C). 0 = free. One row per provider.'],
      ['B2C Rate', 'What the patient pays per unit, in rupees. Must be the same on every row of the service. Goes to Hinduja management for approval.'],
      ['Effective From', 'YYYY-MM-DD or DD-MM-YYYY. Can be set for the whole file in the import screen instead.'],
      ['GST', 'Chosen in the import screen for all B2B and all B2C rates: includes GST, GST extra, or no GST charged.'],
    ]), 'Instructions');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(svc.map((x) => ({ 'Service Code': x.code, 'Service Name': x.name, Category: x.category, Unit: x.unit,
      'B2C Rate now': Number(x.price), GST: GST[x.tax_basis] || 'not confirmed', Active: x.active ? 'yes' : 'no' }))), 'Rate card');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(prov.map((x) => ({ 'Provider Code': x.code, Provider: x.name, Active: x.active ? 'yes' : 'no' }))), 'Providers');
    XLSX.writeFile(wb, 'CareDesk-rate-import-template.xlsx');
  };
  const report = () => {
    const aoa = [['File row', 'Service Code', 'Service', 'Provider', 'Unit', 'Effective From', 'B2B old', 'B2B new', 'B2B', 'B2C old', 'B2C new', 'B2C', 'Errors', 'Warnings'],
      ...rowsOut.map((r) => [r.row, r.service_code || '', r.service_name || '', r.provider_code || '', r.unit || '', r.effective_from || '',
        r.buy?.old ?? '', r.buy?.new ?? '', r.buy?.derived ? `${r.buy.status} (${r.buy.pct}% of B2C)` : (r.buy?.status || ''), r.sell?.old ?? '', r.sell?.new ?? '', r.sell?.status || '', r.errors.join('; '), r.warnings.join('; ')])];
    if (check.file_errors?.length) aoa.push([], ['File', ...check.file_errors]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Check');
    const stamp = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 16).replace(/[-:T]/g, '');
    XLSX.writeFile(wb, `rate-import-check-${stamp}.xlsx`);
  };

  return (
    <div className="col gap-12">
      <Panel title="Import rates" sub="Excel (.xlsx) or CSV: buying rates per provider and selling rates per service"
        actions={<Button size="sm" kind="ghost" icon="download" onClick={() => run(template)}>Download template</Button>}>
        <ol className="st-steps small">
          <li>Choose the file, the worksheet and the header row, then match each column. Nothing changes yet.</li>
          <li>Check: the server validates every row and shows old and new prices. Resolve unknown services or providers explicitly.</li>
          <li>Submit: buying rates take effect at once (their own dates); selling changes go to Hinduja management as one approval and apply only when approved, on their date.</li>
        </ol>
        <div className="row mt-12 wrap" style={{ gap: 8 }}>
          <input type="file" accept=".xlsx,.csv" aria-label="Rate file" onChange={(e) => run(() => openFile(e.target.files?.[0]))} />
          {file && file.wb.SheetNames.length > 1 && <Field label="Worksheet"><Select value={file.sheet} onChange={(e) => pickSheet(file, e.target.value)} options={file.wb.SheetNames} /></Field>}
          {file && <Field label="Header row"><Select value={String(file.head)} onChange={(e) => pickSheet(file, file.sheet, Number(e.target.value))}
            options={file.grid.rows.slice(0, 15).map((g, i) => [String(i), `Row ${g.n}: ${g.cells.filter(Boolean).slice(0, 3).join(', ').slice(0, 50) || '(empty)'}`])} /></Field>}
        </div>
      </Panel>

      {file && (
        <Panel title={`${file.name} · ${file.sheet} · ${dataRows.length} rows`} sub="Match each field to a column. Only exact template headings are matched for you."
          actions={<Button kind="primary" disabled={busy || !dataRows.length || blockers.length > 0} onClick={runCheck}>{check ? 'Check again' : 'Check file'}</Button>}>
          <div className="grid g4" style={{ gap: 10 }}>
            {FIELDS.map(([k, label]) => (
              <Field key={k} label={label}>
                <Select value={map[k] ?? ''} onChange={(e) => { setMap({ ...map, [k]: e.target.value }); touch(); }} placeholder="Not in this file"
                  options={headers.map((h, i) => [String(i), `${file.grid.cols[i]}: ${h || '(no heading)'}`])} />
              </Field>
            ))}
          </div>
          <div className="grid g4 mt-12" style={{ gap: 10 }}>
            <Field label="B2B rates" hint={hasB2b ? 'required' : 'no B2B column or %'}><Select value={opts.buy_tax_basis} disabled={!hasB2b} onChange={(e) => { setOpts({ ...opts, buy_tax_basis: e.target.value }); touch(); }} placeholder="GST basis?" options={GST_OPTS} /></Field>
            <Field label="B2C rates" hint={hasB2c ? 'required' : 'no B2C column'}><Select value={opts.sell_tax_basis} disabled={!hasB2c} onChange={(e) => { setOpts({ ...opts, sell_tax_basis: e.target.value }); touch(); }} placeholder="GST basis?" options={GST_OPTS} /></Field>
            <Field label="Effective From" hint="rows without a date"><Input type="date" value={opts.effective_from} onChange={(e) => { setOpts({ ...opts, effective_from: e.target.value }); touch(); }} /></Field>
            <Field label="Provider" hint="rows without a provider code"><Select value={opts.provider_code} onChange={(e) => { setOpts({ ...opts, provider_code: e.target.value }); touch(); }} placeholder="None"
              options={[[BY_CATEGORY, 'By category (as case routing)'], ...(provs.data || []).filter((p) => p.active).map((p) => [p.code, `${p.code} · ${p.name}`])]} /></Field>
            <Field label="B2B = % of B2C" hint="rows with an empty B2B"><Input className="mono" inputMode="decimal" placeholder="e.g. 70" value={opts.buy_pct_of_sell}
              onChange={(e) => { setOpts({ ...opts, buy_pct_of_sell: e.target.value }); touch(); }} /></Field>
          </div>
          <div className="tiny faint mt-8">The GST basis is never assumed. Margins are shown only where the buying and selling rates have the same basis.
            {opts.buy_pct_of_sell.trim() !== '' && ` B2B on rows without one = ${opts.buy_pct_of_sell.trim()}% of their B2C, computed by the server to the paisa (SecondMedic keeps the rest).`}
            {opts.provider_code === BY_CATEGORY && routing && ` By category: ${routing}.`}</div>
          {blockers.length > 0 && <div className="small danger-text mt-8">Before checking: {blockers.join(' ')}</div>}
          {notes.map((n) => <div key={n} className="small warn-text mt-4">{n}</div>)}
          {stale && check && <div className="small warn-text mt-8">Changed since the last check. Check again before submitting.</div>}
        </Panel>
      )}

      {check && (
        <Panel tight title={check.ok ? 'Ready to submit' : 'Fix these before submitting'}
          sub={check.already_submitted ? `This exact content was already submitted ${ago(check.already_submitted.created_at)} (selling: ${check.already_submitted.sell_status.replace('_', ' ')}). Submitting again changes nothing.` : `Checked against today's rate card (${day(check.today)})`}
          actions={<>
            <Button size="sm" icon="download" onClick={report}>Download check report</Button>
            <Button size="sm" kind="primary" disabled={busy || stale || !check.ok || (!changes && !check.already_submitted) || !!done} onClick={() => setConfirm(true)}>Submit</Button>
          </>}>
          <div className="panel-body">
            <div className="kpis">
              <Kpi label="Rows" value={s.rows} detail={`${s.error_rows} with errors · ${s.warning_rows} with warnings`} tone={s.error_rows ? 'warn' : 'ok'} />
              <Kpi label="B2B rates" value={s.buy_new + s.buy_changed} detail={`${s.buy_new} new · ${s.buy_changed} changed · ${s.buy_unchanged} unchanged`} />
              <Kpi label="B2C rates" value={s.sell_new + s.sell_changed} detail={`${s.sell_new} new · ${s.sell_changed} changed · ${s.sell_unchanged} unchanged`} />
              <Kpi label="New services" value={s.new_services} detail="added off the quotable card until priced" />
            </div>
            {check.file_errors?.length > 0 && <div className="small danger-text mt-8">{check.file_errors.join(' · ')}</div>}
            {unknownCodes.length > 0 && (
              <div className="cd-banner warn mt-12"><div className="grow small">
                <strong>{unknownCodes.length} row(s) are not on the rate card.</strong> Review them as new services in one list (code, name, unit, category), or use Resolve on a row to choose an existing service sold in the same unit.
              </div><Button size="sm" onClick={() => setReviewing(true)}>Review {unknownCodes.length} as new services</Button></div>
            )}
            <div className="row mt-12"><Segmented value={filter} onChange={setFilter} options={[['changes', 'Changes'], ['errors', `Errors (${s.error_rows})`], ['warnings', `Warnings (${s.warning_rows})`], ['all', 'All rows']]} /></div>
          </div>
          {shown.length ? (
            <div className="table-wrap"><table className="t compact">
              <thead><tr><th>Row</th><th>Service</th><th>Provider</th><th>Unit</th><th>From</th><th className="num">B2B old → new</th><th className="num">B2C old → new</th><th>Problems</th><th /></tr></thead>
              <tbody>{shown.slice(0, 500).map((r) => (
                <tr key={r.i}>
                  <td className="mono small">{r.row}</td>
                  <td><span className="mono small">{r.service_code || '–'}</span> {r.service_name}{r.new_service && <> <Badge kind="info">New service</Badge></>}</td>
                  <td className="mono small">{r.provider_code || '–'}</td>
                  <td className="small nowrap">{r.unit ? `per ${r.unit}` : '–'}</td>
                  <td className="small nowrap">{r.effective_from ? day(r.effective_from) : '–'}</td>
                  <td className="num nowrap">{r.buy?.new != null ? <>{r.buy.old != null ? inr(r.buy.old) : '–'} → <strong>{inr(r.buy.new)}</strong> {STATUS[r.buy.status] && <Badge kind={STATUS[r.buy.status][0]}>{STATUS[r.buy.status][1]}</Badge>}{r.buy.derived && <div className="tiny muted">{r.buy.pct}% of B2C</div>}</> : <span className="faint">blank</span>}</td>
                  <td className="num nowrap">{r.sell?.new != null ? <>{r.sell.old != null ? inr(r.sell.old) : '–'} → <strong>{inr(r.sell.new)}</strong> {STATUS[r.sell.status] && <Badge kind={STATUS[r.sell.status][0]}>{STATUS[r.sell.status][1]}</Badge>}</> : <span className="faint">blank</span>}</td>
                  <td className="small">{r.errors.map((e) => <div key={e} className="danger-text">{e}</div>)}{r.warnings.map((w) => <div key={w} className="warn-text">{w}</div>)}</td>
                  <td className="right">{(r.errors.length > 0 || resolve[Number(r.row)]) && <Button size="xs" kind="ghost" onClick={() => setFixing(r)}>Resolve</Button>}</td>
                </tr>
              ))}</tbody>
            </table></div>
          ) : <Empty title="No rows in this view" />}
          {shown.length > 500 && <div className="tiny faint panel-body">First 500 of {shown.length} rows shown. The check report has every row.</div>}
        </Panel>
      )}

      {done && (
        <Panel title={done.duplicate ? 'Already submitted' : 'Submitted'}>
          <div className="small">{done.duplicate
            ? `This content was submitted before (buying: ${done.buy_status}, selling: ${done.sell_status.replace('_', ' ')}). Nothing was applied twice.`
            : <>{done.buying_applied} buying rate(s) saved{done.new_services ? `, ${done.new_services} new service(s) added off the quotable card` : ''}. {done.selling_changes
              ? <>{done.selling_changes} selling price change(s) sent to Hinduja management in one approval. Selling prices change only when it is approved, from their effective date.</>
              : 'No selling prices changed.'}</>}</div>
        </Panel>
      )}

      <Panel title="Recent imports" tight>
        {hist.loading ? <div className="panel-body"><Skeleton lines={3} /></div> : hist.data?.length ? (
          <div className="table-wrap"><table className="t compact">
            <thead><tr><th>When</th><th>File</th><th className="num">Rows</th><th>Buying rates</th><th>Selling rates</th></tr></thead>
            <tbody>{hist.data.map((h) => (
              <tr key={h.id}>
                <td className="small nowrap">{dateTime(h.created_at)}</td>
                <td className="small">{h.file_name || '–'}{h.sheet_name && <span className="muted"> · {h.sheet_name}</span>}</td>
                <td className="num">{h.summary?.rows ?? '–'}</td>
                <td>{h.buy_status === 'applied' ? <Badge kind="ok">Applied ({(h.summary?.buy_new || 0) + (h.summary?.buy_changed || 0)})</Badge> : <span className="faint small">none</span>}</td>
                <td>{{ none: <span className="faint small">none</span>, awaiting_approval: <Badge kind="warn">Awaiting approval</Badge>, approved: <Badge kind="ok">Approved</Badge>, rejected: <Badge kind="danger">Rejected</Badge> }[h.sell_status]}</td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <Empty title="No imports yet" />}
      </Panel>

      {reviewing && <NewServices rows={unknownCodes.map((r) => sentBy[Number(r.row)]).filter(Boolean)} existing={svcs.data || []}
        overrides={mappings.data || []} onClose={() => setReviewing(false)} onSave={confirmNew} />}
      {fixing && <ResolveRow r={fixing} current={resolve[Number(fixing.row)]} row={sentBy[Number(fixing.row)]} services={svcs.data || []} providers={(provs.data || []).filter((p) => p.active)}
        onClose={() => setFixing(null)} onSave={(v) => { setResolve({ ...resolve, [Number(fixing.row)]: v }); setFixing(null); touch(); }} />}
      {confirm && (
        <Modal title="Submit this import?" onClose={() => setConfirm(false)} footer={<><Button onClick={() => setConfirm(false)}>Cancel</Button><Button kind="primary" disabled={busy} onClick={submit}>Submit</Button></>}>
          <ul className="small">
            <li>{s.buy_new + s.buy_changed} buying rate(s) are saved now, each from its effective date. Quotes and bookings already made keep their cost.</li>
            <li>{s.sell_new + s.sell_changed} selling price(s) go to Hinduja management as one approval. Nothing changes for patients until it is approved.</li>
            {s.new_services > 0 && <li>{s.new_services} new service(s) are added, not quotable until a selling price is approved.</li>}
            <li>The server checks the whole file again; if anything fails, nothing is imported.</li>
          </ul>
        </Modal>
      )}
    </div>
  );
}

/** Every not-yet-known service of the sheet in one list: one line per service.
 *  Code and Unit are fully automatic and shown as read-only "Auto" values.
 *  Only genuine exceptions (unit not found, conflicting units, code clash, missing category) are flagged.
 *  When staff override a unit or code, the mapping is saved to DB for future imports. */
function NewServices({ rows, existing, overrides = [], onClose, onSave }) {
  const [editing, setEditing] = useState({});
  const [list, setList] = useState(() => {
    const fileCodes = new Set();
    const groups = new Map();

    for (const o of rows) {
      const name = String(o.service_name || '').trim();
      const derived = deriveUnit(
        { row: o.row, unit: o.unit, service_type: o.service_type, category: o.category, b2b: o.b2b, b2c: o.b2c, service_name: name },
        { overrides },
        existing
      );

      const unit = o.unit ? String(o.unit).trim() : derived.unitLabel;
      const uKey = derived.unitKey || parseUnitText(unit)?.unitKey || null;
      const fileCode = String(o.service_code || '').trim().toUpperCase();

      const cleanName = cleanServiceName(name);
      // Preserve the actual billing unit: 48 and 72 hours share PER_HOUR but are distinct products.
      const key = fileCode || `${normText(cleanName)}|${normText(unit || uKey).replace(/^per\s+/, '')}`;

      if (!groups.has(key)) {
        const fileCat = CAT_IN[String(o.category || '').trim().toLowerCase()];
        let code = fileCode;
        let isExisting = false;
        if (!code) {
          const dc = deriveCode(name, uKey, existing, fileCodes, unit);
          code = dc.code;
          isExisting = dc.isExisting;
        }
        fileCodes.add(code);

        groups.set(key, {
          key,
          rows: [],
          name,
          cleanName,
          code,
          suggestedCode: code,
          codeOverride: false,
          unit: unit || '',
          unitKey: uKey,
          unitOverride: false,
          unitException: !unit ? (derived.exception || 'unit not found in file') : null,
          category: fileCat || sheetCategory(o.category, name) || guessCategory(name),
          guessed: !fileCat,
          isExisting,
        });
      }
      groups.get(key).rows.push(o.row);
    }
    return [...groups.values()];
  });

  const onCard = new Set(existing.map((s) => String(s.code).toUpperCase()));
  const count = {};
  list.forEach((g) => { count[g.code] = (count[g.code] || 0) + 1; });

  const problem = (g) => {
    if (!g.name) return 'needs a name';
    if (!g.unit) return g.unitException || 'unit not found in file';
    if (!/^[A-Z0-9][A-Z0-9-]{1,39}$/.test(g.code)) return '2-40 letters, digits or hyphens';
    if (count[g.code] > 1) return 'code used twice in this list';
    if (!g.isExisting && onCard.has(g.code)) {
      const same = existing.find((s) => s.code.toUpperCase() === g.code);
      if (!same || normText(cleanServiceName(same.name)) !== normText(cleanServiceName(g.name))) {
        return 'code already on rate card for another service';
      }
    }
    if (!g.category) return 'choose a category';
    return null;
  };

  const exceptions = list.filter((g) => Boolean(problem(g)));
  const bad = exceptions.length;

  const setField = (key, field, val) => {
    setList((prev) =>
      prev.map((g) => {
        if (g.key !== key) return g;
        const updated = { ...g, [field]: val };
        if (field === 'category') updated.guessed = false;
        if (field === 'unit') {
          updated.unitOverride = true;
          updated.unitException = !val ? 'unit not found in file' : null;
          updated.unitKey = parseUnitText(val)?.unitKey || null;
          if (!updated.codeOverride) {
            const dc = deriveCode(updated.name, updated.unitKey, existing, new Set(), updated.unit);
            updated.code = dc.code;
          }
        }
        if (field === 'code') {
          updated.codeOverride = true;
        }
        return updated;
      })
    );
  };

  const toggleEdit = (key, field, val) => {
    setEditing((prev) => ({
      ...prev,
      [key]: { ...(prev[key] || {}), [field]: val !== undefined ? val : !prev[key]?.[field] },
    }));
  };

  const jumpToException = (targetKey) => {
    toggleEdit(targetKey, 'unit', true);
    toggleEdit(targetKey, 'code', true);
    const el = document.getElementById(`review-row-${targetKey}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const save = async () => {
    const defs = {};
    for (const g of list) {
      for (const row of g.rows) {
        defs[row] = {
          ...(g.isExisting && g.code === g.suggestedCode ? { service_id: existing.find((service) => service.code === g.code)?.id } : {}),
          code: g.code,
          name: g.name,
          category: g.category,
          unit: g.unit,
          unit_override: g.unitOverride,
          code_override: g.codeOverride,
        };
      }
    }
    // Learn from corrections: save mappings for overridden rows
    for (const g of list) {
      if ((g.unitOverride || g.codeOverride) && g.name && g.unit) {
        try {
          await rpc('save_rate_unit_mapping', {
            p_service_name: g.name,
            p_unit: g.unit,
            p_unit_key: g.unitKey || g.unit,
            p_code: g.code,
          });
        } catch (e) {
          console.warn('Could not save learned unit mapping:', e);
        }
      }
    }
    onSave(defs);
  };

  return (
    <Modal wide title={`Review ${list.length} new service${list.length === 1 ? '' : 's'}`} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button kind="primary" disabled={bad > 0} onClick={save}>Use these {list.length} services</Button></>}>
      <div className="small muted mb-8">Review the suggested operational categories and billing units. Type describes the source service or equipment and may not specify a billing unit. Confirm missing units before continuing. Services are added only when you submit the import, and stay off the quotable card until a selling price is approved.</div>
      {bad > 0 && (
        <div className="cd-banner warn mb-8 row items-center justify-between" style={{ padding: '8px 12px' }}>
          <div className="small grow">
            <strong>{bad} line(s) need attention:</strong> {problem(exceptions[0])} ({exceptions[0].name || `row ${exceptions[0].rows[0]}`})
          </div>
          <Button size="sm" onClick={() => jumpToException(exceptions[0].key)}>Fix exceptions</Button>
        </div>
      )}
      <div className="table-wrap"><table className="t compact">
        <thead><tr><th>File rows</th><th>Service</th><th>Type</th><th>Unit</th><th>Code</th><th>Category</th></tr></thead>
        <tbody>{list.map((g) => {
          const p = problem(g);
          const isEditUnit = editing[g.key]?.unit;
          const isEditCode = editing[g.key]?.code;
          const isCustomUnit = editing[g.key]?.customUnit;
          return (
            <tr key={g.key} id={`review-row-${g.key}`}>
              <td className="mono small">{g.rows.join(', ')}</td>
              <td className="small">{g.name || <span className="danger-text">no name</span>}</td>
              <td className="small">{rows.find((r) => r.row === g.rows[0])?.service_type || '–'}</td>
              <td className="small nowrap">
                {isEditUnit ? (
                  <div className="row items-center gap-4">
                    {isCustomUnit ? (
                      <Input
                        className="sm"
                        style={{ width: 110 }}
                        placeholder="Unit..."
                        value={g.unit}
                        onChange={(e) => setField(g.key, 'unit', e.target.value)}
                      />
                    ) : (
                      <Select
                        className="sm"
                        style={{ width: 120 }}
                        value={KNOWN_UNITS.some((u) => normText(u.label) === normText(g.unit)) ? g.unit : '__other__'}
                        onChange={(e) => {
                          if (e.target.value === '__other__') {
                            setEditing((prev) => ({
                              ...prev,
                              [g.key]: { ...(prev[g.key] || {}), customUnit: true },
                            }));
                          } else {
                            setField(g.key, 'unit', e.target.value);
                          }
                        }}
                        options={[
                          ...KNOWN_UNITS.map((u) => [u.label, u.label]),
                          ['__other__', 'Other…'],
                        ]}
                      />
                    )}
                    <Button size="xs" kind="ghost" onClick={() => toggleEdit(g.key, 'unit', false)}>Done</Button>
                  </div>
                ) : (
                  <div className="row items-center gap-6">
                    <span>{g.unit || <span className="danger-text">no unit</span>}</span>
                    {g.unit ? (
                      g.unitOverride ? <Badge kind="info">Custom</Badge> : <Badge kind="ghost">Auto</Badge>
                    ) : null}
                    <Button size="xs" kind="ghost" onClick={() => toggleEdit(g.key, 'unit', true)}>Edit</Button>
                  </div>
                )}
                {g.unitException && !g.unit && <div className="tiny danger-text">{g.unitException}</div>}
              </td>
              <td>
                {isEditCode ? (
                  <div className="row items-center gap-4">
                    <Input
                      className="mono sm"
                      style={{ width: 180 }}
                      value={g.code}
                      aria-label={`Code for ${g.name}`}
                      onChange={(e) => setField(g.key, 'code', e.target.value.toUpperCase().trim())}
                    />
                    <Button size="xs" kind="ghost" onClick={() => toggleEdit(g.key, 'code', false)}>Done</Button>
                  </div>
                ) : (
                  <div className="row items-center gap-6">
                    <span className="mono small">{g.code}</span>
                    {g.codeOverride ? <Badge kind="info">Custom</Badge> : <Badge kind="ghost">Auto</Badge>}
                    <Button size="xs" kind="ghost" onClick={() => toggleEdit(g.key, 'code', true)}>Edit</Button>
                  </div>
                )}
                {p && <div className="tiny danger-text">{p}</div>}
              </td>
              <td>
                <Select
                  className="sm"
                  value={g.category}
                  aria-label={`Category for ${g.name}`}
                  onChange={(e) => setField(g.key, 'category', e.target.value)}
                  placeholder="Choose"
                  options={Object.entries(CAT)}
                />
                {g.guessed && g.category && <div className="tiny faint">suggested from the name</div>}
              </td>
            </tr>
          );
        })}</tbody>
      </table></div>
    </Modal>
  );
}

function ResolveRow({ r, current, row, services, providers, onClose, onSave }) {
  const [mode, setMode] = useState(current?.new_service ? 'new' : 'existing');
  const [sid, setSid] = useState(current?.service_id || r.service_id || '');
  const [ns, setNs] = useState(current?.new_service || { code: String(row?.service_code || '').trim().toUpperCase() || suggestCode(row?.service_name), name: row?.service_name || '',
    category: CAT_IN[String(row?.category || '').trim().toLowerCase()] || sheetCategory(row?.category, row?.service_name), unit: row?.unit || '' });
  const [pid, setPid] = useState(current?.provider_id || r.provider_id || '');
  const needsProvider = r.errors.some((e) => e.includes('provider'));
  const sameUnit = services.filter((x) => !row?.unit || x.unit.toLowerCase().replace(/^per\s+/, '') === String(row.unit).trim().toLowerCase().replace(/^per\s+/, ''));
  const ok = (mode === 'existing' ? sid : ns.code && ns.name && ns.category && ns.unit) && (!needsProvider || pid);
  const save = () => onSave({ ...(mode === 'existing'
    ? { service_id: sid, ...(!row?.unit ? { unit: services.find((s) => s.id === sid)?.unit } : {}) }
    : { new_service: ns }), ...(pid ? { provider_id: pid } : {}) });
  return (
    <Modal title={`Resolve row ${r.row}`} onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button>{current && <Button onClick={() => onSave(undefined)}>Clear</Button>}<Button kind="primary" disabled={!ok} onClick={save}>Use this</Button></>}>
      <div className="small muted mb-8">In the file: {row?.service_code || 'no code'} · {row?.service_name || 'no name'} · per {row?.unit || '?'}{row?.provider_code ? ` · ${row.provider_code}` : ''}</div>
      {r.errors.map((e) => <div key={e} className="small danger-text">{e}</div>)}
      <div className="row mt-12"><Segmented value={mode} onChange={setMode} options={[['existing', 'Rate-card service'], ['new', 'New service']]} /></div>
      {mode === 'existing' ? (
        <Field label={`Service${row?.unit ? ` (sold per ${row.unit})` : ''}`} className="mt-12">
          <ServiceSelect services={sameUnit.length ? sameUnit : services} value={sid} onChange={(e) => setSid(e.target.value)} placeholder="Choose" labelFor={(x) => `${x.code} · ${x.name} · per ${x.unit}`} />
          {!sameUnit.length && <div className="tiny warn-text mt-4">No rate-card service is sold per {row?.unit}. Choosing another unit will fail the check: units are never converted.</div>}
        </Field>
      ) : (
        <div className="form-grid mt-12">
          <Field label="New code" hint="2-30 letters, digits, hyphens"><Input className="mono" value={ns.code} onChange={(e) => setNs({ ...ns, code: e.target.value.toUpperCase() })} /></Field>
          <Field label="Name"><Input value={ns.name} onChange={(e) => setNs({ ...ns, name: e.target.value })} /></Field>
          <Field label="Category"><Select value={ns.category} onChange={(e) => setNs({ ...ns, category: e.target.value })} placeholder="Choose" options={Object.entries(CAT)} /></Field>
          <Field label="Unit"><Input value={ns.unit} onChange={(e) => setNs({ ...ns, unit: e.target.value })} /></Field>
        </div>
      )}
      {(needsProvider || pid) && <Field label="Provider" className="mt-12"><Select value={pid} onChange={(e) => setPid(e.target.value)} placeholder="Choose" options={providers.map((p) => [p.id, `${p.code} · ${p.name}`])} /></Field>}
      <div className="tiny faint mt-8">The category decides which provider a case is routed to. A new service is added off the quotable card until its selling price is approved.</div>
    </Modal>
  );
}
