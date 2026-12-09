# Multi-Vendor Quotation Flow

## Overview

CareDesk CRM supports multi-vendor quotation and fulfillment across home healthcare services and equipment. Previously, BMM (Book My Medicare) had a dedicated single-vendor workflow while other services relied on generic rate-card pricing. The multi-vendor quotation flow generalizes vendor selection to any approved service provider.

### Core Business Rules
- **R1. Verbal Rates on Initial Intake**: On the Agent Console (new enquiry), no quotation is created, downloaded, or sent. The agent sees vendor rate ranges to communicate verbally with the caller.
- **R2. Vendor-Specific Selling Prices**: The price the patient pays is the chosen vendor's selling price, not a single monolithic rate-card price.
- **R3. Multi-Vendor Case Splitting**: A single case can be split across multiple vendors (e.g. nursing from Vendor A, hospital bed from Vendor B) with one unified quotation to the patient and distinct lead referrals per vendor.
- **R4. Mandatory Vendor Selection Gate**: The agent picks the vendor per service line during Enquiry / Pricing. Quotations cannot be sent until every active line has an assigned vendor.
- **R5. Automated Split Routing**: When the patient accepts and the case moves to Booking, `route_case` creates separate `case_referrals` for each chosen vendor containing only their respective service categories.
- **R6. Strict Commercial Confidentiality & Provider Isolation**:
  - B2B buying rates (`provider_rates`, `case_item_costs`, margins) remain confidential to SecondMedic supervisors and coordinators.
  - Vendor selling prices (`vendor_offers`) are visible to agents, coordinators, and supervisors.
  - A provider login can only view the cases, referrals, and item lines assigned to their organization (`items_read` RLS). They never see another vendor's lines or pricing.

- **R7. Every vendor with a buying rate is offered (9 Dec 2026, `20261209170000_rate_card_vendors.sql`)**: `case_vendor_matrix` also lists each active vendor with a buying rate (`provider_rates`) in force for the service and unit but no selling offer, marked `rate_card`, at the Hinduja rate-card price (`services.price`). The patient is quoted the rate-card price; the vendor's buying rate stays hidden and is SecondMedic's cost (margin = difference). Choosing one (`choose_item_rate_vendor(p_item, p_provider, p_reason)`) records a selling offer at the rate-card price and chooses it. The case goes to the Dispatcher only when no vendor has an offer or a buying rate.
- **R8. Who chooses**: the agent, the coordinator and the supervisor (and the Dispatcher) during Enquiry / Pricing; after the price is agreed only a supervisor amends, with a reason. A vendor whose service areas are not set is not treated as outside the case's area (badge *Area not set*).

---

## Data Model

### 1. `vendor_offers`
Stores current and scheduled selling prices offered by providers for rate-card services.

```sql
create table public.vendor_offers (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id),
  provider_id uuid not null references public.providers(id),
  service_id text not null references public.services(id),
  unit text not null default 'day',
  variant text not null default 'standard',
  selling_price numeric(10, 2) not null check (selling_price >= 0),
  active boolean not null default true,
  valid_from date not null default current_date,
  valid_to date,
  created_at timestamptz not null default now(),
  created_by uuid references public.profiles(id)
);
```

### 2. `case_items` Extensions
Tracks the vendor and offer chosen for each case line:
- `vendor_id uuid references public.providers(id)`
- `vendor_offer_id uuid references public.vendor_offers(id)`
- `vendor_chosen_at timestamptz`
- `vendor_chosen_by uuid references public.profiles(id)`

### 3. Workspace Settings
- `quote_show_vendor` (boolean, default `false`): Configurable under Settings > Quotation. Controls whether vendor brand names are shown on the patient-facing quotation PDF and message summaries.

---

## RPC Functions

### Vendor Offer Management
- `set_vendor_offer(p_provider, p_service, p_unit, p_variant, p_selling_price, p_active, p_valid_from, p_valid_to)`:
  - Allowed roles: `supervisor`, `admin`.
  - Upserts or effective-dates selling prices per provider/service/unit/variant.
