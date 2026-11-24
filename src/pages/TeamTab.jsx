// Settings > Team: staff hierarchy tree (Supervisor -> Coordinators -> Field staff)
// and unassigned pool. Supervisors and admins manage assignments; coordinators see their own team.
import { useState } from 'react';
import { db, q, rpc } from '../lib/db.js';
import { useLoad } from '../lib/hooks.js';
import { useAuth } from '../lib/auth.jsx';
import { ROLE_LABEL } from '../lib/fmt.js';
import {
  Panel, Badge, Button, Modal, Field, Input, Select, TableSkeleton, Skeleton, Empty, ErrorNote, useAction, useToast,
} from '../components/ui.jsx';
import Icon from '../components/icons.jsx';

// Roles that report to a coordinator. A hospital doctor's coordinator receives that doctor's ward requests.
const FIELD_ROLES = [
  'field_staff', 'nurse', 'phlebotomist', 'physiotherapist',
  'icu_nurse', 'eldercare_attendant', 'delivery_executive', 'doctor', 'ward_doctor',
];

export default function TeamTab() {
  const { profile, can } = useAuth();
  const toast = useToast();
  const isSuperOrAdmin = can('admin') || profile.role === 'supervisor' || profile.role === 'administrator';
  const isCoord = profile.role === 'coordinator';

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
    () => q(db.from('profiles').select('id,full_name,role,email,phone,skills,on_duty,active,agent_code').eq('active', true).order('full_name')),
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

  // --- COORDINATOR VIEW ---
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
              Your supervisor assigns coordinators and field staff. Service-end reminders, renewal callbacks, and field delay escalations for your team are routed to you.
            </Empty>
          )}
        </Panel>
      </div>
    );
  }

  // --- SUPERVISOR & ADMIN VIEW ---
  const supervisors = allProfiles.filter(
    (p) => p.role === 'supervisor' || p.role === 'administrator'
  );
  const coordinators = allProfiles.filter((p) => p.role === 'coordinator');
  const fieldStaff = allProfiles.filter((p) => FIELD_ROLES.includes(p.role));

  // Unassigned pool
  const unassignedCoordinators = coordinators.filter((c) => !activeReportingByStaffId.has(c.id));
  const unassignedFieldStaff = fieldStaff.filter((f) => !activeReportingByStaffId.has(f.id));
  const totalUnassigned = unassignedCoordinators.length + unassignedFieldStaff.length;

  const matchesSearch = (text) => !search || text?.toLowerCase().includes(search.toLowerCase());

  return (
    <div className="col gap-16">
      <Panel
        title="Staff hierarchy & reporting"
        sub="Supervisors -> Coordinators -> Field staff. Hierarchy governs assignment priority, renewal routing, and operational escalations."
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

        {supervisors.length ? (
          <div className="col gap-12">
            {supervisors.map((sup) => {
              const directReports = reportsByManagerId.get(sup.id) || [];
              const coordReports = directReports.filter((r) => r.staff_role === 'coordinator');
              const directFieldReports = directReports.filter((r) => FIELD_ROLES.includes(r.staff_role));

              return (
                <div key={sup.id} className="team-tree-node">
                  {/* Supervisor Header */}
                  <div className="team-node-header">
                    <div className="row gap-8 align-center">
                      <Icon name="shield" size={15} className="muted" />
                      <span className="strong">{sup.full_name}</span>
                      <Badge kind="ok">{ROLE_LABEL[sup.role] || sup.role}</Badge>
                      {sup.phone && <span className="mono small muted">{sup.phone}</span>}
                    </div>
                    {isSuperOrAdmin && (
                      <div className="row gap-6">
                        <Button
                          size="xs"
                          icon="plus"
                          onClick={() => setAssignModal({ staff: null, defaultManager: sup.id })}
                        >
                          Add junior
                        </Button>
                      </div>
                    )}
                  </div>

                  {/* Coordinators under this supervisor */}
                  <div className="team-children">
                    {coordReports.length ? (
                      <div className="col gap-8">
                        {coordReports.map((cRep) => {
                          const coordProfile = profileById.get(cRep.staff_id) || {
                            id: cRep.staff_id,
                            full_name: cRep.staff_name,
                            role: cRep.staff_role,
                            phone: cRep.staff_phone,
                          };
                          const juniors = reportsByManagerId.get(cRep.staff_id) || [];

                          if (search && !matchesSearch(coordProfile.full_name) && !juniors.some((j) => matchesSearch(j.staff_name))) {
                            return null;
                          }

                          return (
                            <div key={cRep.staff_id} className="team-coord-node">
                              <div className="team-coord-header">
                                <div className="row gap-8 align-center">
                                  <Icon name="person" size={14} className="muted" />
                                  <span className="strong">{coordProfile.full_name}</span>
                                  <Badge>{ROLE_LABEL[coordProfile.role] || coordProfile.role}</Badge>
                                  {coordProfile.phone && (
                                    <span className="mono tiny muted">{coordProfile.phone}</span>
                                  )}
                                  <span className="tiny muted">({juniors.length} field staff)</span>
                                </div>
                                {isSuperOrAdmin && (
                                  <div className="row gap-4">
                                    <Button
                                      size="xs"
                                      icon="plus"
                                      onClick={() =>
                                        setAssignModal({ staff: null, defaultManager: cRep.staff_id })
                                      }
                                    >
                                      Add staff
                                    </Button>
                                    <Button
                                      size="xs"
                                      onClick={() =>
                                        setAssignModal({
                                          staff: coordProfile,
                                          defaultManager: sup.id,
                                        })
                                      }
                                    >
                                      Move
                                    </Button>
                                    <Button
                                      size="xs"
                                      onClick={() =>
                                        setUnassignModal({
                                          staffId: cRep.staff_id,
                                          staffName: coordProfile.full_name,
                                          managerName: sup.full_name,
                                        })
                                      }
                                    >
                                      Unassign
                                    </Button>
                                  </div>
                                )}
                              </div>

                              {/* Field staff under this coordinator */}
                              <div className="team-field-list">
                                {juniors.length ? (
                                  juniors
                                    .filter((j) => matchesSearch(j.staff_name) || matchesSearch(coordProfile.full_name))
                                    .map((j) => {
                                      const jProf = profileById.get(j.staff_id) || {
                                        id: j.staff_id,
                                        full_name: j.staff_name,
                                        role: j.staff_role,
                                        phone: j.staff_phone,
                                      };
                                      return (
                                        <div key={j.staff_id} className="team-member-row">
                                          <div className="row gap-8 align-center">
                                            <span>{jProf.full_name}</span>
                                            <Badge>{ROLE_LABEL[jProf.role] || jProf.role}</Badge>
                                            {jProf.phone && (
                                              <span className="mono tiny muted">{jProf.phone}</span>
                                            )}
                                            {jProf.skills?.length ? (
                                              <span className="tiny muted">{jProf.skills.join(', ')}</span>
                                            ) : null}
                                            {jProf.on_duty ? (
                                              <Badge kind="ok" dot>On duty</Badge>
                                            ) : null}
                                          </div>
                                          {isSuperOrAdmin && (
                                            <div className="row gap-4">
                                              <Button
                                                size="xs"
                                                onClick={() =>
                                                  setAssignModal({
                                                    staff: jProf,
                                                    defaultManager: cRep.staff_id,
                                                  })
                                                }
                                              >
                                                Move
                                              </Button>
                                              <Button
                                                size="xs"
                                                onClick={() =>
                                                  setUnassignModal({
                                                    staffId: j.staff_id,
                                                    staffName: jProf.full_name,
                                                    managerName: coordProfile.full_name,
                                                  })
                                                }
                                              >
                                                Unassign
                                              </Button>
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })
                                ) : (
                                  <div className="tiny faint py-4">No field staff reporting to this coordinator</div>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="small faint py-4">No coordinators reporting to this supervisor</div>
                    )}

                    {/* Direct field reports under supervisor */}
                    {directFieldReports.length > 0 && (
                      <div className="mt-8">
                        <div className="tiny muted mb-4">Direct field reports:</div>
                        {directFieldReports.map((d) => (
                          <div key={d.staff_id} className="team-member-row">
                            <div className="row gap-8 align-center">
                              <span>{d.staff_name}</span>
                              <Badge>{ROLE_LABEL[d.staff_role] || d.staff_role}</Badge>
                              {d.staff_phone && <span className="mono tiny muted">{d.staff_phone}</span>}
                              <Badge kind="warn">Direct</Badge>
                            </div>
                            {isSuperOrAdmin && (
                              <div className="row gap-4">
                                <Button
                                  size="xs"
                                  onClick={() =>
                                    setAssignModal({
                                      staff: profileById.get(d.staff_id) || { id: d.staff_id, full_name: d.staff_name, role: d.staff_role },
                                      defaultManager: sup.id,
                                    })
                                  }
                                >
                                  Move
                                </Button>
                                <Button
                                  size="xs"
                                  onClick={() =>
                                    setUnassignModal({
                                      staffId: d.staff_id,
                                      staffName: d.staff_name,
                                      managerName: sup.full_name,
                                    })
                                  }
                                >
                                  Unassign
                                </Button>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <Empty title="No active supervisors found in this workspace" />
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
                  {[...unassignedCoordinators, ...unassignedFieldStaff]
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
            <Empty title="All active coordinators and field staff are assigned" />
          )}
        </Panel>
      )}

      {/* MODALS */}
      {assignModal && (
        <AssignModal
          initialStaff={assignModal.staff}
          initialManagerId={assignModal.defaultManager}
          allProfiles={allProfiles}
          onClose={() => setAssignModal(null)}
          onSaved={() => {
            setAssignModal(null);
            hier.reload();
            toast.show('Reporting relationship saved');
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
            toast.show('Staff reporting ended');
          }}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ ASSIGN MODAL
function AssignModal({ initialStaff, initialManagerId, allProfiles, onClose, onSaved }) {
  const [selectedStaffId, setSelectedStaffId] = useState(initialStaff?.id || '');
  const [selectedManagerId, setSelectedManagerId] = useState(initialManagerId || '');
  const [reason, setReason] = useState('');
  const [run, busy] = useAction();

  const selectedStaff = initialStaff || allProfiles.find((p) => p.id === selectedStaffId);

  // Eligible managers depending on selected staff role
  // Coordinators report to supervisor or administrator
  // Field staff report to coordinator (or supervisor/administrator)
  const isSelectedCoord = selectedStaff?.role === 'coordinator';
  const eligibleManagers = allProfiles.filter((p) => {
    if (selectedStaff && p.id === selectedStaff.id) return false;
    if (isSelectedCoord) {
      return p.role === 'supervisor' || p.role === 'administrator';
    }
    // Field staff can report to coordinator, supervisor, or administrator
    return p.role === 'coordinator' || p.role === 'supervisor' || p.role === 'administrator';
  });

  // Assignable staff list (if staff was not pre-selected)
  const assignableStaff = allProfiles.filter(
    (p) => p.role === 'coordinator' || FIELD_ROLES.includes(p.role)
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
