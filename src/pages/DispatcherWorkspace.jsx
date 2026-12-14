// Dispatcher workspace (decision of 8 Dec 2026, replaces the BMM workspace): Book My Medicare is only a partner now; the
// SecondMedic Dispatcher arranges the equipment, manpower and the rest for every partner-served case once the agent and
// coordinator have confirmed the requirements. Leads | Jobs | Products | Team, reusing the Provider leads, Provider
// fulfilment and Product knowledge screens across all partners. Supervisors, coordinators and Hinduja management open
// the same view to follow the work. What each login may read or do is still decided by the API and the database
// (RLS, migration 20261208180000_dispatcher_replaces_bmm), not by this page.
import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api.ts';
import { db, q, rpc } from '../lib/db.js';
import { useAuth } from '../lib/auth.jsx';
import { useLoad } from '../lib/hooks.js';
import { time, ago } from '../lib/fmt.js';
import { PageHead, Panel, Tabs, Badge, Empty, ErrorNote, TableSkeleton, Button, Modal, Field as F, Input, PhoneInput, Select, useAction } from '../components/ui.jsx';
import Icon from '../components/icons.jsx';
import StaffMap from '../components/StaffMap.jsx';
import Leads from './Leads.jsx';
import ProviderFulfilment from './ProviderFulfilment.jsx';
import Knowledge from './Knowledge.jsx';


const TASK_LABEL = {
  visit: 'Doctor visit',
  sample: 'Sample collection',
  ecg: 'ECG at home',
  xray: 'Portable X-ray',
  nursing: 'Nursing procedure',
  physio: 'Physiotherapy',
  delivery: 'Equipment delivery',
  pickup: 'Equipment pickup',
};

function slotLabel(s) {
  if (!s) return '–';
  const d = new Date(s);
  const end = new Date(d.getTime() + 60 * 60000);
  return `${time(d)} - ${time(end)}`;
}