- `vendor_offers_for(p_service, p_unit, p_variant)`:
  - Read-only RPC returning active offers for the specified service line with provider details and B2B margin preview for supervisors.

### Case Vendor Selection & Quotation
- `case_vendor_matrix(p_case)`:
  - Returns every item in the case alongside all available vendor offers for each item.
  - Supplies the frontend `VendorSelection` component with comparison data.
- `choose_item_vendor(p_item, p_vendor, p_variant)`:
  - Selects the vendor for a line and reprices `case_items.unit_price` to the vendor's selling price.
  - Captures item cost snapshot if a corresponding B2B provider rate exists.
  - Recalculates case totals and logs an interaction.
  - Restricted to Enquiry / Pricing stages (supervisors may also amend in Booking / Active).
- `clear_item_vendor(p_item)`:
  - Clears chosen vendor on an item and resets unit price to base rate card.
- `refresh_case_prices(p_case)`:
  - Recalculates line items and totals while preserving vendor selling prices for items with an assigned vendor.
- `send_quote(p_case, p_channel)`:
  - Quotation gate: Raises an exception if any active non-excluded line lacks an assigned vendor (when vendor offers exist).

### Multi-Vendor Routing
- `route_case(p_case)`:
  - Loops over distinct `vendor_id` values on active non-excluded items.
  - Inserts or updates a `case_referral` for each vendor with `categories` restricted to that vendor's items.
  - If a supervisor reassigns lines and a vendor no longer has any items, their referral is set to `cancelled` with an audit trail note.
  - Legacy or unassigned items fall back to category-based matching against provider capabilities.

---

## Security & Row-Level Security (RLS)

1. **`vendor_offers`**:
   - `offers_read`: Visible to internal staff (`ALL` roles). Providers can only read their own offers (`provider_id = me_provider()`).
   - `offers_write`: Restricted to `supervisor` and `admin`.
2. **`case_items` Isolation**:
   - Internal staff can view all items for accessible cases.
   - Provider logins can ONLY read items where:
     - `vendor_id = me_provider()`, OR
     - `vendor_id is null` and `category = any(me_provider_categories())` (unassigned fallback).
   - Providers cannot see lines assigned to other vendors even within the same case.
3. **`provider_portal` & `plan_provider_job`**:
   - Scoped strictly to the items belonging to the calling provider's referral.

---

## User Interface & Experience

- **Agent Console (`src/pages/Console.jsx`)**:
  - Simple "Create enquiry" flow.
  - Rate-card chips display vendor price ranges (e.g. "Rate ₹1,200 to ₹1,500 / day · 2 vendors").
- **Settings > Rate Card (`src/pages/RateCard.jsx`)**:
  - Dedicated "Vendor prices" tab to add, edit, and deactivate vendor selling prices.
- **Case Detail (`src/pages/CaseDetail.jsx` & `src/components/VendorSelection.jsx`)**:
  - Interactive vendor matrix showing each service line with provider radio buttons / dropdown.
  - Status indicator displaying lines completed (e.g. "2 / 2 lines assigned").
  - "Send quote" button disabled with tooltip when unassigned lines exist.
  - Supervisor override badge allowing amendments during Booking / Active stages.
- **Quotation PDF (`src/lib/quotation-pdf.js`)**:
  - Renders combined case lines with vendor-specific pricing.
  - Optionally renders provider name when `quote_show_vendor` is enabled in workspace settings.

## Dispatcher & Vendor Administration
- **Dispatcher Role**: Coordinates resource allocation (manpower, equipment, vendor referral execution) after customer quote acceptance.
- **Vendor Administration (`docs/VENDOR-ADMIN.md`)**: Administrator-only capability to add, archive (with automated Excel backup and staff deactivation), and restore vendors, as well as per-vendor Excel price uploads (`vendor_price_import_check`, `submit_vendor_price_import`). Vendor logins are disabled; field staff linked to vendors handle operational visits.
