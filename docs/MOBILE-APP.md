# CareDesk Android app and push notifications

The Android app (Capacitor, `android/`, app id `com.secondmedic.caredesk`) is the CareDesk web screens packed into an
app. It talks to the live Worker (`VITE_API_URL`, default `https://hhcs-caredesk.secondmedichost.workers.dev`) and to
Supabase for sign-in, exactly like the browser.

## How a notice reaches a phone

1. The database writes a row in `notifications` (case assigned, case passed to the coordinator, sent back, escalation,
   incoming call ...). A case that becomes pending with the coordinator notifies that coordinator by itself
   (trigger `case_pending_coordinator_notify`, migration `..._coordinator_handoff_push`).
2. App open: the bell, the toast and a device notification (live updates, `src/lib/call-alerts.js`). This works today.
3. App closed or in the background: the Worker sends the notice to Firebase Cloud Messaging (`cloudflare/src/services/push.ts`)
   right after the request that wrote it, and the minute job sends any the database wrote on its own. Firebase shows it
   on the phone; tapping it opens the case. The push shows the title (phone numbers hidden) and "Open CareDesk to view."
   so no patient detail appears on a locked screen.

The phone is registered after sign-in (`register_push_device`, `src/lib/push.js`) and removed on a chosen sign-out. An
idle sign-out keeps it, so the user is still told about new work. A phone used by another person moves to them when
they sign in.

## Setting up push (once)

1. Firebase console (free, Spark plan) > Add project (or use an existing SecondMedic one) > Add app > Android, package
   name `com.secondmedic.caredesk`. Download `google-services.json` and put it at `android/app/google-services.json`.
2. Firebase console > Project settings > Service accounts > Generate new private key. Give the JSON file to the
   Worker as a secret (never commit it):
   `cd cloudflare` then `npx wrangler secret put FCM_SERVICE_ACCOUNT` and paste the whole file content.
3. Build the app (`npm run build:android`, then Android Studio > Build > Generate Signed App Bundle / APK). The push code
   is only switched on in an app built with `google-services.json` present; without it the app still works, without push.

## Building a release

- `versionCode` / `versionName` in `android/app/build.gradle` must go up for every release given to users.
- The release keystore (`android/app/caredesk-release-key.jks`) is not in git: keep it safe, every update must be signed
  with the same key. Its passwords should come from `android/keystore.properties` or environment variables, not from
  `build.gradle`.
- Play Store (internal testing track is enough for staff) or a direct APK install (Settings > allow install from this
  source). Play Store needs a Google Play developer account (one-time USD 25).
