// Settings > Side panels (admin / administrator only; 20261126160000_side_panel_access). Which left-side panels each
// login sees. The role decides what a login may open; here the admin hides some of those panels, for every login of a
// role (role preset) or for one login (its own list, else it follows the preset). Settings always stays.
import { useState } from 'react';
import { db, q, rpc } from '../lib/db.js';
import { useLoad } from '../lib/hooks.js';
import { NAV, NAV_GROUPS, NAV_LOCKED, presetHidden, roleAllows, roleNav, useAuth } from '../lib/auth.jsx';
import { ROLE_LABEL } from '../lib/fmt.js';
import { Panel, Button, Badge, Input, Select, Check, Segmented, Skeleton, Empty, ErrorNote, Switch, Field, useAction } from '../components/ui.jsx';

const ROLES = Object.keys(ROLE_LABEL).filter((r) => NAV.some((n) => roleAllows(n.roles, r)));

/** Panels grouped as in the sidebar, with a tick per visible panel. */
function PanelChecks({ items, hidden, onChange }) {
  const toggle = (to, show) => onChange(show ? hidden.filter((x) => x !== to) : [...hidden, to]);
  return (
    <div className="col gap-12">
      {NAV_GROUPS.map(([g, paths]) => {
        const list = items.filter((i) => paths.includes(i.to));
        if (!list.length) return null;
        return (
          <div key={g} className="col gap-4">
            <div className="tiny muted">{g}</div>
            {list.map((n) => NAV_LOCKED.includes(n.to)
              ? <Check key={n.to} label={<span>{n.label} <span className="tiny muted">always shown</span></span>} checked readOnly disabled />
              : <Check key={n.to} label={n.label} checked={!hidden.includes(n.to)} onChange={(e) => toggle(n.to, e.target.checked)} />)}
          </div>
        );
      })}
    </div>
  );
}

const shown = (items, hidden) => items.filter((n) => NAV_LOCKED.includes(n.to) || !hidden.includes(n.to)).length;

export default function PanelsTab() {
  const [mode, setMode] = useState('user');
  return (
    <>
      <div className="row wrap gap-12 mb-12" style={{ alignItems: 'center' }}>
        <Segmented value={mode} onChange={setMode} options={[['user', 'By user'], ['role', 'Role presets'], ['business', 'Business dashboard']]} />
        <span className="small muted">{mode === 'user'
          ? 'Pick a login and tick the panels it sees. A login with no list of its own follows its role preset.'
          : mode === 'role' ? 'The panels every login of a role sees, unless that login has its own list.'
          : 'Which seniors see the Business dashboard (cases, margin, collection, outstanding, top services).'}</span>
      </div>
      {mode === 'user' ? <ByUser /> : mode === 'role' ? <ByRole /> : <BusinessAccess />}
      {mode !== 'business' && <div className="small muted mt-8">Only panels the role may open are listed: what a role can reach is unchanged, this only trims the menu. A hidden panel leaves the menu and search, and its page sends the login home; links from other screens (a case opened from the Agent console) still open. Changes apply when the login next opens or reloads CareDesk.</div>}
    </>
  );
}

