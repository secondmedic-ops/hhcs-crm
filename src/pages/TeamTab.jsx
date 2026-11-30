// Settings > Team: one tree of every reporting line, whatever the roles, and the unassigned pool.
// Admins set any role under any role; supervisors keep the role rules; investigators see their own team.
import { useState } from 'react';
import { db, q, rpc } from '../lib/db.js';
import { useLoad } from '../lib/hooks.js';
import { useAuth } from '../lib/auth.jsx';
import { ROLE_LABEL } from '../lib/fmt.js';
import {
  Panel, Badge, Button, Modal, Field, Input, Select, TableSkeleton, Skeleton, Empty, ErrorNote, useAction,
} from '../components/ui.jsx';

// Roles that report to a investigator. A hospital doctor's investigator receives that doctor's ward requests.
const FIELD_ROLES = [
  'field_staff', 'nurse', 'phlebotomist', 'physiotherapist',
  'icu_nurse', 'eldercare_attendant', 'delivery_executive', 'doctor', 'ward_doctor',
];

// Partner (provider) logins and system integration accounts are not staff.
const inHierarchy = (p) => p.role !== 'provider' && !p.integration_only;
// Tree order: senior roles first
const RANK = { admin: 0, administrator: 0, supervisor: 1, investigator: 2 };
const rank = (role) => RANK[role] ?? 3;