export default function DispatcherWorkspace() {
  // cases sent here because no partner offers a service in the patient's area (ask_dispatcher_for_partner); before Booking
  const asks = useLoad(() => q(db.from('v_cases').select('id,case_no,patient_name,service_names,stage,zone_name,pending_since,pending_with_user')
    .eq('pending_with', 'dispatcher').in('stage', ['enquiry', 'pricing']).order('pending_since', { ascending: true })), [], ['cases']);
  const askCount = (asks.data || []).length;
  const tabs = [['partner', 'Partner needed', askCount], ['leads', 'Leads'], ['jobs', 'Jobs'], ['products', 'Products'], ['team', 'Team']];
  const [tab, setTab] = useState(null);
  // open on "Partner needed" while a case waits for a partner, else on Leads
  useEffect(() => { if (tab == null && asks.data) setTab(askCount ? 'partner' : 'leads'); }, [asks.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = tab || 'leads';
  return (
    <>
      <PageHead title="Dispatcher workspace"
        sub="Partner work for the SecondMedic Dispatcher once the agent and coordinator have confirmed the requirements: leads, jobs (staff and equipment), products and the field team, for every partner. Updates are live." />
      <div className="mb-16"><Tabs tabs={tabs} value={shown} onChange={setTab} /></div>
      {shown === 'partner' && <PartnerNeeded asks={asks} />}
      {shown === 'leads' && <Leads embedded byPatient />}
      {shown === 'jobs' && <ProviderFulfilment embedded />}
      {shown === 'products' && <Knowledge embedded />}
      {shown === 'team' && <Team />}
    </>
  );
}

// Cases waiting for the Dispatcher to find a partner: the service(s) asked for come from the "Find a partner" notice.
// Choosing a partner for every service on the case screen sends the case back to the agent by itself
// (trg_partner_found_hand_back), and it leaves this list.
function PartnerNeeded({ asks }) {
  const nav = useNavigate();
  const notes = useLoad(() => q(db.from('notifications').select('link,body,created_at').eq('kind', 'partner_needed')
    .order('created_at', { ascending: false }).limit(200)), [], ['notifications']);
  const askFor = {};
  for (const n of (notes.data || [])) if (n.link && !askFor[n.link]) askFor[n.link] = n.body;
  const rows = asks.data || [];
  return (
    <Panel tight title="Partner needed" sub="Cases waiting for you to allocate partners. Open the case, choose one partner for each service in Partner selection (Select partner adds a partner and its price), then press Submit to agent at the bottom of the case: the agent then sends the quotation and consent form.">
      {asks.error && <ErrorNote error={asks.error} />}
      {asks.loading ? <TableSkeleton rows={3} cols={5} /> : !rows.length ? (
        <Empty title="No case is waiting for a partner">Cases sent to you with Send to Dispatcher show here.</Empty>
      ) : (
        <div className="table-wrap"><table className="t">
          <thead><tr><th>Case</th><th>Patient</th><th>Find a partner for</th><th>Area</th><th>Waiting</th><th /></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="click" onClick={() => nav(`/cases/${r.id}`)}>
                <td className="mono small">{r.case_no}</td>
                <td className="small">{r.patient_name || '–'}</td>
                <td className="small">{(askFor[`/cases/${r.id}`] || '').replace(/^Find a partner for: /, '') || r.service_names || '–'}</td>
                <td className="small">{r.zone_name || <span className="faint">Area not set</span>}</td>
                <td className="small muted">{r.pending_since ? ago(r.pending_since) : '–'}</td>
                <td><Button size="xs" kind="primary" icon="folder" onClick={(e) => { e.stopPropagation(); nav(`/cases/${r.id}`); }}>Open case</Button></td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
    </Panel>
  );
}

function Team() {
  const nav = useNavigate();
  const { profile } = useAuth();
  // Live location: Dispatcher, supervisor, administrator (set_location_sharing). New logins: the administrator only
  // (POST /api/v1/admin/users), for the partner picked in the form.
  const canManage = ['dispatcher', 'supervisor', 'administrator', 'admin'].includes(profile.role);
  const canAddStaff = profile.role === 'administrator';
  const prov = useLoad(() => q(db.from('providers').select('id,code,name,active').order('name')), [], ['providers']);
  const provName = Object.fromEntries((prov.data || []).map((p) => [p.id, p.name]));
  const [trackerMode, setTrackerMode] = useState('split');
  const [showAddModal, setShowAddModal] = useState(false);
  const [run, busy] = useAction();
  const setSharing = (p, on) => run(async () => { await rpc('set_location_sharing', { p_staff: p.id, p_on: on }); team.reload(); },
    on ? `Live location on for ${p.full_name}` : `Live location off for ${p.full_name}`);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(t);
  }, []);

  const team = useLoad(() => q(db.from('profiles').select('id,full_name,role,email,phone,active,available,skills,location_sharing,provider_id')
    .eq('role', 'field_staff').order('full_name')), [], ['profiles']);
  const locs = useLoad(() => q(db.from('v_staff_locations').select('*')), [], ['staff_locations']);
  const board = useLoad(() => q(db.from('v_assignments').select('*').in('status', ['assigned', 'en_route', 'on_site', 'completed']).order('booked_slot')), [], ['assignments']);

  const rows = team.data || [];
  const fieldStaff = rows.filter((p) => p.role === 'field_staff');
  const locByStaff = Object.fromEntries((locs.data || []).map((l) => [l.staff_id, l]));
  const asgByStaff = {};
  for (const a of (board.data || [])) {
    if (!asgByStaff[a.staff_id] || ['en_route', 'on_site'].includes(a.status)) {
      asgByStaff[a.staff_id] = a;
    }
  }

  return (
    <div className="col gap-16">
      <Panel tight title="Live field staff tracker" sub="Live GPS breadcrumbs, actual time of arrival (ATA), and geofence verification for on-duty delivery staff."
        actions={<>
          <div className="row gap-4">
            <Button size="xs" kind={trackerMode === 'map' ? 'primary' : 'ghost'} onClick={() => setTrackerMode('map')}>Map</Button>
            <Button size="xs" kind={trackerMode === 'table' ? 'primary' : 'ghost'} onClick={() => setTrackerMode('table')}>Table</Button>
            <Button size="xs" kind={trackerMode === 'split' ? 'primary' : 'ghost'} onClick={() => setTrackerMode('split')}>Split</Button>
          </div>
          <Button size="sm" icon="refresh" onClick={() => { locs.reload(); board.reload(); team.reload(); }}>Refresh</Button>
        </>}>
        {(locs.error || board.error) && <ErrorNote error={locs.error || board.error} />}
        {team.loading || locs.loading ? <TableSkeleton rows={3} cols={6} /> : !fieldStaff.length ? (
          <Empty title="No field staff registered">No field or delivery staff logins yet.</Empty>
        ) : (
          <div className="col">
            {['map', 'split'].includes(trackerMode) && (
              <div style={{ padding: '12px 14px', borderBottom: trackerMode === 'split' ? '1px solid var(--line-2)' : 'none' }}>
                <StaffMap
                  staffLocations={locs.data || []}
                  visits={board.data || []}
                  now={now}
                  onOpenCase={(id) => nav(`/cases/${id}`)}
                  height={320}
                />
              </div>
            )}
            {['table', 'split'].includes(trackerMode) && (
              <div className="table-wrap"><table className="t">
                <thead>
                  <tr>
                    <th>Field personnel</th>
                    <th>Active case / task</th>
                    <th>Status &amp; distance</th>
                    <th>Scheduled · ETA · ATA</th>
                    <th>Geofence</th>
                    <th>Last GPS ping</th>
                  </tr>
                </thead>
                <tbody>
                  {fieldStaff.map((s) => {
                    const a = asgByStaff[s.id];
                    const loc = locByStaff[s.id];
                    const ata = a?.actual_arrival_at || a?.checkin_at;
                    const liveDist = a?.status === 'en_route' && loc?.distance_to_patient_m != null ? loc.distance_to_patient_m : null;
                    const dist = a?.checkin_distance_m;
                    return (
                      <tr key={s.id}>
                        <td>
                          <div className="small strong">{s.full_name}</div>
                          <div className="tiny muted">{s.phone || '–'}{s.skills?.length ? ` · ${(s.skills || []).map((k) => TASK_LABEL[k] || k).join(', ')}` : ''}</div>
                        </td>
                        <td>
                          {a ? (
                            <>
                              <div className="mono small">
                                <a href={`/cases/${a.case_id}`}>{a.case_no}</a>
                                {a.priority === 'urgent' && <Badge kind="danger" className="ml-4">Urgent</Badge>}
                              </div>
                              <div className="tiny muted truncate" style={{ maxWidth: 160 }}>{a.patient_name} · {TASK_LABEL[a.task] || a.task}</div>
                              {a.zone_name && <div className="tiny faint">{a.zone_name}</div>}
                            </>
                          ) : (
                            <span className="tiny faint">No active visit</span>
                          )}
                        </td>
                        <td>
                          <div className="row gap-4 wrap">
                            {a?.delay_reason ? (
                              <Badge kind="danger">Delayed</Badge>
                            ) : a?.status === 'en_route' ? (
                              <Badge kind="warn">En route</Badge>
                            ) : a?.status === 'on_site' || a?.status === 'checked_in' ? (
                              <Badge kind="ok">On site</Badge>
                            ) : a?.status === 'assigned' ? (
                              <Badge kind="info">Assigned</Badge>
                            ) : a?.status === 'completed' ? (
                              <Badge kind="ok">Completed</Badge>
                            ) : s.available ? (
                              <Badge kind="outline">Available</Badge>
                            ) : (
                              <Badge>Idle</Badge>
                            )}
                            {liveDist != null && <span className="tiny warn-text font-mono">{liveDist}m away</span>}
                          </div>
                          {a?.delay_reason && <div className="tiny danger-text mt-2">{a.delay_reason}</div>}
                        </td>
                        <td>
                          {a ? (
                            <div className="tiny col gap-2">
                              <div><span className="faint">Slot:</span> <span className="mono">{slotLabel(a.booked_slot)}</span></div>
                              <div><span className="faint">ETA:</span> <span className="mono">{time(a.eta)}</span></div>
                              <div>
                                <span className="faint">ATA:</span> <span className="mono strong">{ata ? time(ata) : '–'}</span>
                                {a.eta_vs_ata_variance_min != null && (
                                  <span className={`ml-4 mono ${Math.abs(a.eta_vs_ata_variance_min) > 15 ? 'warn-text' : 'muted'}`}>
                                    ({a.eta_vs_ata_variance_min > 0 ? `+${a.eta_vs_ata_variance_min}` : a.eta_vs_ata_variance_min}m)
                                  </span>
                                )}
                              </div>
                            </div>
                          ) : (
                            <span className="tiny faint">–</span>
                          )}
                        </td>
                        <td>
                          {dist != null ? (
                            <Badge kind={dist <= 200 ? 'ok' : 'warn'}>
                              {dist <= 200 ? `Within pin (${dist}m)` : `Off-site (${dist}m)`}
                            </Badge>
                          ) : a?.status === 'en_route' && loc?.distance_to_patient_m != null ? (
                            <span className="tiny muted">{loc.distance_to_patient_m <= 200 ? 'Inside 200m geofence' : `${loc.distance_to_patient_m}m to pin`}</span>
                          ) : (
                            <span className="tiny faint">–</span>
                          )}
                        </td>
                        <td>
                          {loc ? (
                            <div className="tiny">
                              <div className="muted">{ago(loc.recorded_at, now)}</div>
                              <div className="faint font-mono">
                                {loc.battery_pct != null && `${loc.battery_pct}% batt`}
                                {loc.accuracy != null && ` · ±${Math.round(loc.accuracy)}m`}
                                {loc.speed > 0 && ` · ${Math.round(loc.speed * 3.6)}km/h`}
                              </div>
                              {loc.lat != null && loc.lng != null && (
                                <div className="mt-4">
                                  <a
                                    href={`https://www.google.com/maps?q=${loc.lat},${loc.lng}`}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="btn xs ghost"
                                    style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}
                                    title="Open exact live GPS location in Google Maps"
                                  >
                                    <Icon name="pin" /> View on map
                                  </a>
                                </div>
                              )}
                            </div>
                          ) : (
                            <span className="tiny faint">No telemetry</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table></div>
            )}
          </div>
        )}
      </Panel>

      <Panel
        tight
        title="Field team"
        sub="Field and delivery staff logins, with the partner each one works for. The administrator adds logins; the Dispatcher, supervisors and the administrator switch live location. When on, that login shares GPS once a minute while one of its jobs is under way."
        actions={
          canAddStaff ? (
            <Button size="sm" kind="primary" icon="plus" onClick={() => setShowAddModal(true)}>
              Add field staff
            </Button>
          ) : null
        }
      >
        <ErrorNote error={team.error} />
        {team.loading ? <TableSkeleton rows={4} cols={4} /> : !rows.length ? <Empty title="No field staff yet">The administrator adds field and delivery staff logins here or in Settings &gt; Users.</Empty> : (
          <div className="table-wrap"><table className="t">
            <thead><tr><th>Name</th><th>Partner</th><th>Contact</th><th>Status</th><th>Live location</th></tr></thead>
            <tbody>{rows.map((p) => (
              <tr key={p.id}>
                <td className="small strong">{p.full_name}</td>
                <td className="small">{provName[p.provider_id] || 'SecondMedic (own staff)'}</td>
                <td className="small">{p.email || <span className="faint">–</span>}{p.phone && <div className="tiny muted">{p.phone}</div>}</td>
                <td>{p.active ? <Badge kind="ok">Active</Badge> : <Badge>Disabled</Badge>}{p.active && p.role === 'field_staff' && p.available && <div className="tiny muted">available</div>}</td>
                <td>{p.role !== 'field_staff' ? <span className="tiny faint">–</span> : (
                  <div className="row gap-8">
                    {p.location_sharing ? <Badge kind="ok">On</Badge> : <Badge>Off</Badge>}
                    {canManage && <Button size="sm" kind="ghost" disabled={busy} onClick={() => setSharing(p, !p.location_sharing)}>{p.location_sharing ? 'Turn off' : 'Turn on'}</Button>}
                  </div>
                )}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Panel>

      {showAddModal && (
        <AddFieldStaffModal
          providers={(prov.data || []).filter((p) => p.active)}
          onClose={() => setShowAddModal(false)}
          onCreated={() => {
            setShowAddModal(false);
            team.reload();
          }}
        />
      )}
    </div>
  );
}

// First password for a new partner login: 16 random characters (about 90 bits) from the browser's secure random source,
// with upper case, lower case and a digit. It used to be "BmmStaff@" + 4 digits: 9,000 guesses, pattern visible to all.
function newStaffPassword() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  for (;;) {
    const s = Array.from(crypto.getRandomValues(new Uint32Array(16)), (x) => abc[x % abc.length]).join('');
    if (/[A-Z]/.test(s) && /[a-z]/.test(s) && /\d/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}-${s.slice(12)}`;
  }
}

function AddFieldStaffModal({ providers, onClose, onCreated }) {
  const [f, setF] = useState({
    provider_id: '',
    full_name: '',
    phone: '',
    email: '',
    password: newStaffPassword(),
    skills: ['delivery'],
  });
  const [run, busy, err] = useAction();

  const toggleSkill = (s) => {
    setF((prev) => ({
      ...prev,
      skills: prev.skills.includes(s)
        ? prev.skills.filter((x) => x !== s)
        : [...prev.skills, s],
    }));
  };

  const submit = () => run(async () => {
    if (!f.provider_id) throw new Error('Choose the partner this person works for');
    if (!f.full_name.trim()) throw new Error('Full name is required');
    if (!f.phone.trim()) throw new Error('Mobile number is required');
    if (!f.email.trim()) throw new Error('Email address is required');
    if (!f.password || f.password.length < 10) throw new Error('Password must be at least 10 characters');

    await api.createUser({
      full_name: f.full_name.trim(),
      phone: f.phone.trim(),
      email: f.email.trim(),
      password: f.password,
      role: 'field_staff',
      provider_id: f.provider_id,
      skills: f.skills,
    });
    onCreated();
  }, 'Field staff login created successfully');

  const SKILL_OPTIONS = [
    ['delivery', 'Equipment delivery'],
    ['nursing', 'Nursing care'],
    ['physio', 'Physiotherapy'],
    ['icu', 'ICU setup'],
    ['eldercare', 'Elder care'],
    ['pickup', 'Equipment return/pickup'],
  ];

  return (
    <Modal
      title="Add field staff"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={busy || !f.provider_id || !f.full_name.trim() || !f.email.trim() || !f.phone.trim()} onClick={submit}>
            {busy ? 'Creating...' : 'Create field staff'}
          </Button>
        </>
      }
    >
      <ErrorNote error={err} />
      <div className="form-grid">
        <F label="Partner" className="span2" hint="the login only sees this partner's jobs">
          <Select value={f.provider_id} onChange={(e) => setF({ ...f, provider_id: e.target.value })} placeholder="Choose partner"
            options={providers.map((p) => [p.id, p.name])} />
        </F>
        <F label="Full name" className="span2" hint="as shown on ID">
          <Input value={f.full_name} onChange={(e) => setF({ ...f, full_name: e.target.value })} placeholder="e.g. Ramesh Patil" />
        </F>
        <F label="Mobile number" hint="10-digit Indian mobile">
          <PhoneInput type="tel" className="mono" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} placeholder="98XXXXXXXX" />
        </F>
        <F label="Email address" hint="for system sign-in">
          <Input type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} placeholder="field.staff@domain.com" />
        </F>
        <F label="Temporary password" className="span2" hint="10+ characters, share securely with staff member">
          <Input className="mono" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
        </F>
        <F label="Skills &amp; capabilities" className="span2" hint="Types of tasks this field technician can perform">
          <div className="row wrap gap-8 mt-4">
            {SKILL_OPTIONS.map(([val, lbl]) => (
              <label key={val} className="row gap-4 pointer small">
                <input
                  type="checkbox"
                  checked={f.skills.includes(val)}
                  onChange={() => toggleSkill(val)}
                />
                <span>{lbl}</span>
              </label>
            ))}
          </div>
        </F>
      </div>
      <div className="tiny faint mt-12">
        The login is locked to the chosen partner. Delivery staff use this login to sign in to the mobile field app (/visits) to accept jobs, stream GPS breadcrumbs, and check in.
      </div>
    </Modal>
  );
}