function ByUser() {
  const { workspace } = useAuth();
  const [find, setFind] = useState('');
  const [role, setRole] = useState('');
  const [pick, setPick] = useState(null);
  const u = useLoad(() => q(db.from('profiles').select('id,full_name,email,role,provider_id,active,integration_only,nav_hidden').order('full_name')), [], ['profiles']);
  const needle = find.trim().toLowerCase();
  const rows = (u.data || []).filter((x) => x.active && !x.integration_only && (!role || x.role === role)
    && (!needle || [x.full_name, x.email].some((v) => String(v || '').toLowerCase().includes(needle))));
  const sel = (u.data || []).find((x) => x.id === pick);
  return (
    <div className="dp-grid">
      <Panel tight title="Logins" actions={<span className="small muted">{rows.length}</span>}>
        <div className="panel-body col gap-8" style={{ borderBottom: '1px solid var(--line-2)' }}>
          <Input placeholder="Search name or email" value={find} onChange={(e) => setFind(e.target.value)} aria-label="Search logins" />
          <Select value={role} onChange={(e) => setRole(e.target.value)} placeholder="All roles" options={ROLES.map((r) => [r, ROLE_LABEL[r]])} aria-label="Role" />
        </div>
        <ErrorNote error={u.error} />
        {u.loading ? <div className="panel-body"><Skeleton lines={8} /></div> : rows.length ? (
          <div role="listbox" aria-label="Logins" style={{ maxHeight: 560, overflowY: 'auto' }}>
            {rows.map((x) => (
              <button key={x.id} type="button" role="option" aria-selected={x.id === pick} className={`dp-item${x.id === pick ? ' on' : ''}`} onClick={() => setPick(x.id)}>
                <span className="grow">{x.full_name}<span className="tiny muted dp-role">{ROLE_LABEL[x.role] || x.role}</span></span>
                {x.nav_hidden ? <Badge kind="info">Own list</Badge> : <span className="tiny muted">Preset</span>}
              </button>
            ))}
          </div>
        ) : <Empty title="No logins match" />}
      </Panel>
      {sel ? <UserPanels key={sel.id} u={sel} preset={presetHidden(sel.role, workspace)} onSaved={u.reload} />
        : <Panel><Empty title="Pick a login">Its side panels show here.</Empty></Panel>}
    </div>
  );
}

function UserPanels({ u, preset, onSaved }) {
  const items = roleNav(u);
  const [hidden, setHidden] = useState(u.nav_hidden ?? preset);
  const [run, busy] = useAction();
  const save = (list) => run(async () => { await q(db.from('profiles').update({ nav_hidden: list }).eq('id', u.id)); onSaved(); },
    list ? 'Side panels saved for this login' : 'Login follows the role preset again');
  const own = !!u.nav_hidden;
  const n = shown(items, hidden);
  return (
    <Panel tight title={<div><h3>{u.full_name}</h3><div className="tiny muted">{ROLE_LABEL[u.role] || u.role} · {own ? 'own list' : 'follows the role preset'} · {n} of {items.length} panels shown</div></div>}
      actions={<>
        {own && <Button size="sm" disabled={busy} onClick={() => save(null)}>Use role preset</Button>}
        <Button size="sm" kind="primary" disabled={busy || n === 0} onClick={() => save(hidden.filter((t) => items.some((i) => i.to === t)))}>Save</Button>
      </>}>
      <div className="panel-body">
        {items.length ? <PanelChecks items={items} hidden={hidden} onChange={setHidden} /> : <Empty title="This role has no side panels" />}
      </div>
    </Panel>
  );
}

function ByRole() {
  const { workspace, reload } = useAuth();
  const [role, setRole] = useState('agent');
  return (
    <div className="dp-grid">
      <Panel tight title="Roles">
        <div role="listbox" aria-label="Roles" style={{ maxHeight: 560, overflowY: 'auto' }}>
          {ROLES.map((r) => (
            <button key={r} type="button" role="option" aria-selected={r === role} className={`dp-item${r === role ? ' on' : ''}`} onClick={() => setRole(r)}>
              <span className="grow">{ROLE_LABEL[r]}</span>
              {presetHidden(r, workspace).length > 0 && <span className="tiny muted">{presetHidden(r, workspace).length} hidden</span>}
            </button>
          ))}
        </div>
      </Panel>
      <RolePanels key={role} role={role} preset={presetHidden(role, workspace)} onSaved={reload} />
    </div>
  );
}

function RolePanels({ role, preset, onSaved }) {
  // role-level list: `when` rules need a login (e.g. field staff with a partner), so every panel the role may open is listed
  const items = NAV.filter((n) => roleAllows(n.roles, role));
  const [hidden, setHidden] = useState(preset);
  const [run, busy] = useAction();
  const save = () => run(async () => { await rpc('set_nav_preset', { p_role: role, p_hidden: hidden.filter((t) => items.some((i) => i.to === t)) }); await onSaved(); },
    'Role preset saved');
  const n = shown(items, hidden);
  return (
    <Panel tight title={<div><h3>{ROLE_LABEL[role]}</h3><div className="tiny muted">{n} of {items.length} panels shown to logins that follow this preset</div></div>}
      actions={<Button size="sm" kind="primary" disabled={busy || n === 0} onClick={save}>Save preset</Button>}>
      <div className="panel-body"><PanelChecks items={items} hidden={hidden} onChange={setHidden} /></div>
    </Panel>
  );
}

