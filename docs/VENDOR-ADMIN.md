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

## 4. Per-Vendor Price Excel Upload (`vendor_price_import_check` & `submit_vendor_price_import`)
- **Role**: Administrator / Rate manager.
- **Sheet Structure**: One sheet carries both Vendor price (B2C) and Buying rate (B2B) for one chosen vendor.
- **Columns**: `Service Code | Service Name | Variant | Unit | Vendor price (B2C) | B2C GST basis | Buying rate (B2B) | B2B GST basis | Lead time (hours) | Effective From`.
- **Workflow**:
  - Download price sheet pre-filled with active services and current prices.
  - Upload price sheet (.xlsx or .csv).
  - Server validation: exact service code, unit matching card unit, GST basis required for given prices, date checks, duplicate checks.
  - Check preview: shows new / changed / unchanged per row with old and new values, errors, and warnings.
  - Before submit, browser auto-downloads a backup `Vendor-prices-backup-<CODE>-<YYYY-MM-DD>.xlsx`.
  - Submit validates again and applies all rows in one transaction (idempotent).
