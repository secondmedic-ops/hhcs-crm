# Partner Administration & Price Management

## Overview
Partner management in CareDesk CRM is restricted to the **administrator** role (and SecondMedic rate managers for pricing). Partners (`providers`) can be added, archived (never hard-deleted), and restored.

## 1. Adding Partners (`admin_add_partner`)
- **Role**: Administrator only.
- **Fields**: Code (unique per workspace, uppercase, no spaces, e.g. `BMM`), Name, Categories, Contact phone, Service zones.
- **Workflow**: Settings > Partners > Add partner. A confirmation dialog shows a summary before saving.

## 2. Archiving Partners (`archive_partner`)
- **Role**: Administrator only.
- **Behavior**: Archive instead of hard delete, preserving cases, quotes, margins, and audit history.
- **Safety Checks**:
  - Refuses if the partner has any open case lines or referrals (cases not closed or cancelled), and lists the case IDs with "reassign these first".
  - Automatically downloads a backup Excel file `Partner-backup-<CODE>-<YYYY-MM-DD>.xlsx` containing sheets: Partner, Partner prices, Buying rates, Service zones, Linked staff, and Case history before archiving runs.
  - Automatically deactivates active `field_staff` logins linked to this partner and records their IDs in `deactivated_staff_ids`.
  - Ends active `partner_offers` and `provider_rates` in force from today.
  - Logged in `access_log`.
- **UI**: Archived partners disappear from pickers, lists, quote options, and routing. Settings > Partners has a "Show archived" toggle for the administrator.

## 3. Restoring Partners (`restore_partner`)
- **Role**: Administrator only.
- **Behavior**: Restores active status (`active = true`), reactivates only the staff logins that were deactivated by the archive action. Prices must be re-uploaded.

## 4. Per-Partner B2B Price Excel Upload (`partner_price_import_check` & `submit_partner_price_import`)
- **Role**: Dispatcher and Administrator only.
- **Location**: Settings > Rate card > Partner prices -> select a specific partner from the dropdown -> **Set partner price** -> **Upload Excel** tab (for that selected partner only).
- **Sheet Structure**: Mirrors **Import rates** parsing (`Service/Equipment | Category | Type | Partner price`, plus optional `Service Code`, `Unit`, `GST basis`, `Effective From`), mapping `Partner price` to B2B buying rates (`provider_rates`) and matching existing catalogue services only.
- **Workflow**:
  - Download the partner-specific template (`Partner-B2B-template-<CODE>.xlsx`).
  - Upload price sheet (.xlsx, .xls, or .csv), pick worksheet and header row, verify column mapping, and explicitly choose B2B GST basis and Effective From date.
  - Resolve any unmatched rows to existing catalogue services (never creates global services).
  - Server validation (`partner_price_import_check`): exact service ID/code, unit matching catalogue unit, GST basis required, date & duplicate checks.
  - Check preview: shows new / changed / unchanged B2B buying rates per row with old and new values, errors, and warnings, plus downloadable check report.
  - Before submit, browser auto-downloads a backup `Partner-prices-backup-<CODE>-<YYYY-MM-DD>.xlsx`.
  - Submit validates again and writes B2B buying rates (`provider_rates`) in one transaction (idempotent).