// Business dashboard access (20261130170000_business_dashboard.sql): off by default for every senior login; the admin
// switches it on per login. Administrators always see it. Other roles can never open it, whatever is set here.
const DASH_ROLES = ['supervisor', 'client_manager', 'client_clinical'];

function BusinessAccess() {
  const { workspace, reload } = useAuth();
  const [find, setFind] = useState('');
  const u = useLoad(() => q(db.from('profiles').select('id,full_name,email,role,active,business_dashboard').in('role', [...DASH_ROLES, 'administrator']).order('full_name')), [], ['profiles']);
  const [run, busy] = useAction();
  const saved = workspace?.settings?.hinduja_margin_share_pct;
  const [share, setShare] = useState(saved == null ? '' : String(saved));
  const needle = find.trim().toLowerCase();
  const rows = (u.data || []).filter((x) => x.active && (!needle || [x.full_name, x.email].some((v) => String(v || '').toLowerCase().includes(needle))));
  const toggle = (x, on) => run(async () => { await q(db.from('profiles').update({ business_dashboard: on }).eq('id', x.id)); u.reload(); },
    on ? `${x.full_name} can now open the Business dashboard` : `Business dashboard hidden from ${x.full_name}`);
  const shareNum = share.trim() === '' ? null : Number(share);
  const shareBad = shareNum != null && (Number.isNaN(shareNum) || shareNum < 0 || shareNum > 100);
  const saveShare = () => run(async () => { await rpc('set_business_dashboard_share', { p_pct: shareNum }); await reload(); },
    shareNum == null ? 'Hinduja share cleared' : 'Hinduja share saved');
  const on = rows.filter((x) => x.role === 'administrator' || x.business_dashboard).length;
  return (
    <div className="dp-grid">
      <Panel tight title={<div><h3>Who sees it</h3><div className="tiny muted">{on} of {rows.length} senior logins · supervisors, Hinduja management and Hinduja clinical</div></div>}>
        <div className="panel-body" style={{ borderBottom: '1px solid var(--line-2)' }}>
          <Input placeholder="Search name or email" value={find} onChange={(e) => setFind(e.target.value)} aria-label="Search logins" />
        </div>
        <ErrorNote error={u.error} />
        {u.loading ? <div className="panel-body"><Skeleton lines={6} /></div> : rows.length ? (
          <div style={{ maxHeight: 560, overflowY: 'auto' }}>
            {rows.map((x) => (
              <div key={x.id} className="dp-item">
                <span className="grow">{x.full_name}<span className="tiny muted dp-role">{ROLE_LABEL[x.role] || x.role}</span></span>
                {x.role === 'administrator'
                  ? <span className="tiny muted">Always</span>
                  : <Switch checked={!!x.business_dashboard} disabled={busy} onChange={(v) => toggle(x, v)} label={<span className="sr-only">Business dashboard for {x.full_name}</span>} />}
              </div>
            ))}
          </div>
        ) : <Empty title="No senior logins match" />}
      </Panel>
      <Panel title="Hinduja share of margin" sub="Hinduja Hospitals' agreed share of the B2B margin. The rest is SecondMedic's, shown per partner.">
        <div className="col gap-12">
          <Field label="Share (%)" hint="Leave empty while the share is not agreed: the whole margin then shows under SecondMedic.">
            <Input type="number" min="0" max="100" step="0.01" value={share} onChange={(e) => setShare(e.target.value)} style={{ maxWidth: 140 }} />
          </Field>
          {shareBad && <div className="small" style={{ color: 'var(--danger)' }}>Enter a number from 0 to 100.</div>}
          <div><Button kind="primary" size="sm" disabled={busy || shareBad || shareNum === (saved ?? null)} onClick={saveShare}>Save share</Button></div>
          <div className="tiny muted">Changes show on the dashboard straight away. A login switched on here sees the menu entry after it reloads CareDesk.</div>
        </div>
      </Panel>
    </div>
  );
}
