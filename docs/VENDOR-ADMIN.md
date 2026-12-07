# Vendor Administration & Price Management

## Overview
Vendor management in CareDesk CRM is restricted to the **administrator** role (and SecondMedic rate managers for pricing). Vendors (`providers`) can be added, archived (never hard-deleted), and restored.

## 1. Adding Vendors (`admin_add_vendor`)
- **Role**: Administrator only.
- **Fields**: Code (unique per workspace, uppercase, no spaces, e.g. `BMM`), Name, Categories, Contact phone, Service zones.
- **Workflow**: Settings > Vendors > Add vendor. A confirmation dialog shows a summary before saving.

## 2. Archiving Vendors (`archive_vendor`)
- **Role**: Administrator only.
- **Behavior**: Archive instead of hard delete, preserving cases, quotes, margins, and audit history.
- **Safety Checks**:
  - Refuses if the vendor has any open case lines or referrals (cases not closed or cancelled), and lists the case IDs with "reassign these first".
  - Automatically downloads a backup Excel file `Vendor-backup-<CODE>-<YYYY-MM-DD>.xlsx` containing sheets: Vendor, Vendor prices, Buying rates, Service zones, Linked staff, and Case history before archiving runs.
  - Automatically deactivates active `field_staff` logins linked to this vendor and records their IDs in `deactivated_staff_ids`.
  - Ends active `vendor_offers` and `provider_rates` in force from today.
  - Logged in `access_log`.
- **UI**: Archived vendors disappear from pickers, lists, quote options, and routing. Settings > Vendors has a "Show archived" toggle for the administrator.

## 3. Restoring Vendors (`restore_vendor`)
- **Role**: Administrator only.
- **Behavior**: Restores active status (`active = true`), reactivates only the staff logins that were deactivated by the archive action. Prices must be re-uploaded.

## 4. Per-Vendor B2B Price Excel Upload (`vendor_price_import_check` & `submit_vendor_price_import`)
- **Role**: Dispatcher and Administrator only.
- **Location**: Settings > Rate card > Vendor prices -> select a specific vendor from the dropdown -> **Set vendor price** -> **Upload Excel** tab (for that selected vendor only).
- **Sheet Structure**: Mirrors **Import rates** parsing (`Service/Equipment | Category | Type | Vendor price`, plus optional `Service Code`, `Unit`, `GST basis`, `Effective From`), mapping `Vendor price` to B2B buying rates (`provider_rates`) and matching existing catalogue services only.
- **Workflow**:
  - Download the vendor-specific template (`Vendor-B2B-template-<CODE>.xlsx`).
  - Upload price sheet (.xlsx, .xls, or .csv), pick worksheet and header row, verify column mapping, and explicitly choose B2B GST basis and Effective From date.
  - Resolve any unmatched rows to existing catalogue services (never creates global services).
  - Server validation (`vendor_price_import_check`): exact service ID/code, unit matching catalogue unit, GST basis required, date & duplicate checks.
  - Check preview: shows new / changed / unchanged B2B buying rates per row with old and new values, errors, and warnings, plus downloadable check report.
  - Before submit, browser auto-downloads a backup `Vendor-prices-backup-<CODE>-<YYYY-MM-DD>.xlsx`.
  - Submit validates again and writes B2B buying rates (`provider_rates`) in one transaction (idempotent).
