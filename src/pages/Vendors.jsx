import { useState, useEffect, useMemo } from 'react';
import * as XLSX from 'xlsx';
import { db, q, rpc } from '../lib/db.js';
import { useLoad } from '../lib/hooks.js';
import { useAuth } from '../lib/auth.jsx';
import { inr } from '../lib/fmt.js';
import {
  PageHead, Panel, Tabs, Badge, Button, Modal, Field, Input, Textarea, Check,
  TableSkeleton, Skeleton, Empty, ErrorNote, useToast, useAction,
} from '../components/ui.jsx';
import Icon from '../components/icons.jsx';

const GST = { incl_gst: 'Includes GST', excl_gst: 'GST extra', no_gst: 'No GST charged' };
const VIEW_ROLES = ['dispatcher', 'administrator', 'supervisor', 'coordinator', 'client_manager'];
const TODAY = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);

export default function Vendors() {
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
  const offers = useLoad(() => q(db.from('vendor_offers').select('id,service_id,provider_id,price,unit,variant,status,effective_from,effective_to,zone_ids,lead_time_hours,note').order('effective_from', { ascending: false })), [], ['vendor_offers']);
  const svcs = useLoad(() => q(db.from('services').select('id,code,name,category,unit,tax_basis').order('code')), [], ['services']);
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

  const tabs = active.map((p) => [p.id, p.name, (activeByProvider[p.id] || []).length]);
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
    if (!f.name.trim()) { toast.error('Vendor name is required'); return; }
    const cats = f.categories.split(',').map((x) => x.trim()).filter(Boolean);
    await rpc('admin_add_vendor', { p: { code, name: f.name.trim(), contact_phone: f.contact_phone.trim() || null, categories: cats, zone_ids: addZoneSel.size ? [...addZoneSel] : null } });
    setAddModal(false);
    setAddForm({ code: '', name: '', contact_phone: '', categories: 'nursing, physio' });
    setAddZoneSel(new Set());
    prov.reload();
  }, 'Vendor added successfully');

  const [editForm, setEditForm] = useState({ name: '', contact_phone: '', categories: '' });

  const editSave = () => run(async () => {
    const p = editModal;
    const f = editForm;
    if (!f.name.trim()) { toast.error('Vendor name is required'); return; }
    const cats = f.categories.split(',').map((x) => x.trim()).filter(Boolean);
    await rpc('admin_update_vendor', { p: { id: p.id, name: f.name.trim(), contact_phone: f.contact_phone.trim() || null, categories: cats } });
    setEditModal(null);
    prov.reload();
  }, 'Vendor updated successfully');

  const [confirmCode, setConfirmCode] = useState('');
  const [archiveReason, setArchiveReason] = useState('');

  const archiveSave = () => run(async () => {
    const p = archiveModal;
    if (confirmCode.trim().toUpperCase() !== p.code) { toast.error(`Type vendor code "${p.code}" to confirm archiving`); return; }
    if (!archiveReason.trim()) { toast.error('Provide a reason for archiving'); return; }
    await rpc('archive_vendor', { p_provider: p.id, p_reason: archiveReason.trim() });
    setArchiveModal(null);
    setConfirmCode('');
    setArchiveReason('');
    prov.reload();
  }, 'Vendor archived successfully');

  const [restoreReason, setRestoreReason] = useState('');

  const restoreSave = () => run(async () => {
    const p = restoreModal;
    if (!restoreReason.trim()) { toast.error('Provide a reason for restoration'); return; }
    await rpc('restore_vendor', { p_provider: p.id, p_reason: restoreReason.trim() });
    setRestoreModal(null);
    setRestoreReason('');
    prov.reload();
  }, 'Vendor restored successfully');

  const zoneSave = () => run(async () => {
    const p = zoneModal;
    await rpc('set_provider_zones', { p_provider: p.id, p_zone_ids: zoneSel.size ? [...zoneSel] : null });
    setZoneModal(null);
    pz.reload();
    prov.reload();
  }, 'Service zones updated');

  // ------------------------------------------------------------------ vendor list extractor (CSV / Excel bulk import)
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
      if (!rawCode) errors.push('Vendor code is required');
      else if (!code) errors.push('Vendor code could not be normalized (use letters/numbers)');
      else if (existingCodes.has(code)) errors.push(`Code "${code}" already exists`);
      else if (codesInFile.has(code)) errors.push(`Duplicate code "${code}" in this file`);
      else codesInFile.add(code);
      if (!name) errors.push('Vendor name is required');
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
      await rpc('admin_add_vendor', {
        p: { code: r.code, name: r.name, contact_phone: r.phone || null, categories: cats, zone_ids: r.zoneIds.length ? r.zoneIds : null },
      });
    }
    setImportModal(false);
    setImportFile(null);
    setImportMap({});
    setImportEdits({});
    prov.reload();
  }, `${importRows.length} vendor(s) imported`);

  const autoImportMap = (heads) => {
    const map = {};
    const guess = (key, keywords) => {
      const idx = heads.findIndex((h) => keywords.some((k) => String(h || '').toLowerCase().includes(k)));
      if (idx >= 0) map[key] = String(idx);
    };
    guess('code', ['code', 'vendor code', 'vendor id', 'vendor_code', 'vid', 'id', 'vendorid', 'vendor id']);
    guess('name', ['name', 'vendor name', 'vendor', 'supplier', 'party', 'vendor_name', 'vendorname', 'firm', 'company']);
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
      <PageHead title="Vendors" sub="Every added vendor gets its own tab with its active selling prices. Vendor add / edit / archive is handled by Dispatcher and Administrator.">
        <div className="row gap-8 items-center">
          {isWrite && <Check label="Show archived" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />}
          {isWrite && <Button size="sm" kind="primary" icon="plus" disabled={busy} onClick={() => { setAddForm({ code: '', name: '', contact_phone: '', categories: 'nursing, physio' }); setAddZoneSel(new Set()); setAddModal(true); }}>Add vendor</Button>}
          {isWrite && <Button size="sm" icon="upload" onClick={() => setImportModal(true)}>Import vendor list</Button>}
        </div>
      </PageHead>

      {active.length === 0
        ? <Empty title="No vendors">No active vendors. Dispatcher or Administrator can add a vendor using &quot;Add vendor&quot; above.</Empty>
        : (
          <div className="grid g-main-side">
            <Panel tight title="Vendors">
              <Tabs tabs={tabs} value={tab} onChange={setTab} />
              {showArchived && archived.length && (
                <div className="col gap-8 mt-12">
                  <Panel tight title="Archived vendors">
                    <div className="table-wrap"><table className="t compact">
                      <thead><tr><th>Vendor</th><th>Categories</th><th className="right">Actions</th></tr></thead>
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
                </div>
              )}
            </Panel>

            {p && (
              <Panel tight>
                <div className="row between wrap gap-8 items-center mb-10">
                  <div>
                    <strong className="upper small">Vendor · {p.name}</strong>
                    <div className="tiny muted">Active selling prices for this vendor. Each line on a case is priced according to the vendor chosen on the case.</div>
                  </div>
                  <div className="row gap-8 items-center">
                    {isWrite && <Button size="sm" icon="edit" onClick={() => { setEditModal(p); setEditForm({ name: p.name || '', contact_phone: p.contact_phone || '', categories: (p.categories || []).join(', ') }); }}>Edit vendor</Button>}
                    {isWrite && p.active && <Button size="xs" kind="danger" onClick={() => { setArchiveModal(p); setConfirmCode(''); setArchiveReason(''); }}>Archive</Button>}
                    {isWrite && p.active && <Button size="sm" icon="pin" onClick={() => { setZoneModal(p); setZoneSel(new Set(zonesByProv[tab] || [])); }}>Service zones</Button>}
                  </div>
                </div>

                <div className="col gap-12">
                  <div className="panel-body col gap-10">
                    <dl className="kv grid g2">
                      <dt>Vendor</dt><dd><strong>{p.name}</strong> <span className="mono">({p.code})</span></dd>
                      <dt>Code</dt><dd className="mono">{p.code}</dd>
                      <dt>Categories</dt><dd>{(p.categories || []).join(', ') || '–'}</dd>
                      <dt>Service zones</dt><dd>{zoneNames(zonesByProv[tab] || [])}</dd>
                      <dt>Contact phone</dt><dd className="mono">{p.contact_phone || '–'}</dd>
                      <dt>Status</dt><dd>{p.active ? <Badge kind="ok">Active</Badge> : <Badge kind="danger">Archived</Badge>}</dd>
                      {p.archive_reason && (
                        <>
                          <dt>Archive reason</dt>
                          <dd className="tiny danger-text">{p.archive_reason}</dd>
                        </>
                      )}
                    </dl>
                  </div>

                  <Panel tight title={`Prices · ${p.name}`}>
                    {activeByProvider[tab] && activeByProvider[tab].length
                      ? (
                        <div className="table-wrap"><table className="t compact">
                          <thead>
                            <tr>
                              <th>Service</th><th>Variant</th><th className="nowrap">Unit</th><th className="num nowrap">Patient price</th><th className="nowrap">GST</th><th className="nowrap">Lead time</th><th>Zones</th><th className="nowrap">From</th><th className="nowrap">To</th><th className="nowrap">State</th>
                            </tr>
                          </thead>
                          <tbody>
                            {activeByProvider[tab].map((r) => {
                              const s = S[r.service_id] || {};
                              const [k, l] = stateOf(r);
                              const zoneNamesRow = zoneNames(r.zone_ids || []);
                              return (
                                <tr key={r.id} className={r.status === 'replaced' ? 'muted' : ''}>
                                  <td><span className="mono small">{s.code}</span> {s.name}</td>
                                  <td className="small">{r.variant || 'Standard'}</td>
                                  <td className="small nowrap">per {r.unit}</td>
                                  <td className="num font-bold">{inr(r.price)}</td>
                                  <td className="small nowrap">{GST[r.tax_basis] || r.tax_basis || '–'}</td>
                                  <td className="small">{r.lead_time_hours != null ? `${r.lead_time_hours}h` : '–'}</td>
                                  <td className="small" title={zoneNamesRow || 'All zones'}>{zoneNamesRow ? (zoneNamesRow.length > 20 ? zoneNamesRow.slice(0, 20) + '…' : zoneNamesRow) : <span className="faint">All</span>}</td>
                                  <td className="small nowrap">{r.effective_from ? r.effective_from.slice(0, 10) : '–'}</td>
                                  <td className="small nowrap">{r.effective_to ? r.effective_to.slice(0, 10) : <span className="faint">open</span>}</td>
                                  <td><Badge kind={k}>{l}</Badge></td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table></div>
                      )
                      : <Empty title="No active prices">This vendor has no active selling prices. Set them in Settings &gt; Rate card &gt; Vendor prices.</Empty>
                    }
                  </Panel>
                </div>
              </Panel>
            )}
          </div>
        )
      }

      {addModal && (
        <Modal title="Add vendor" onClose={() => setAddModal(false)}
          footer={<>
            <Button onClick={() => setAddModal(false)}>Cancel</Button>
            <Button kind="primary" disabled={busy} onClick={addSave}>Save vendor</Button>
          </>}>
          <div className="form-grid">
            <Field label="Vendor code" hint="e.g. BMM, uppercase, no spaces" required>
              <Input className="mono" value={addForm.code} onChange={(e) => setAddForm({ ...addForm, code: e.target.value.toUpperCase() })} placeholder="ABC" autoFocus />
            </Field>
            <Field label="Vendor name" required>
              <Input value={addForm.name} onChange={(e) => setAddForm({ ...addForm, name: e.target.value })} placeholder="Vendor company name" />
            </Field>
            <Field label="Contact phone">
              <Input className="mono" value={addForm.contact_phone} onChange={(e) => setAddForm({ ...addForm, contact_phone: e.target.value })} placeholder="+91..." />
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
        <Modal title={`Edit vendor · ${editModal.code}`} onClose={() => setEditModal(null)}
          footer={<>
            <Button onClick={() => setEditModal(null)}>Cancel</Button>
            <Button kind="primary" disabled={busy} onClick={editSave}>Save changes</Button>
          </>}>
          <div className="form-grid">
            <Field label="Vendor code" hint="Cannot be changed">
              <Input className="mono" value={editModal.code} readOnly />
            </Field>
            <Field label="Vendor name" required>
              <Input value={editForm.name} onChange={(e) => setEditForm({ ...editForm, name: e.target.value })} placeholder="Vendor company name" autoFocus />
            </Field>
            <Field label="Contact phone">
              <Input className="mono" value={editForm.contact_phone} onChange={(e) => setEditForm({ ...editForm, contact_phone: e.target.value })} placeholder="+91..." />
            </Field>
            <Field label="Categories" hint="Comma-separated (e.g. nursing, physio, beds)">
              <Input value={editForm.categories} onChange={(e) => setEditForm({ ...editForm, categories: e.target.value })} />
            </Field>
          </div>
        </Modal>
      )}

      {archiveModal && (
        <Modal title={`Archive vendor · ${archiveModal.code} (${archiveModal.name})`} onClose={() => setArchiveModal(null)}
          footer={<>
            <Button onClick={() => setArchiveModal(null)}>Cancel</Button>
            <Button kind="danger" disabled={busy || confirmCode.trim().toUpperCase() !== archiveModal.code || !archiveReason.trim()} onClick={archiveSave}>
              Archive vendor
            </Button>
          </>}>
          <div className="col gap-12 small">
            <div className="badge danger p-10 mb-8" style={{ whiteSpace: 'normal', height: 'auto' }}>
              <strong>Archiving removes this vendor from all tabs.</strong> Staff logins linked to the vendor are deactivated. Prices stay on record but are no longer offered.
            </div>
            <Field label={`Type vendor code "${archiveModal.code}" to confirm`} required>
              <Input className="mono" value={confirmCode} onChange={(e) => setConfirmCode(e.target.value)} placeholder={archiveModal.code} />
            </Field>
            <Field label="Archive reason" required>
              <Textarea rows={2} value={archiveReason} onChange={(e) => setArchiveReason(e.target.value)} placeholder="e.g. Vendor terminated contract" />
            </Field>
          </div>
        </Modal>
      )}

      {restoreModal && (
        <Modal title={`Restore vendor · ${restoreModal.code} (${restoreModal.name})`} onClose={() => setRestoreModal(null)}
          footer={<>
            <Button onClick={() => setRestoreModal(null)}>Cancel</Button>
            <Button kind="primary" disabled={busy || !restoreReason.trim()} onClick={restoreSave}>Restore vendor</Button>
          </>}>
          <div className="col gap-12 small">
            <div>Restoring this vendor reactivates its profile so it appears as a tab again. Prices must be re-uploaded.</div>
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
        <Modal title="Import vendor list (Excel / CSV)" wide onClose={() => setImportModal(false)}
          footer={<>
            <Button onClick={() => setImportModal(false)}>Cancel</Button>
            {canImport && <Button kind="primary" disabled={busy} onClick={runImport}>Import vendors</Button>}
          </>}>
          <div className="col gap-12 small">
            <div className="row wrap items-center gap-8 p-8 bg-subtle radius-4">
              <div>
                <strong>Vendor list file</strong>
                <div className="tiny muted">Upload a CSV or Excel sheet with one vendor per row. Columns are auto-detected; remap any column below.</div>
              </div>
              <Button size="sm" kind="ghost" icon="download" onClick={() => {
                const wb = XLSX.utils.book_new();
                XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
                  ['Vendor code', 'Vendor name', 'Contact phone', 'Categories', 'Zones'],
                  ['NURSECARE', 'Nurse Care Services', '+919800000000', 'nursing, physio', 'Khar, Bandra'],
                  ['BEDRENT', 'Bed Rental Co', '+919800000001', 'beds, equipment', 'Mahim'],
                ]), 'Vendors');
                XLSX.writeFile(wb, 'vendor-list-template.xlsx');
              }}>Download template</Button>
            </div>

            <div className="row wrap gap-8 items-end">
              <Field label="Vendor list file (.xlsx or .csv)">
                <input type="file" accept=".xlsx,.xls,.csv" aria-label="Vendor list file" disabled={busy} onChange={openImportFile} />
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
                  {[['code', 'Vendor code'], ['name', 'Vendor name'], ['phone', 'Contact phone'], ['categories', 'Categories'], ['zones', 'Zones']].map(([k, label]) => (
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
                    <div><strong>{importRows.length} vendor(s) ready to import.</strong></div>
                    <div className="tiny muted">Existing codes are skipped; new vendors are created active.</div>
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
