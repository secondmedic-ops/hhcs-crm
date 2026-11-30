# Staff Hierarchy & Reporting Lines

## 1. Structure
CareDesk CRM enforces a clear workspace staff hierarchy:
- **Supervisor** (or Administrator) oversees investigators.
- **investigator** manages Field Staff (including Nurses, Phlebotomists, Physiotherapists, ICU Nurses, Eldercare Attendants, Delivery Executives, and Doctors).
- **Field Staff** deliver services and report to their investigator.

## 2. Data Model: `staff_reporting`
Relationships are effective-dated:
- `staff_id`: The reporting staff member (junior).
- `manager_id`: The direct manager (senior).
- `effective_from`: Start timestamp of the reporting line.
- `effective_to`: End timestamp (null for current active manager).
- Partial unique index on `(staff_id) WHERE effective_to IS NULL` guarantees at most one active manager per staff member.
- History of previous reporting lines is retained with `ended_reason` and `ended_by`.

## 3. Rules & Invariants Enforced in SQL
0. **Admins set any line** (`20261124190000_admin_free_reporting_lines`): Admin and Administrator logins can make any role report to any role (agents to a supervisor, medical desk to a supervisor, a hospital doctor to a investigator, supervisors to an administrator, and so on). The role constraints below apply to supervisors only. For everyone, rules 2-4 still apply and partner (provider) logins are never part of the hierarchy. Settings > Team draws every line as one tree, whatever the roles; the Unassigned list holds everyone with no manager and no reports.
1. **Role Constraints** (supervisors):
   - investigators report to Supervisors or Administrators.
   - Field roles report to investigators (or Supervisors/Administrators).
   - Field staff cannot manage other staff.
   - investigators cannot manage other investigators.
2. **Cycle Prevention**:
   - The validation trigger traverses upward from `manager_id` to prevent cyclic hierarchies ($A \rightarrow B \rightarrow A$).
   - A staff member cannot report to themselves (`staff_id <> manager_id`).
3. **Workspace Boundary**:
   - Staff member, manager, and reporting row must belong to the same `workspace_id`.
4. **Active Profiles**:
   - Both staff member and manager must have active profiles (`active = true`).

## 4. Helper Function: `my_team(p_user)`
- Returns the complete transitive closure of direct and indirect reports for `p_user` (defaults to `app_uid()`).
- Columns returned: `staff_id`, `role`, `full_name`, `level`.
- `my_team_ids(p_user)` returns `SETOF uuid` for fast SQL filtering (`WHERE staff_id IN (SELECT my_team_ids())`).

## 5. Management RPCs
- `assign_reporting(p_staff, p_manager, p_reason)`:
  - Restricted to `supervisor` and `administrator`.
  - Ends any existing active manager row and creates a new active reporting line.
  - Audited to `audit_log`.
- `unassign_reporting(p_staff, p_reason)`:
  - Restricted to `supervisor` and `administrator`.
  - Ends the current active reporting line (`effective_to = now()`).
  - Audited to `audit_log`.

## 5a. Reports to, on the login form
- Settings > Users > Add staff (admin) has a **Reports to** field: the new login and its reporting line are saved in one transaction (`POST /api/v1/admin/users` with `manager_id`, which calls `assign_reporting` as the signed-in admin, so the line is audited and the admin rules above apply). Example: a investigator (Sandesh) reports to a Supervisor (Dhananjay); a CRM agent reports to their team lead (Shankar).
- Edit user changes or clears the line (`assign_reporting` / `unassign_reporting`). Partner (provider) logins have no Reports to field.
- The Users list shows each login's current manager (admins and supervisors).

## 6. Access & Visibility (RLS)
- `v_staff_hierarchy`:
  - Supervisors and administrators see all active/historical reporting lines in their workspace.
  - investigators see only their own team (themselves and their reports).
  - Field staff see their direct manager.
  - Provider logins have no access to internal staff hierarchy.
