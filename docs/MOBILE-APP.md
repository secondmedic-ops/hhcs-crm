# CareDesk on phones: Android app, iPhone home-screen app, push notifications

| Device | What staff use | Push while CareDesk is closed |
|---|---|---|
| Android | The CareDesk app (Capacitor, `android/`, app id `com.secondmedic.caredesk`) | Firebase Cloud Messaging (free) |
| iPhone / iPad | CareDesk in Safari, **added to the Home Screen** (opens full-screen like an app) | Web Push (free, iOS 16.4+) |
| Computer | CareDesk in the browser | Web Push, if the user turns it on in the bell |

Both apps are the same CareDesk web screens. The Android app talks to the live Worker (`VITE_API_URL`, default
`https://hhcs-caredesk.secondmedichost.workers.dev`) and to Supabase for sign-in, exactly like the browser. The iPhone
home-screen app *is* the live site, so it is always up to date with no store release.

Why no native iPhone app: building and distributing one needs a Mac with Xcode and an Apple Developer account
(USD 99 a year), and gives staff nothing the home-screen app does not (CareDesk is free-tier only). If that changes,
`npx cap add ios` on a Mac turns the same build into an iOS project (Phase 5).

## Phases

| Phase | What | State |
|---|---|---|
| 1 | Android app builds safely: production settings only (never the demo), signing key and passwords out of git, status-bar push icon and channel, `versionCode` 2 / 1.1 | done in code |
| 2 | Firebase for Android push: project `caredesk-secondmedic` (Delvin's Google login), keyless sign-in for the Worker, `google-services.json` in the app | done 10 Dec 2026 |
| 3 | iPhone home-screen app + Web Push: app manifest and icons, service worker `public/sw.js`, "Turn on" in the bell, Worker sends Web Push | done in code; switched on with `push-setup.mjs web` |
| 4 | Release: signed APK for direct install, or Play Store internal testing | after Phase 2 |
| 5 | Native iOS app (optional) | only with a Mac + Apple Developer account |

## How a notice reaches a phone

1. The database writes a row in `notifications` (case assigned, case passed to the coordinator, sent back, escalation,
   incoming call ...). A case that becomes pending with the coordinator notifies that coordinator by itself
   (trigger `case_pending_coordinator_notify`, migration `..._coordinator_handoff_push`).
2. App open: the bell, the toast and a device notification (live updates, `src/lib/call-alerts.js`).
3. App closed or in the background: the Worker sends the notice right after the request that wrote it, and the minute
   job sends any the database wrote on its own (`cloudflare/src/services/push.ts`): Android devices through Firebase,
   iPhone / browser devices through Web Push (VAPID, payload encrypted for that one device). The push shows the title
   (phone numbers hidden) and "Open CareDesk to view." so no patient detail appears on a locked screen; tapping it opens
   the case.

Devices are rows in `push_devices` (`register_push_device` / `unregister_push_device`, `src/lib/push.js`): platform
`android` (Firebase token, registered by the app after sign-in) or `web` (the browser's push subscription, registered
when the user taps **Turn on** in the bell). A chosen sign-out removes the device; an idle sign-out keeps it, so the user
is still told about new work. A device used by another person moves to them when they sign in. A device the push service
no longer knows (app removed, alerts switched off) is deleted on the next push.

## Phase 2: Firebase for Android push (done, keyless)

Set up on 10 Dec 2026 under delvin.nadar@secondmedic.com:

- Google Cloud / Firebase project **CareDesk** (`caredesk-secondmedic`, number 463117486735) in the secondmedic.com
  organisation, free Spark plan. Android app `com.secondmedic.caredesk` registered; its `google-services.json` is in
  `android/app/` on this PC (git ignores it; download again from Firebase > Project settings > Your apps).
- **No Google key file.** The secondmedic.com organisation blocks service-account keys
  (`iam.disableServiceAccountKeyCreation`), so the Worker signs in keyless (Workload Identity Federation):
  1. the Worker signs a 10-minute token with its own RSA key (secret `FCM_SERVICE_ACCOUNT`, form
     `{"type":"workload_identity", ...}`; Google holds only the public half);
  2. Google STS accepts it only from identity pool `caredesk`, provider `cloudflare-worker` (issuer = the CareDesk URL,
     audience `caredesk-push`, subject must be `caredesk-worker`);
  3. that identity may only act as service account `caredesk-push@caredesk-secondmedic.iam.gserviceaccount.com`
     (role Firebase Cloud Messaging Admin, nothing else), which gets a 1-hour messaging token.
- Rotate the Worker key (or redo it after a lost secret): `node scripts/push-setup.mjs firebase-keyless
  android/app/google-services.json --account delvin.nadar@secondmedic.com`. Google then trusts only the new key.
- To stop Android push: delete the Worker secret `FCM_SERVICE_ACCOUNT`, or disable provider `cloudflare-worker` in
  Google Cloud > IAM > Workload Identity Federation.

If the organisation ever allows key files, `node scripts/push-setup.mjs firebase <google-services.json> <key.json>` still
works (the Worker accepts both forms).

The push code is only switched on in an app built with `android/app/google-services.json` present (`__FCM_ENABLED__`,
`vite.config.js`); build with `node scripts/build-android.mjs` (Phase 4). `node scripts/push-setup.mjs status` shows what
is set up.

## Phase 3: iPhone home-screen app + Web Push

Once, on this PC: `node scripts/push-setup.mjs web` makes the Web Push key pair and saves it on the Worker
(secret `WEB_PUSH_VAPID`). No deploy needed; the bell shows **Turn on** from then on.

Each iPhone user (iOS 16.4 or later):

1. Open the CareDesk address in **Safari** > Share > **Add to Home Screen** > Add.
2. Open CareDesk from the new icon (not from Safari) and sign in.
3. Bell > **Turn on** > Allow. Done: case hand-offs and calls arrive on the lock screen.

In Safari itself (not added to the Home Screen) the bell explains these steps instead, as Apple only allows push for
home-screen apps. If someone tapped "Don't Allow": Settings > Notifications > CareDesk > Allow Notifications.
Computers: the same **Turn on** in the bell works in Chrome, Edge and Firefox.

## Phase 4: building a release

```
npm run build:android                 (= node scripts/build-android.mjs: production web build + copy into android/)
node scripts/build-android.mjs --debug     debug APK, for a quick test on a phone
node scripts/build-android.mjs --release   signed APK (direct install) + .aab (Play Store)
```

The script fetches the production Supabase settings the same way the deploy does (GitHub variable, `gh` login as
secondmedic-ops) and stops if the build would open the demo. It needs JDK 17+ and the Android SDK (Android Studio
installs both; it writes `android/local.properties` itself).

- `versionCode` / `versionName` in `android/app/build.gradle` must go up for every release given to users.
- Signing: the release key `android/app/caredesk-release-key.jks` is not in git (it lives in the main project folder on
  this PC: keep a safe copy, every update must be signed with the same key). Its passwords come from
  `android/keystore.properties` (git-ignored) or the environment, not from `build.gradle`:

  ```
  storeFile=caredesk-release-key.jks
  storePassword=...
  keyAlias=caredesk
  keyPassword=...
  ```

  (or `CAREDESK_KEYSTORE`, `CAREDESK_KEYSTORE_PASSWORD`, `CAREDESK_KEY_ALIAS`, `CAREDESK_KEY_PASSWORD`). The old passwords
  were in git until 10 Dec 2026, so change them (`keytool -storepasswd` and `keytool -keypasswd` on the .jks); the key
  itself stays the same, so updates still install over the old app.
- Distribution: a direct APK install (Settings > allow install from this source), or Play Store internal testing (staff
  only; needs a Google Play developer account, one-time USD 25).

## Cloudflare account (every deploy goes to one account)

The Worker `hhcs-caredesk` and its secrets live in the SecondMedic Cloudflare account `dbfc3f01b445eaf2028db6f060be9ea8`
(wrangler login as delvin.nadar@secondmedic.com). It is written in one place, `"account_id"` in
`cloudflare/wrangler.jsonc`, and every path checks against it (`scripts/cf-account.mjs`):

- `deploy-fast.mjs` and `push-setup.mjs`: the wrangler login must reach that account, else they ask for a new login
  and stop if it still cannot; nothing is uploaded before the check.
- GitHub pipeline: `hyperdrive.mjs` (step 5, right before `wrangler deploy`) stops when the GitHub secret
  `CLOUDFLARE_ACCOUNT_ID` is another account.
- `CLOUDFLARE-TOKEN.bat` refuses to save a token for another account.
- A bare `npx wrangler deploy` in `cloudflare/` uses `account_id` from `wrangler.jsonc`.
- Lint fails if `account_id` is removed.

Moving to another account: change `account_id` in `wrangler.jsonc` and the Hyperdrive id in `deploy-fast.mjs`, then
re-upload the Worker secrets there (`push-setup.mjs`, `CLOUDFLARE-TOKEN.bat`).
