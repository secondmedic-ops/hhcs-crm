import { useState, useEffect, useMemo } from 'react';
import * as XLSX from 'xlsx';
import { db, q, rpc } from '../lib/db.js';
import { useLoad } from '../lib/hooks.js';
import { useAuth } from '../lib/auth.jsx';
import { inr } from '../lib/fmt.js';
import {
  PageHead, Panel, Tabs, Badge, Button, Modal, Field, Input, PhoneInput, Select, Textarea, Check,
  TableSkeleton, Skeleton, Empty, ErrorNote, useToast, useAction,
} from '../components/ui.jsx';
import Icon from '../components/icons.jsx';

const GST = { incl_gst: 'Includes GST', excl_gst: 'GST extra', no_gst: 'No GST charged' };
const VIEW_ROLES = ['dispatcher', 'administrator', 'supervisor', 'coordinator', 'client_manager'];
// roles that may read partners' buying rates (provider_rates policy: supervisor, coordinator, admin, dispatcher)
const RATE_ROLES = ['dispatcher', 'administrator', 'admin', 'supervisor', 'coordinator'];
// same unit spelling as unit_key() in SQL, close enough to pair a buying rate with a selling offer
const unitKey = (u) => String(u || '').trim().toLowerCase().replace(/^per\s+/, '').replace(/s$/, '');
const inForce = (from, to) => (!from || from <= TODAY) && (!to || to > TODAY);
const TODAY = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);