export default function TeamTab() {
  const { profile, can } = useAuth();
  const isSuperOrAdmin = can('admin') || profile.role === 'supervisor' || profile.role === 'administrator';
  const isCoord = profile.role === 'investigator';

  // Modal states
  const [assignModal, setAssignModal] = useState(null); // { staff, defaultManager }
  const [unassignModal, setUnassignModal] = useState(null); // { staffId, staffName, managerName }

  // Search filter
  const [search, setSearch] = useState('');

  // Live queries: reloads on staff_reporting and profiles changes
  const hier = useLoad(
    () => q(db.from('v_staff_hierarchy').select('*').is('effective_to', null)),
    [],
    ['staff_reporting', 'profiles']
  );

  const profs = useLoad(
    () => q(db.from('profiles').select('id,full_name,role,email,phone,skills,on_duty,active,agent_code,integration_only').eq('active', true).order('full_name')),
    [],
    ['profiles']
  );

  const loading = hier.loading || profs.loading;
  const error = hier.error || profs.error;

  if (loading) {
    return (
      <div className="col gap-16">
        <Panel title="Team hierarchy">
          <TableSkeleton rows={8} cols={4} />
        </Panel>
      </div>
    );
  }

  if (error) {
    return <ErrorNote error={error} />;
  }

  const allProfiles = profs.data || [];
  const hierarchyRows = hier.data || [];

  // Mappings
  const profileById = new Map(allProfiles.map((p) => [p.id, p]));
  const activeReportingByStaffId = new Map(hierarchyRows.map((r) => [r.staff_id, r]));

  // Direct reports per manager
  const reportsByManagerId = new Map();
  for (const r of hierarchyRows) {
    if (!reportsByManagerId.has(r.manager_id)) {
      reportsByManagerId.set(r.manager_id, []);
    }
    reportsByManagerId.get(r.manager_id).push(r);
  }

  // --- investigator VIEW ---
  if (isCoord) {
    const myReporting = activeReportingByStaffId.get(profile.id);
    const myReports = reportsByManagerId.get(profile.id) || [];
    const reportProfiles = myReports
      .map((r) => profileById.get(r.staff_id) || {
        id: r.staff_id,
        full_name: r.staff_name,
        role: r.staff_role,
        phone: r.staff_phone,
        active: r.staff_active,
      })
      .filter((p) => !search || p.full_name?.toLowerCase().includes(search.toLowerCase()) || p.role?.includes(search.toLowerCase()));

    return (
      <div className="col gap-16">
        <Panel
          title="My team"
          sub={
            myReporting
              ? `Reporting to: ${myReporting.manager_name} (${ROLE_LABEL[myReporting.manager_role] || myReporting.manager_role})`
              : 'Direct team reporting'
          }
          actions={
            <div className="row gap-8 align-center">
              <span className="small muted">{reportProfiles.length} field staff</span>
              <Input
                className="sm"
                placeholder="Filter team..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                style={{ width: 160 }}
              />
            </div>
          }
        >
          {reportProfiles.length ? (
            <div className="table-wrap">
              <table className="t">
                <thead>
                  <tr>
                    <th>Staff member</th>
                    <th>Role</th>
                    <th>Contact</th>
                    <th>Skills</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {reportProfiles.map((member) => (
                    <tr key={member.id}>
                      <td className="strong">
                        <div>{member.full_name}</div>
                        {member.agent_code && <span className="mono tiny muted">Code: {member.agent_code}</span>}
                      </td>
                      <td>
                        <Badge>{ROLE_LABEL[member.role] || member.role}</Badge>
                      </td>
                      <td className="mono small">
                        <div>{member.phone || '–'}</div>
                        {member.email && <div className="tiny muted">{member.email}</div>}
                      </td>
                      <td className="small">
                        {member.skills?.length ? member.skills.join(', ') : '–'}
                      </td>
                      <td>
                        {member.on_duty ? (
                          <Badge kind="ok" dot>On duty</Badge>
                        ) : (
                          <span className="small muted">Off duty</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty title="No team members assigned yet">
              Your supervisor assigns investigators and field staff. Service-end reminders, renewal callbacks, and field delay escalations for your team are routed to you.
            </Empty>
          )}
        </Panel>
      </div>
    );
  }

  // --- SUPERVISOR & ADMIN VIEW ---
  // Every reporting line, whatever the roles: the tree starts at people with reports and no manager.
  const staff = allProfiles.filter(inHierarchy);
  const roots = staff
    .filter((p) => !activeReportingByStaffId.has(p.id) && reportsByManagerId.has(p.id))
    .sort((a, b) => rank(a.role) - rank(b.role) || a.full_name.localeCompare(b.full_name));
  // Unassigned: nobody above and nobody below
  const unassigned = staff.filter((p) => !activeReportingByStaffId.has(p.id) && !reportsByManagerId.has(p.id));
  const totalUnassigned = unassigned.length;

  const matchesSearch = (text) => !search || text?.toLowerCase().includes(search.toLowerCase());
  const profileOf = (r) => profileById.get(r.staff_id) || { id: r.staff_id, full_name: r.staff_name, role: r.staff_role, phone: r.staff_phone };
  // Shown when the person, or anyone under them, matches the filter
  const visible = (p, seen = new Set()) => {
    if (seen.has(p.id)) return false;
    seen.add(p.id);
    if (matchesSearch(p.full_name) || matchesSearch(ROLE_LABEL[p.role] || p.role)) return true;
    return (reportsByManagerId.get(p.id) || []).some((r) => visible(profileOf(r), seen));
  };

  const actions = (p, managerName) =>
    isSuperOrAdmin && (
      <div className="row gap-4">
        <Button size="xs" icon="plus" onClick={() => setAssignModal({ staff: null, defaultManager: p.id })}>
          Add junior
        </Button>
        {managerName && (
          <>
            <Button size="xs" onClick={() => setAssignModal({ staff: p, defaultManager: null })}>
              Move
            </Button>
            <Button size="xs" onClick={() => setUnassignModal({ staffId: p.id, staffName: p.full_name, managerName })}>
              Unassign
            </Button>
          </>
        )}
      </div>
    );

  const label = (p, count) => (
    <div className="row gap-8 align-center">
      <span className="strong">{p.full_name}</span>
      <Badge kind={rank(p.role) < 2 ? 'ok' : undefined}>{ROLE_LABEL[p.role] || p.role}</Badge>
      {p.phone && <span className="mono tiny muted">{p.phone}</span>}
      {count > 0 && <span className="tiny muted">({count} reporting)</span>}
      {p.on_duty ? <Badge kind="ok" dot>On duty</Badge> : null}
    </div>
  );

  // One person and everyone under them; `path` guards against a loop in bad data
  const renderNode = (p, managerName, depth, path) => {
    const reports = (reportsByManagerId.get(p.id) || [])
      .map(profileOf)
      .filter((r) => !path.has(r.id) && visible(r))
      .sort((a, b) => rank(a.role) - rank(b.role) || a.full_name.localeCompare(b.full_name));
    const next = new Set(path).add(p.id);
    if (depth > 0 && !reports.length) {
      return (
        <div key={p.id} className="team-member-row">
          {label(p, 0)}
          {actions(p, managerName)}
        </div>
      );
    }
    return (
      <div key={p.id} className={depth === 0 ? 'team-tree-node' : 'team-coord-node'}>
        <div className={depth === 0 ? 'team-node-header' : 'team-coord-header'}>
          {label(p, reports.length)}
          {actions(p, managerName)}
        </div>
        <div className={depth === 0 ? 'team-children' : 'team-field-list'}>
          {reports.length
            ? reports.map((r) => renderNode(r, p.full_name, depth + 1, next))
            : <div className="tiny faint py-4">Nobody reports to {p.full_name} yet</div>}
        </div>
      </div>
    );
  };

  return (
    <div className="col gap-16">
      <Panel
        title="Staff hierarchy & reporting"
        sub="Who reports to whom, for every role. Hierarchy governs assignment priority, renewal routing, ward request routing and escalations."
        actions={
          <div className="row gap-8 align-center">
            <Input
              className="sm"
              placeholder="Filter by name or role..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              style={{ width: 180 }}
            />
            {isSuperOrAdmin && (
              <Button
                size="sm"
                kind="primary"
                icon="plus"
                onClick={() => setAssignModal({ staff: null, defaultManager: null })}
              >
                Assign staff
              </Button>
            )}
          </div>
        }
      >
        <div className="tiny faint mb-12">
          Effective reporting is versioned in SQL with cycle prevention. Changes take effect immediately and are recorded in the audit trail.
        </div>

        {roots.length ? (
          <div className="col gap-12">
            {roots.filter((p) => visible(p)).map((p) => renderNode(p, null, 0, new Set()))}
          </div>
        ) : (
          <Empty title="No reporting lines yet">Use Assign staff to set who reports to whom.</Empty>
        )}
      </Panel>

      {/* UNASSIGNED STAFF POOL */}
      {isSuperOrAdmin && (
        <Panel
          title="Unassigned staff"
          sub="Staff members who do not have an active manager assigned"
          actions={<span className="small muted">{totalUnassigned} unassigned</span>}
        >
          {totalUnassigned > 0 ? (
            <div className="table-wrap">
              <table className="t">
                <thead>
                  <tr>
                    <th>Staff member</th>
                    <th>Role</th>
                    <th>Phone / Email</th>
                    <th>Skills / Area</th>
                    <th className="right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {unassigned
                    .filter((u) => matchesSearch(u.full_name) || matchesSearch(u.role))
                    .map((u) => (
                      <tr key={u.id}>
                        <td className="strong">
                          <div>{u.full_name}</div>
                          {u.agent_code && <span className="mono tiny muted">Code: {u.agent_code}</span>}
                        </td>
                        <td>
                          <Badge>{ROLE_LABEL[u.role] || u.role}</Badge>
                        </td>
                        <td className="mono small">
                          <div>{u.phone || '–'}</div>
                          {u.email && <div className="tiny muted">{u.email}</div>}
                        </td>
                        <td className="small">
                          {u.skills?.length ? u.skills.join(', ') : '–'}
                        </td>
                        <td className="right">
                          <Button
                            size="xs"
                            kind="primary"
                            onClick={() => setAssignModal({ staff: u, defaultManager: null })}
                          >
                            Assign manager
                          </Button>
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty title="Everyone has a reporting line" />
          )}
        </Panel>
      )}

      {/* MODALS */}
      {assignModal && (
        <AssignModal
          initialStaff={assignModal.staff}
          initialManagerId={assignModal.defaultManager}
          allProfiles={allProfiles}
          anyRole={profile.role === 'admin' || profile.role === 'administrator'}
          onClose={() => setAssignModal(null)}
          onSaved={() => {
            setAssignModal(null);
            hier.reload();
          }}
        />
      )}

      {unassignModal && (
        <UnassignModal
          data={unassignModal}
          onClose={() => setUnassignModal(null)}
          onSaved={() => {
            setUnassignModal(null);
            hier.reload();
          }}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ ASSIGN MODAL
function AssignModal({ initialStaff, initialManagerId, allProfiles, anyRole, onClose, onSaved }) {
  const [selectedStaffId, setSelectedStaffId] = useState(initialStaff?.id || '');
  const [selectedManagerId, setSelectedManagerId] = useState(initialManagerId || '');
  const [reason, setReason] = useState('');
  const [run, busy] = useAction();

  const selectedStaff = initialStaff || allProfiles.find((p) => p.id === selectedStaffId);

  // Admins: anyone can report to anyone (the database still refuses loops).
  // Supervisors: investigators report to a supervisor or administrator, field staff to a investigator (or above).
  const isSelectedCoord = selectedStaff?.role === 'investigator';
  const eligibleManagers = allProfiles.filter((p) => {
    if (selectedStaff && p.id === selectedStaff.id) return false;
    if (!inHierarchy(p)) return false;
    if (anyRole) return true;
    if (isSelectedCoord) {
      return p.role === 'supervisor' || p.role === 'administrator';
    }
    // Field staff can report to investigator, supervisor, or administrator
    return p.role === 'investigator' || p.role === 'supervisor' || p.role === 'administrator';
  });

  // Assignable staff list (if staff was not pre-selected)
  const assignableStaff = allProfiles.filter(
    (p) => inHierarchy(p) && (anyRole || p.role === 'investigator' || FIELD_ROLES.includes(p.role))
  );

  const save = () =>
    run(async () => {
      if (!selectedStaffId) throw new Error('Please select a staff member');
      if (!selectedManagerId) throw new Error('Please select a manager');
      await rpc('assign_reporting', {
        p_staff: selectedStaffId,
        p_manager: selectedManagerId,
        p_reason: reason.trim() || null,
      });
      onSaved();
    }, 'Reporting assigned');

  return (
    <Modal
      title={initialStaff ? `Assign manager · ${initialStaff.full_name}` : 'Assign staff reporting'}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="primary"
            onClick={save}
            disabled={busy || !selectedStaffId || !selectedManagerId}
          >
            Save assignment
          </Button>
        </>
      }
    >
      <div className="col gap-12">
        {initialStaff ? (
          <div>
            <span className="small muted">Staff member: </span>
            <strong>{initialStaff.full_name}</strong>{' '}
            <Badge>{ROLE_LABEL[initialStaff.role] || initialStaff.role}</Badge>
          </div>
        ) : (
          <Field label="Staff member">
            <Select
              value={selectedStaffId}
              onChange={(e) => {
                setSelectedStaffId(e.target.value);
                setSelectedManagerId('');
              }}
              options={[
                ['', 'Select staff member...'],
                ...assignableStaff.map((s) => [s.id, `${s.full_name} (${ROLE_LABEL[s.role] || s.role})`]),
              ]}
            />
          </Field>
        )}

        <Field label="Reports to (Manager)">
          <Select
            value={selectedManagerId}
            onChange={(e) => setSelectedManagerId(e.target.value)}
            options={[
              ['', 'Select manager...'],
              ...eligibleManagers.map((m) => [m.id, `${m.full_name} (${ROLE_LABEL[m.role] || m.role})`]),
            ]}
          />
        </Field>

        <Field label="Reason (optional)">
          <Input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="e.g. Territory reorganization, onboarding, team adjustment"
          />
        </Field>

        <div className="tiny faint">
          A staff member can have only one active manager at a time. Reassigning automatically archives the previous relationship.
        </div>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------ UNASSIGN MODAL
function UnassignModal({ data, onClose, onSaved }) {
  const [reason, setReason] = useState('');
  const [run, busy] = useAction();

  const confirm = () =>
    run(async () => {
      await rpc('unassign_reporting', {
        p_staff: data.staffId,
        p_reason: reason.trim() || null,
      });
      onSaved();
    }, 'Reporting relationship ended');

  return (
    <Modal
      title={`End reporting · ${data.staffName}`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="danger" onClick={confirm} disabled={busy}>
            Unassign staff
          </Button>
        </>
      }
    >
      <div className="col gap-12">
        <p className="small">
          End reporting for <strong>{data.staffName}</strong> under{' '}
          <strong>{data.managerName}</strong>?
        </p>
        <p className="tiny muted">
          The staff member will be moved to the unassigned pool until a new manager is assigned.
        </p>

        <Field label="Reason">
          <Input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="e.g. Transfer, role change, departure"
          />
        </Field>
      </div>
    </Modal>
  );
}
