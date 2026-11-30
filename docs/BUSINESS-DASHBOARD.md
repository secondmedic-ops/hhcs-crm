# Business dashboard

Migration `20261130170000_business_dashboard.sql`. Screen `src/pages/BusinessDashboard.jsx` (sidebar: Operate > Business dashboard, right below Live dashboard, path `/business`). Access screen: Settings > Side panels > Business dashboard (`src/pages/PanelsTab.jsx`). Test: `cloudflare/test/business-dashboard.test.mjs`.

## Who sees it

- An **administrator** always.
- A **supervisor**, **Hinduja management** (`client_manager`) or **Hinduja clinical** (`client_clinical`) login only after the platform admin or an administrator switches it on (`profiles.business_dashboard`, off by default). A trigger refuses the change from anyone else.
- No other role, whatever the switch says. The rule lives in `can_view_business_dashboard()` and is checked inside `business_dashboard()`; the sidebar mirrors it (`when` in `src/lib/auth.jsx`).

## Tiles (client sketch, Nov 2026)

| Tile | Meaning |
|---|---|
| Total cases | Cases opened in the period (IST dates), branch filter optional |
| Ongoing cases | Of those, not closed and not stopped; breakdown by current stage |
| Stopped cases | Patient did not want the service: case cancelled, or quote declined. Reasons from the decline reason or cancel reason |
| Margin | Bookings confirmed in the period. **B2C** = patient billing after discount. **B2B** = billing minus vendor cost (`margin_lines()`, the same rules as MIS > Margins), split **Hinduja Hospitals (client)** and **SecondMedic**, with SecondMedic's margin per vendor |
| Collection | Payments received in the period, by mode and by receiving account (Hinduja / SecondMedic) |
| Outstanding | Owed today on every confirmed, not cancelled booking (`total - amount_collected`), ageing by days since booking, largest first |
| Top services | Services by billed value on bookings confirmed in the period |

## Margin rules

- Decision (user, 30 Nov 2026): Hinduja management may see **aggregate** margins here. Per-case buying rates stay hidden from them (`case_item_costs` is not readable, `case_margins()` unchanged).
- Hinduja's share = `workspaces.settings.hinduja_margin_share_pct`, set on the access screen (`set_business_dashboard_share()`, admin / administrator). Each vendor's margin splits share / rest; empty = not agreed yet, the whole margin shows under SecondMedic.
- Lines without a usable vendor rate follow the SecondMedic default share (30%) and are marked *Assumed*; lines with unit or GST basis mismatches are left out and counted.