export default function Partners() {
  const { profile } = useAuth();
  const isWrite = profile?.role === 'administrator' || profile?.role === 'dispatcher';
  const toast = useToast();
  const [run, busy] = useAction();
  const [showArchived, setShowArchived] = useState(false);
  const [addModal, setAddModal] = useState(false);
  const [editModal, setEditModal] = useState(null);
  const [archiveModal, setArchiveModal] = useState(null);
  const [restoreModal, setRestoreModal] = useState(null);
  const [zoneModal, setZoneModal] = useState(null);
  const [tab, setTab] = useState('');

  const prov = useLoad(() => q(db.from('providers').select('id,code,name,active,categories,contact_phone,archive_reason').order('name')), [], ['providers']);
  const offers = useLoad(() => q(db.from('partner_offers').select('id,service_id,provider_id,price,unit,variant,status,effective_from,effective_to,zone_ids,lead_time_hours,note').order('effective_from', { ascending: false })), [], ['partner_offers']);
  // buying rates (the partner's own rate per service): only rate readers may load them; others see selling prices only
  const canSeeRates = RATE_ROLES.includes(profile?.role);
  const rates = useLoad(() => (canSeeRates
    ? q(db.from('provider_rates').select('id,provider_id,service_id,unit,rate,tax_basis,effective_from,effective_to,status,note').eq('status', 'valid').order('effective_from', { ascending: false })).catch(() => [])
    : Promise.resolve([])), [canSeeRates], ['provider_rates']);
  const svcs = useLoad(() => q(db.from('services').select('id,code,name,category,unit,tax_basis,price').order('code')), [], ['services']);
  const [search, setSearch] = useState('');
  const [catFilter, setCatFilter] = useState('');
  const zones = useLoad(() => q(db.from('zones').select('id,name,active').is('active', true).order('name')), [], ['zones']);
  const pz = useLoad(() => q(db.from('provider_zones').select('provider_id,zone_id')), [], ['provider_zones']);

  const all = prov.data || [];
  const active = all.filter((p) => p.active);
  const archived = all.filter((p) => !p.active);
  const S = Object.fromEntries((svcs.data || []).map((s) => [s.id, s]));
  const Z = Object.fromEntries((zones.data || []).map((z) => [z.id, z.name]));

  const zonesByProv = {};
  for (const row of (pz.data || [])) {
    if (!zonesByProv[row.provider_id]) zonesByProv[row.provider_id] = [];
    zonesByProv[row.provider_id].push(row.zone_id);
  }

  const byProvider = {};
  for (const o of (offers.data || [])) {
    (byProvider[o.provider_id] = byProvider[o.provider_id] || []).push(o);
  }
  const activeByProvider = {};
  for (const p of active) {
    activeByProvider[p.id] = (byProvider[p.id] || []).filter((o) => o.status === 'active' && o.effective_from <= TODAY && (!o.effective_to || o.effective_to > TODAY));
  }

  // every service a partner has a rate or a selling price for: one row per service and unit (per variant for offers)
  const ratesByProvider = {};
  for (const r of (rates.data || [])) {
    if (r.effective_to && r.effective_to <= TODAY) continue;
    (ratesByProvider[r.provider_id] = ratesByProvider[r.provider_id] || []).push(r);
  }
  const serviceRows = useMemo(() => {
    const out = {};
    for (const p of active) {
      const rows = [];
      const provRates = ratesByProvider[p.id] || [];
      // current buying rate per service + unit (an in-force one wins over one starting later)
      const rateFor = {};
      for (const r of provRates) {
        const k = `${r.service_id}|${unitKey(r.unit)}`;
        const cur = rateFor[k];
        if (!cur || (inForce(r.effective_from, r.effective_to) && !inForce(cur.effective_from, cur.effective_to))) rateFor[k] = r;
      }
      const used = new Set();
      for (const o of (activeByProvider[p.id] || [])) {
        const k = `${o.service_id}|${unitKey(o.unit)}`;
        const r = rateFor[k] || null;
        if (r) used.add(k);
        rows.push({ key: `o-${o.id}`, service_id: o.service_id, unit: o.unit, variant: o.variant || 'Standard', buying: r ? r.rate : null,
          selling: o.price, selling_from: 'offer', tax_basis: r?.tax_basis, lead_time_hours: o.lead_time_hours, zone_ids: o.zone_ids,
          effective_from: o.effective_from, effective_to: o.effective_to, status: o.status, note: o.note });
      }
      for (const [k, r] of Object.entries(rateFor)) {
        if (used.has(k)) continue;
        const s = S[r.service_id] || {};
        rows.push({ key: `r-${r.id}`, service_id: r.service_id, unit: r.unit, variant: 'Standard', buying: r.rate,
          selling: Number(s.price) > 0 ? s.price : null, selling_from: 'rate_card', tax_basis: r.tax_basis, lead_time_hours: null, zone_ids: null,
          effective_from: r.effective_from, effective_to: r.effective_to, status: 'active', note: r.note });
      }
      rows.sort((a, b) => {
        const sa = S[a.service_id] || {}; const sb = S[b.service_id] || {};
        return String(sa.category || '').localeCompare(String(sb.category || '')) || String(sa.name || '').localeCompare(String(sb.name || '')) || String(a.unit).localeCompare(String(b.unit));
      });
      out[p.id] = rows;
    }
    return out;
  },[prov.data, offers.data, rates.data, svcs.data]);

  const tabs = active.map((p) => [p.id, p.name, (serviceRows[p.id] || []).length]);
  useEffect(() => { if (tab === '' && active.length) setTab(active[0].id); }, [active, tab]);

  const selected = () => all.find((p) => p.id === tab) || null;

  const stateOf = (r) => {
    if (r.status === 'replaced') return ['', 'Replaced'];
    if (r.status === 'ended' || (r.effective_to && r.effective_to <= TODAY)) return ['', 'Ended'];
    if (r.effective_from > TODAY) return ['info', 'Starts later'];
    if (r.status === 'paused') return ['warn', 'Paused'];
    return ['ok', 'Active today'];
  };

  const zoneNames = (ids) => (ids || []).map((zid) => Z[zid] || zid).join(', ') || 'All areas';

  const pzIds = new Set(zonesByProv[tab] || []);
  const [zoneSel, setZoneSel] = useState(() => new Set(pzIds));

  const [addForm, setAddForm] = useState({ code: '', name: '', contact_phone: '', categories: 'nursing, physio' });
  const [addZoneSel, setAddZoneSel] = useState(new Set());

  const addSave = () => run(async () => {
    const f = addForm;
    const code = String(f.code || '').trim().toUpperCase();
    if (!code || !/^[A-Z0-9_-]+$/.test(code)) { toast.error('Code must be uppercase letters, numbers, hyphens or underscores without spaces'); return; }
    if (!f.name.trim()) { toast.error('Partner name is required'); return; }
    const cats = f.categories.split(',').map((x) => x.trim()).filter(Boolean);
    await rpc('admin_add_partner', { p: { code, name: f.name.trim(), contact_phone: f.contact_phone.trim() || null, categories: cats, zone_ids: addZoneSel.size ? [...addZoneSel] : null } });
    setAddModal(false);
    setAddForm({ code: '', name: '', contact_phone: '', categories: 'nursing, physio' });
    setAddZoneSel(new Set());
    prov.reload();
  }, 'Partner added successfully');

  const [editForm, setEditForm] = useState({ name: '', contact_phone: '', categories: '' });

  const editSave = () => run(async () => {
    const p = editModal;
    const f = editForm;
    if (!f.name.trim()) { toast.error('Partner name is required'); return; }
    const cats = f.categories.split(',').map((x) => x.trim()).filter(Boolean);
    await rpc('admin_update_partner', { p: { id: p.id, name: f.name.trim(), contact_phone: f.contact_phone.trim() || null, categories: cats } });
    setEditModal(null);
    prov.reload();
  }, 'Partner updated successfully');

  const [confirmCode, setConfirmCode] = useState('');
  const [archiveReason, setArchiveReason] = useState('');

  const archiveSave = () => run(async () => {
    const p = archiveModal;
    if (confirmCode.trim().toUpperCase() !== p.code) { toast.error(`Type partner code "${p.code}" to confirm archiving`); return; }
    if (!archiveReason.trim()) { toast.error('Provide a reason for archiving'); return; }
    await rpc('archive_partner', { p_provider: p.id, p_reason: archiveReason.trim() });
    setArchiveModal(null);
    setConfirmCode('');
    setArchiveReason('');
    prov.reload();
  }, 'Partner archived successfully');

  const [restoreReason, setRestoreReason] = useState('');

  const restoreSave = () => run(async () => {
    const p = restoreModal;
    if (!restoreReason.trim()) { toast.error('Provide a reason for restoration'); return; }
    await rpc('restore_partner', { p_provider: p.id, p_reason: restoreReason.trim() });
    setRestoreModal(null);
    setRestoreReason('');
    prov.reload();
  }, 'Partner restored successfully');

  const zoneSave = () => run(async () => {
    const p = zoneModal;
    await rpc('set_provider_zones', { p_provider: p.id, p_zone_ids: zoneSel.size ? [...zoneSel] : null });
    setZoneModal(null);
    pz.reload();
    prov.reload();
  }, 'Service zones updated');

  // ------------------------------------------------------------------ partner list extractor (CSV / Excel bulk import)
  const [importModal, setImportModal] = useState(false);
  const [importFile, setImportFile] = useState(null); // { name, wb, sheet, grid, head }
  const [importMap, setImportMap] = useState({});
  const [importHead, setImportHead] = useState(0);
  const [importSheet, setImportSheet] = useState('');
  const [importEdits, setImportEdits] = useState({}); // row -> {code, name, phone, categories, zones}

  const normalizeCode = (c) => String(c || '').trim().toUpperCase().replace(/[^A-Z0-9_-]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');


  const sheetGrid = (ws) => {
    const range = XLSX.utils.decode_range(ws['!ref'] || 'A1');
    const rows = [];
    const cols = [];
    for (let r = range.s.r; r <= range.e.r; r++) {
      const cells = [];
      for (let c = range.s.c; c <= range.e.c; c++) {
        const cell = ws[XLSX.utils.encode_cell({ r, c })];
        cells.push(cell ? (cell.v == null ? '' : String(cell.v)) : '');
      }
      rows.push({ n: r + 1, cells });
    }
    for (let c = range.s.c; c <= range.e.c; c++) {
      const cell = ws[XLSX.utils.encode_cell({ r: range.s.r, c })];
      cols.push(cell ? (cell.v == null ? '' : String(cell.v)) : '');
    }
    return { rows, cols };
  };
  const firstHeader = (rows) => rows.findIndex((g) => g.cells.some((c) => String(c).trim())) ;

  const openImportFile = (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    e.target.value = '';
    run(async () => {
      setImportResolutions({});
      setImportFile(null);
      setImportMap({});
      setImportHead(0);
      setImportSheet('');
      if (!/\.(xlsx|xls|csv)$/i.test(f.name) || !f.size) throw new Error('Choose a non-empty Excel or CSV file.');
      const csv = /\.csv$/i.test(f.name);
      const wb = XLSX.read(await f.arrayBuffer(), { type: 'array', cellDates: false, raw: csv });
      if (!wb.SheetNames.length) throw new Error('No worksheets found in this file.');
      const sheet = wb.SheetNames[0];
      const grid = sheetGrid(wb.Sheets[sheet]);
      const head = firstHeader(grid.rows);
      setImportFile({ name: f.name, wb, sheet, grid, head: head >= 0 ? head : 0 });
      setImportSheet(sheet);
      setImportMap(autoImportMap(grid.rows[head >= 0 ? head : 0]?.cells || []));
    }, 'File loaded');
  };

  const existingCodes = new Set((all || []).map((p) => String(p.code).toUpperCase()));
  const codesInFile = new Set();

  const importRows = useMemo(() => {
    if (!importFile) return [];
    const { grid, head } = importFile;
    const rows = grid.rows.slice(head + 1).filter((g) => g.cells.some((c) => String(c).trim()));
    const mapped = [];
    codesInFile.clear();
    for (const g of rows) {
      const cell = (k) => {
        const idx = Number(importMap[k]);
        return importMap[k] !== '' && importMap[k] != null ? String(g.cells[idx] ?? '').trim() : '';
      };
      const rawCode = cell('code');
      const rawName = cell('name');
      const phone = cell('phone');
      const categories = cell('categories');
      const zoneText = cell('zones');
      const edit = importEdits[g.n] || {};
      const code = edit.code || normalizeCode(rawCode);
      const name = edit.name || rawName;
      const errors = [];
      if (!rawCode) errors.push('Partner code is required');
      else if (!code) errors.push('Partner code could not be normalized (use letters/numbers)');
      else if (existingCodes.has(code)) errors.push(`Code "${code}" already exists`);
      else if (codesInFile.has(code)) errors.push(`Duplicate code "${code}" in this file`);
      else codesInFile.add(code);
      if (!name) errors.push('Partner name is required');
      const zoneIds = [];
      if (zoneText) {
        for (const zname of zoneText.split(/[,\/;]/)) {
          const trimmed = zname.trim();
          if (!trimmed) continue;
          const z = (zones.data || []).find((x) => x.name.toLowerCase() === trimmed.toLowerCase());
          if (z) zoneIds.push(z.id);
        }
      }
      mapped.push({ row: g.n, code, name, phone, categories, zones: zoneText, zoneIds, errors, status: errors.length ? 'error' : 'new', rawCode });
    }
    return mapped;
  }, [importFile, importMap, zones.data, existingCodes, importEdits]);

  const canImport = importRows.length > 0 && !importRows.some((r) => r.status === 'error');

  const runImport = () => run(async () => {
    if (!canImport) throw new Error('Fix the row errors before importing.');
    for (const r of importRows) {
      const cats = r.categories.split(',').map((x) => x.trim()).filter(Boolean);
      await rpc('admin_add_partner', {
        p: { code: r.code, name: r.name, contact_phone: r.phone || null, categories: cats, zone_ids: r.zoneIds.length ? r.zoneIds : null },
      });
    }
    setImportModal(false);
    setImportFile(null);
    setImportMap({});
    setImportEdits({});
    prov.reload();
  }, `${importRows.length} partner(s) imported`);

  const autoImportMap = (heads) => {
    const map = {};
    const guess = (key, keywords) => {
      const idx = heads.findIndex((h) => keywords.some((k) => String(h || '').toLowerCase().includes(k)));
      if (idx >= 0) map[key] = String(idx);
    };
    guess('code', ['code', 'partner code', 'partner id', 'partner_code', 'vid', 'id', 'partnerid', 'partner id']);
    guess('name', ['name', 'partner name', 'partner', 'supplier', 'party', 'partner_name', 'partnername', 'firm', 'company']);
    guess('phone', ['phone', 'contact', 'mobile', 'tel', 'telephone', 'cell', 'number']);
    guess('categories', ['category', 'categories', 'service', 'type', 'segment']);
    guess('zones', ['zone', 'zones', 'area', 'areas', 'location', 'city', 'region', 'pincode']);
    return map;
  };


  if (prov.loading || offers.loading || svcs.loading || zones.loading || pz.loading) return <div className="page"><Skeleton lines={6} /></div>;
  if (prov.error || offers.error || svcs.error || zones.error || pz.error) return <ErrorNote error={prov.error || offers.error || svcs.error || zones.error || pz.error} />;

  const viewOK = VIEW_ROLES.includes(profile?.role) || profile?.role === 'administrator';
  if (!viewOK) return <Empty title="Not available to your role" />;

  const p = selected();

  return (
    <>
      <PageHead title="Partners" sub="Every partner has its own tab listing all its services and rates. Partner add / edit / archive is handled by Dispatcher and Administrator.">
        <div className="row gap-8 items-center">
          {isWrite && <Check label="Show archived" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />}
          {isWrite && <Button size="sm" kind="primary" icon="plus" disabled={busy} onClick={() => { setAddForm({ code: '', name: '', contact_phone: '', categories: 'nursing, physio' }); setAddZoneSel(new Set()); setAddModal(true); }}>Add partner</Button>}
          {isWrite && <Button size="sm" icon="upload" onClick={() => setImportModal(true)}>Import partner list</Button>}
        </div>
      </PageHead>

      {active.length === 0
        ? <Empty title="No partners">No active partners. Dispatcher or Administrator can add a partner using &quot;Add partner&quot; above.</Empty>
        : (
          <div className="col gap-12">
            <Panel tight>
              <Tabs tabs={tabs} value={tab} onChange={(v) => { setTab(v); setSearch(''); setCatFilter(''); }} />
            </Panel>

            {showArchived && archived.length > 0 && (
              <Panel tight title="Archived partners">
                <div className="table-wrap"><table className="t compact">
                  <thead><tr><th>Partner</th><th>Categories</th><th className="right">Actions</th></tr></thead>
                  <tbody>
                    {archived.map((row) => (
                      <tr key={row.id}>
                        <td><strong>{row.name}</strong> <span className="mono tiny muted">({row.code})</span><div className="tiny danger-text">Archived: {row.archive_reason || '–'}</div></td>
                        <td className="small muted">{ (row.categories || []).join(', ') || '–' }</td>
                        <td className="right nowrap">{isWrite && <Button size="xs" kind="primary" onClick={() => { setRestoreModal(row); setRestoreReason(''); }}>Restore</Button>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table></div>
              </Panel>
            )}

            {p && (
              <Panel tight>
                <div className="row between wrap gap-8 items-center mb-10">
                  <div>
                    <strong className="upper small">Partner · {p.name}</strong>
                    <div className="tiny muted">Every service this partner provides, with the partner's buying rate and the price the patient is quoted.</div>
                  </div>
                  <div className="row gap-8 items-center">
                    {isWrite && <Button size="sm" icon="edit" onClick={() => { setEditModal(p); setEditForm({ name: p.name || '', contact_phone: p.contact_phone || '', categories: (p.categories || []).join(', ') }); }}>Edit partner</Button>}
                    {isWrite && p.active && <Button size="sm" icon="pin" onClick={() => { setZoneModal(p); setZoneSel(new Set(zonesByProv[tab] || [])); }}>Service zones</Button>}
                    {isWrite && p.active && <Button size="xs" kind="danger" onClick={() => { setArchiveModal(p); setConfirmCode(''); setArchiveReason(''); }}>Archive</Button>}
                  </div>
                </div>
                <div className="panel-body">
                  <dl className="kv grid g2">
                    <dt>Partner</dt><dd><strong>{p.name}</strong> <span className="mono">({p.code})</span></dd>
                    <dt>Categories</dt><dd>{(p.categories || []).join(', ') || '–'}</dd>
                    <dt>Service zones</dt><dd>{zoneNames(zonesByProv[tab] || [])}</dd>
                    <dt>Contact phone</dt><dd className="mono">{p.contact_phone || '–'}</dd>
                    <dt>Status</dt><dd>{p.active ? <Badge kind="ok">Active</Badge> : <Badge kind="danger">Archived</Badge>}</dd>
                    {p.archive_reason && (<><dt>Archive reason</dt><dd className="tiny danger-text">{p.archive_reason}</dd></>)}
                  </dl>
                </div>
              </Panel>
            )}

            {p && (() => {
              const rows = serviceRows[tab] || [];
              const cats = [...new Set(rows.map((r) => (S[r.service_id] || {}).category).filter(Boolean))].sort();
              const needle = search.trim().toLowerCase();
              const shown = rows.filter((r) => {
                const s = S[r.service_id] || {};
                if (catFilter && s.category !== catFilter) return false;
                if (!needle) return true;
                return `${s.code || ''} ${s.name || ''} ${r.variant || ''} ${r.unit || ''}`.toLowerCase().includes(needle);
              });
              return (
                <Panel tight title={`Services and rates · ${p.name} (${rows.length})`}>
                  {rows.length > 0 && (
                    <div className="row gap-8 wrap items-center mb-10">
                      <Input style={{ maxWidth: 280 }} placeholder="Search service, code or unit" value={search} onChange={(e) => setSearch(e.target.value)} />
                      <Select style={{ maxWidth: 220 }} placeholder="All categories" options={cats} value={catFilter} onChange={(e) => setCatFilter(e.target.value)} />
                      {(needle || catFilter) && <span className="tiny muted">{shown.length} of {rows.length}</span>}
                    </div>
                  )}
                  {rates.loading
                    ? <TableSkeleton rows={6} />
                    : rows.length === 0
                      ? <Empty title="No services yet">This partner has no buying rates or selling prices. Upload its price list in Settings &gt; Rate card &gt; Partner prices.</Empty>
                      : shown.length === 0
                        ? <Empty title="No match">No service of this partner matches the search.</Empty>
                        : (
                          <div className="table-wrap"><table className="t compact">
                            <thead>
                              <tr>
                                <th>Service</th><th>Category</th><th>Variant</th><th className="nowrap">Unit</th>
                                {canSeeRates && <th className="num nowrap">Buying rate</th>}
                                <th className="num nowrap">Patient price</th><th className="nowrap">GST</th><th className="nowrap">From</th><th className="nowrap">To</th><th className="nowrap">State</th>
                              </tr>
                            </thead>
                            <tbody>
                              {shown.map((r) => {
                                const s = S[r.service_id] || {};
                                const [k, l] = stateOf(r);
                                const extra = [r.lead_time_hours != null ? `Lead time ${r.lead_time_hours}h` : '', r.zone_ids && r.zone_ids.length ? `Areas: ${zoneNames(r.zone_ids)}` : '', r.note || ''].filter(Boolean).join(' · ');
                                const gst = r.tax_basis || s.tax_basis;
                                return (
                                  <tr key={r.key}>
                                    <td><span className="mono small">{s.code}</span> {s.name || 'Unknown service'}{extra && <div className="tiny muted">{extra}</div>}</td>
                                    <td className="small">{s.category || '–'}</td>
                                    <td className="small">{r.variant}</td>
                                    <td className="small nowrap">per {r.unit}</td>
                                    {canSeeRates && <td className="num font-bold">{r.buying != null ? inr(r.buying) : <span className="faint">–</span>}</td>}
                                    <td className="num">{r.selling != null ? inr(r.selling) : <span className="faint">–</span>}{r.selling != null && r.selling_from === 'rate_card' && <div className="tiny muted">Rate card</div>}</td>
                                    <td className="small nowrap">{GST[gst] || gst || '–'}</td>
                                    <td className="small nowrap">{r.effective_from ? r.effective_from.slice(0, 10) : '–'}</td>
                                    <td className="small nowrap">{r.effective_to ? r.effective_to.slice(0, 10) : <span className="faint">open</span>}</td>
                                    <td><Badge kind={k}>{l}</Badge></td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table></div>
                        )}
                </Panel>
              );
            })()}
          </div>
        )
      }

      {addModal && (
        <Modal title="Add partner" onClose={() => setAddModal(false)}
          footer={<>
            <Button onClick={() => setAddModal(false)}>Cancel</Button>
            <Button kind="primary" disabled={busy} onClick={addSave}>Save partner</Button>
          </>}>
          <div className="form-grid">
            <Field label="Partner code" hint="e.g. BMM, uppercase, no spaces" required>
              <Input className="mono" value={addForm.code} onChange={(e) => setAddForm({ ...addForm, code: e.target.value.toUpperCase() })} placeholder="ABC" autoFocus />
            </Field>
            <Field label="Partner name" required>
              <Input value={addForm.name} onChange={(e) => setAddForm({ ...addForm, name: e.target.value })} placeholder="Partner company name" />
            </Field>
            <Field label="Contact phone">
              <PhoneInput className="mono" value={addForm.contact_phone} onChange={(e) => setAddForm({ ...addForm, contact_phone: e.target.value })} placeholder="+91..." />
            </Field>
            <Field label="Categories" hint="Comma-separated (e.g. nursing, physio, beds)">
              <Input value={addForm.categories} onChange={(e) => setAddForm({ ...addForm, categories: e.target.value })} />
            </Field>
            <div className="span2">
              <div className="small font-weight-600 mb-6">Service zones covered:</div>
              <div className="col gap-4">
                {(zones.data || []).map((z) => (
                  <Check key={z.id} label={z.name} checked={addZoneSel.has(z.id)} onChange={() => setAddZoneSel((prev) => { const next = new Set(prev); if (next.has(z.id)) next.delete(z.id); else next.add(z.id); return next; })} />
                ))}
              </div>
            </div>
          </div>
        </Modal>
      )}

      {editModal && (
        <Modal title={`Edit partner · ${editModal.code}`} onClose={() => setEditModal(null)}
          footer={<>
            <Button onClick={() => setEditModal(null)}>Cancel</Button>
            <Button kind="primary" disabled={busy} onClick={editSave}>Save changes</Button>
          </>}>
          <div className="form-grid">
            <Field label="Partner code" hint="Cannot be changed">
              <Input className="mono" value={editModal.code} readOnly />
            </Field>
            <Field label="Partner name" required>
              <Input value={editForm.name} onChange={(e) => setEditForm({ ...editForm, name: e.target.value })} placeholder="Partner company name" autoFocus />
            </Field>
            <Field label="Contact phone">
              <PhoneInput className="mono" value={editForm.contact_phone} onChange={(e) => setEditForm({ ...editForm, contact_phone: e.target.value })} placeholder="+91..." />
            </Field>
            <Field label="Categories" hint="Comma-separated (e.g. nursing, physio, beds)">
              <Input value={editForm.categories} onChange={(e) => setEditForm({ ...editForm, categories: e.target.value })} />
            </Field>
          </div>
        </Modal>
      )}

      {archiveModal && (
        <Modal title={`Archive partner · ${archiveModal.code} (${archiveModal.name})`} onClose={() => setArchiveModal(null)}
          footer={<>
            <Button onClick={() => setArchiveModal(null)}>Cancel</Button>
            <Button kind="danger" disabled={busy || confirmCode.trim().toUpperCase() !== archiveModal.code || !archiveReason.trim()} onClick={archiveSave}>
              Archive partner
            </Button>
          </>}>
          <div className="col gap-12 small">
            <div className="badge danger p-10 mb-8" style={{ whiteSpace: 'normal', height: 'auto' }}>
              <strong>Archiving removes this partner from all tabs.</strong> Staff logins linked to the partner are deactivated. Prices stay on record but are no longer offered.
            </div>
            <Field label={`Type partner code "${archiveModal.code}" to confirm`} required>
              <Input className="mono" value={confirmCode} onChange={(e) => setConfirmCode(e.target.value)} placeholder={archiveModal.code} />
            </Field>
            <Field label="Archive reason" required>
              <Textarea rows={2} value={archiveReason} onChange={(e) => setArchiveReason(e.target.value)} placeholder="e.g. Partner terminated contract" />
            </Field>
          </div>
        </Modal>
      )}

      {restoreModal && (
        <Modal title={`Restore partner · ${restoreModal.code} (${restoreModal.name})`} onClose={() => setRestoreModal(null)}
          footer={<>
            <Button onClick={() => setRestoreModal(null)}>Cancel</Button>
            <Button kind="primary" disabled={busy || !restoreReason.trim()} onClick={restoreSave}>Restore partner</Button>
          </>}>
          <div className="col gap-12 small">
            <div>Restoring this partner reactivates its profile so it appears as a tab again. Prices must be re-uploaded.</div>
            <Field label="Restoration reason" required>
              <Textarea rows={2} value={restoreReason} onChange={(e) => setRestoreReason(e.target.value)} placeholder="e.g. Contract renewed" />
            </Field>
          </div>
        </Modal>
      )}

      {zoneModal && (
        <Modal title={`Service zones · ${zoneModal.code}`} onClose={() => setZoneModal(null)}
          footer={<>
            <Button onClick={() => setZoneModal(null)}>Cancel</Button>
            <Button kind="primary" disabled={busy} onClick={zoneSave}>Save zones</Button>
          </>}>
          <div className="col gap-8">
            <div className="small muted">Select the service zones covered by {zoneModal.name}.</div>
            {(zones.data || []).length
              ? (zones.data || []).map((z) => (
                <Check key={z.id} label={z.name} checked={zoneSel.has(z.id)} onChange={() => setZoneSel((prev) => { const next = new Set(prev); if (next.has(z.id)) next.delete(z.id); else next.add(z.id); return next; })} />
              ))
              : <div className="small muted">No active zones configured. Add zones in Settings &gt; Zones first.</div>
            }
          </div>
        </Modal>
      )}

      {importModal && (
        <Modal title="Import partner list (Excel / CSV)" wide onClose={() => setImportModal(false)}
          footer={<>
            <Button onClick={() => setImportModal(false)}>Cancel</Button>
            {canImport && <Button kind="primary" disabled={busy} onClick={runImport}>Import partners</Button>}
          </>}>
          <div className="col gap-12 small">
            <div className="row wrap items-center gap-8 p-8 bg-subtle radius-4">
              <div>
                <strong>Partner list file</strong>
                <div className="tiny muted">Upload a CSV or Excel sheet with one partner per row. Columns are auto-detected; remap any column below.</div>
              </div>
              <Button size="sm" kind="ghost" icon="download" onClick={() => {
                const wb = XLSX.utils.book_new();
                XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
                  ['Partner code', 'Partner name', 'Contact phone', 'Categories', 'Zones'],
                  ['NURSECARE', 'Nurse Care Services', '+919800000000', 'nursing, physio', 'Khar, Bandra'],
                  ['BEDRENT', 'Bed Rental Co', '+919800000001', 'beds, equipment', 'Mahim'],
                ]), 'Partners');
                XLSX.writeFile(wb, 'partner-list-template.xlsx');
              }}>Download template</Button>
            </div>

            <div className="row wrap gap-8 items-end">
              <Field label="Partner list file (.xlsx or .csv)">
                <input type="file" accept=".xlsx,.xls,.csv" aria-label="Partner list file" disabled={busy} onChange={openImportFile} />
              </Field>
              {importFile && importFile.wb.SheetNames.length > 1 && (
                <Field label="Worksheet">
                  <Select value={importSheet} disabled={busy} onChange={(e) => {
                    const grid = sheetGrid(importFile.wb.Sheets[e.target.value]);
                    const head = firstHeader(grid.rows);
                    setImportFile({ ...importFile, sheet: e.target.value, grid, head: head >= 0 ? head : 0 });
                    setImportSheet(e.target.value);
                    setImportMap(autoImportMap(grid.rows[head >= 0 ? head : 0]?.cells || []));
                  }} options={importFile.wb.SheetNames.map((s) => [s, s])} />
                </Field>
              )}
              {importFile && (
                <Field label="Header row">
                  <Select value={String(importHead)} disabled={busy} onChange={(e) => setImportHead(Number(e.target.value))}
                    options={importFile.grid.rows.slice(0, 15).map((g, i) => [String(i), `Row ${g.n}: ${g.cells.filter(Boolean).slice(0, 4).join(', ').slice(0, 60) || '(empty)'}`])} />
                </Field>
              )}
            </div>

            {importFile && importRows.length === 0 && <div className="muted">No data rows found below header row {importHead + 1} in this worksheet.</div>}

            {importFile && importRows.length > 0 && (
              <>
                <div className="row gap-8 items-center mb-6 p-8 bg-subtle radius-4">
                  <div><strong>Column mapping ({importRows.length} rows)</strong></div>
                  <div className="tiny muted">Unmapped columns are ignored.</div>
                </div>
                <div className="grid g4" style={{ gap: 10 }}>
                  {[['code', 'Partner code'], ['name', 'Partner name'], ['phone', 'Contact phone'], ['categories', 'Categories'], ['zones', 'Zones']].map(([k, label]) => (
                    <Field key={k} label={label}>
                      <Select value={importMap[k] ?? ''} disabled={busy}
                        onChange={(e) => { setImportMap((prev) => ({ ...prev, [k]: e.target.value })); }}
                        placeholder="Not in this file"
                        options={importFile.grid.rows[importHead]?.cells.map((h, i) => [String(i), `${importFile.grid.cols[i] || i}: ${h || '(no heading)'}`])} />
                    </Field>
                  ))}
                </div>

                {importRows.some((r) => r.status === 'error') && (
                  <div className="danger-text">{importRows.filter((r) => r.status === 'error').length} row(s) have errors. Fix the file or mapping and re-check.</div>
                )}

                <div className="p-8 bg-subtle radius-4 max-h-72 overflow-auto">
                  <table className="t compact small">
                    <thead>
                      <tr><th>Row</th><th>Code</th><th>Name</th><th>Phone</th><th>Categories</th><th>Zones</th><th>Status</th><th className="right">Errors</th></tr>
                    </thead>
                    <tbody>
                      {importRows.map((r) => {
                        const isErr = r.status === 'error';
                        const codeChanged = r.rawCode && r.code !== r.rawCode;
                        return (
                          <tr key={r.row} className={isErr ? 'danger-bg' : ''}>
                            <td className="mono">{r.row}</td>
                            <td className="mono small">
                              {isErr ? (
                                <Input className="mono small" value={r.code} onChange={(e) => setImportEdit(r.row, 'code', e.target.value)} />
                              ) : (
                                <>{r.code}
                                {codeChanged && <span className="tiny muted"> ← {r.rawCode}</span>}
                                </>
                              )}
                            </td>
                            <td>
                              {isErr ? (
                                <Input value={r.name} onChange={(e) => setImportEdit(r.row, 'name', e.target.value)} />
                              ) : (
                                r.name || '–'
                              )}
                            </td>
                            <td className="mono small">{r.phone || '–'}</td>
                            <td className="small">{r.categories || '–'}</td>
                            <td className="small">{r.zones || 'All areas'}</td>
                            <td>{isErr ? <Badge kind="danger">Error</Badge> : <Badge kind="ok">New</Badge>}</td>
                            <td className="right small danger-text">{r.errors.join('; ')}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {canImport && (
                  <div className="row gap-8 items-center">
                    <div><strong>{importRows.length} partner(s) ready to import.</strong></div>
                    <div className="tiny muted">Existing codes are skipped; new partners are created active.</div>
                  </div>
                )}
              </>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
