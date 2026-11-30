# Hospital Doctor Ward Requests

## Overview

Doctors at Hinduja Hospital wards (Khar and Mahim branches) examine admitted patients and identify home-care requirements needed post-discharge. Instead of walking down to the Hinduja Home Care Services (HHCS) service desk, hospital doctors log in directly to CareDesk CRM on their mobile phones and raise the requirement from the bedside or nurse station.

Submitting the ward request creates a standard post-discharge enquiry in CareDesk and hands it at once to a Care investigator, who is notified. The care desk then reaches out to the patient's family, prepares quotations, confirms bookings, and runs the standard post-discharge transition workflow.

The hospital doctor sees only their own raised requests and their progression status.

---

## Access & Roles

### Role `ward_doctor` ("Hospital doctor")
- **Strictly Scoped**: The `ward_doctor` role is dedicated solely to hospital ward doctors. It is strictly separate from the field `doctor` role (home visiting doctors).
- **Access Boundaries**:
  - Hospital doctors **never** see call logs, call recordings, telephony features, buying rates, selling prices, or profit margins.
  - Hospital doctors have no access to other doctors' requests or general CRM cases/patients.
  - All data access is mediated through purpose-built secure RPC functions (`doctor_form_options`, `doctor_raise_requirement`, `my_ward_requests`, `ward_request_note`, `ward_request_move`).
  - Direct table reads on `cases`, `patients`, `calls`, and `services` are blocked by Row-Level Security (RLS) policies.

---

## Workflow & Lifecycle

```
[Hospital Doctor]
       │
       ▼
Raises Ward Request ────────► creates Case (unowned, referral/Doctor/post_discharge)
(Branch, Building, Floor,      │
 Ward, Bed, Patient, Family    ├──► Logs interactions ("Ward request", "Family agreed")
 Mobile, Requirements)         └──► Notifications to Agent & investigator queues
                                       │
                                       ▼
                              [Service Desk / Agent]
                                       │
                               Calls family, confirms quote,
                               obtains verbal consent, routes lead
                                       │
                                       ▼
                              [Hospital Validation]
                                       │
                               On-site nurse / desk investigator validates
                               requirements and obtains doctor sign-off
```

### 1. Doctor Submits Request
1. **Location Selection**: Doctor picks Branch (Khar or Mahim), followed by Building, Floor, and Ward from the master dropdowns, and types the Bed number. The chosen location is remembered on the phone for quick subsequent entries.
2. **Patient & Family Details**: Full name, Hinduja MRN / IP number, age, gender, plus family decision-maker name, relation, and 10-digit mobile number.
3. **Home Care Requirements**: Searchable catalogue of home-care services (nursing, elder care, physiotherapy, medical equipment, lab tests) with requested duration in days (7, 15, 30, or custom days), plus optional free-text requirements.
4. **Dates & Priority**: Expected discharge date, requested service start and end dates, priority (Routine or Urgent), and clinical notes.
5. **Family Agreement**: Doctor confirms that the family has agreed to be contacted by HHCS.
6. **Submission**: Handled via `doctor_raise_requirement` RPC:
   - Sets session configuration `app.doctor_intake = 'on'`.
   - Invokes `create_enquiry` to generate an unowned case (`owner_id = null`, `care_type = 'post_discharge'`, `source_channel = 'referral'`, `referral_subtype = 'Doctor'`, `intake_disposition = 'requirement_captured'`).
   - Populates location columns (`hospital_building`, `hospital_floor`, `hospital_ward`, `hospital_bed`, `hospital_location_id`, `referring_doctor_id`).
   - Logs inbound referral and consent interactions.
   - Assigns a Care investigator (`assign_ward_investigator`, migrations `20261124170000_ward_requests_to_investigator` and `20261124180000_ward_doctor_own_investigator`), who becomes both `investigator_id` and `owner_id`, so the case does not sit in the agents' unowned queue:
     1. the doctor's own investigator: the doctor's current reporting line (Settings > Team > Assign staff, Hospital doctor -> investigator), when that manager is an active investigator;
     2. otherwise the active investigator of the workspace with the fewest open cases as investigator (ties by name).
   - Sends one `doctor_request` notification to that investigator, without patient-identifying data. With no active investigator the case stays unowned and the `investigator` and `supervisor` roles get the notification instead.

### 2. investigator Follow-up
- The case appears under the assigned investigator (My cases) and under the "Ward requests" filter on the Cases page; a supervisor can reassign it with Assign investigator.
- The notification carries the location (e.g., `Khar · General Ward · bed 7 · routine`).
- The Case Details header and Transition view clearly highlight the origin: `"Ward request · Dr <Name>"` and the location line.
- The desk calls the family to discuss care plans, quote charges, and complete onboarding.

### 3. Patient Relocation & Doctor Notes
- While the case is active:
  - If the patient is moved to another ward or bed, the doctor can tap **Patient moved** on the request card, calling `ward_request_move`.
  - The doctor can add supplementary clinical or scheduling notes via **Add note**, calling `ward_request_note`.
  - Both actions update the case audit history and alert the assigned investigator.

---

## Managing Hospital Locations

Locations are managed in **Settings > Hospital locations** (accessible to `admin`, `administrator`, `supervisor`, and `client_manager`):

1. Navigate to **Settings** and select the **Hospital locations** tab.
2. View existing wards grouped by branch (Khar, Mahim), building, and floor.
3. Tap **Add location** to register a new ward:
   - **Branch**: Khar or Mahim (configured in workspace settings).
   - **Building**: e.g. `Building 1`, `Building 2`, `Main building`.
   - **Floor**: e.g. `Ground floor`, `2nd floor`, `3rd floor`.
   - **Ward**: e.g. `General Ward`, `ICU`, `Day Care`, `Private Ward`.
   - **Sort order**: Display priority in selection menus.
   - **Active**: Checkbox to enable or disable visibility to doctors.
4. Existing entries can be updated or marked inactive (locations are never hard-deleted to preserve referential integrity).

---

## Creating Doctor Logins

Platform Administrators create doctor logins under **Settings > Staff & Logins** (or **Settings > Users**):

1. Tap **Add user** (or **Add staff**).
2. Enter the doctor's full name (e.g., `Dr Anil Mehta`), email, and temporary password.
3. Select **Role**: `Hospital doctor` (`ward_doctor`).
4. Enter the doctor's mobile phone number.
5. The Provider picker is automatically suppressed for this role.
6. Share login credentials with the doctor over a secure channel. On first sign-in, the doctor is directed to `/ward` and prompted to configure two-factor authentication.

