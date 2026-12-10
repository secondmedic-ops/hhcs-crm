// Android app build (npm run build:android). The app is the CareDesk web build packed by Capacitor, so it must be built
// with the PRODUCTION Supabase settings: built without them it would open the in-browser demo (the app's pages run on
// https://localhost, where the demo is allowed). This script fetches them like deploy-fast does, refuses a build that
// lacks them, copies the build into android/ (cap sync) and, when asked, runs Gradle.
//
//   node scripts/build-android.mjs            web build + cap sync (then open android/ in Android Studio)
//   node scripts/build-android.mjs --debug    + debug APK   android/app/build/outputs/apk/debug/app-debug.apk
//   node scripts/build-android.mjs --release  + signed APK and Play Store bundle (needs android/keystore.properties)
//
// Push works only in an app built with android/app/google-services.json present (node scripts/push-setup.mjs firebase ...).
import { execSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SUPABASE_URL = "https://eilshdpbnhcohroujaui.supabase.co";
const SUPABASE_REF = "eilshdpbnhcohroujaui";
const REPO = "secondmedic-ops/hhcs-crm";
const win = process.platform === "win32";
const args = process.argv.slice(2);
const RELEASE = args.includes("--release"), DEBUG = args.includes("--debug");

const die = (m) => { console.error(`\nAndroid build stopped: ${m}`); process.exit(1); };
const tryOut = (cmd, env) => { try { return execSync(cmd, { stdio: ["ignore", "pipe", "ignore"], env: env || process.env }).toString().trim(); } catch { return ""; } };
const sh = (cmd, a, opts = {}) => {
  const r = spawnSync(cmd, a, { stdio: "inherit", shell: win, ...opts });
  if (r.status !== 0) die(`${cmd} ${a.join(" ")} failed.`);
};

function anonKey() {
  if (process.env.VITE_SUPABASE_ANON_KEY) return process.env.VITE_SUPABASE_ANON_KEY;
  const get = `gh variable get VITE_SUPABASE_ANON_KEY --repo ${REPO}`;
  const k = tryOut(get);
  if (k) return k;
  const token = tryOut("gh auth token --user secondmedic-ops");
  return token ? tryOut(get, { ...process.env, GH_TOKEN: token }) : "";
}

// 1. production web build
const anon = anonKey();
if (!anon) die(`could not read the Supabase anon key (gh variable get VITE_SUPABASE_ANON_KEY --repo ${REPO}). Log in with gh auth login (secondmedic-ops) or set VITE_SUPABASE_ANON_KEY.`);
const fcm = existsSync("android/app/google-services.json");
console.log(fcm ? "Firebase: android/app/google-services.json found, push is ON in this build."
  : "Firebase: android/app/google-services.json missing, this build has NO push (node scripts/push-setup.mjs firebase ...).");
sh("npx", ["vite", "build"], { env: { ...process.env, VITE_SUPABASE_URL: SUPABASE_URL, VITE_SUPABASE_ANON_KEY: anon } });
const js = readdirSync("dist/assets").filter((f) => f.endsWith(".js")).map((f) => readFileSync(`dist/assets/${f}`, "utf8")).join("");
if (!js.includes(SUPABASE_REF)) die("the build does not contain the production Supabase address; the app would open the demo.");

// 2. copy into the Android project
sh("npx", ["cap", "sync", "android"]);
if (!RELEASE && !DEBUG) { console.log("\nDone. Open android/ in Android Studio, or run again with --debug / --release."); process.exit(0); }

// 3. Gradle (JDK 17+ and the Android SDK; Android Studio installs both)
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(process.env.LOCALAPPDATA || "", "Android", "Sdk");
if (!existsSync("android/local.properties")) {
  if (!existsSync(sdk)) die(`Android SDK not found (${sdk}). Install Android Studio, or set ANDROID_HOME.`);
  writeFileSync("android/local.properties", `sdk.dir=${sdk.replace(/\\/g, "\\\\").replace(/:/g, "\\:")}\n`);
}
if (RELEASE && !existsSync("android/keystore.properties") && !process.env.CAREDESK_KEYSTORE_PASSWORD) {
  die("release signing is not set up: create android/keystore.properties (see docs/MOBILE-APP.md). Every update must be signed with the same key.");
}
// full path: some Windows shells do not run programs from the current folder
const gradlew = join(process.cwd(), "android", win ? "gradlew.bat" : "gradlew");
sh(gradlew, RELEASE ? ["assembleRelease", "bundleRelease"] : ["assembleDebug"], { cwd: "android" });
console.log(RELEASE
  ? "\nDone:\n  APK (direct install):  android/app/build/outputs/apk/release/app-release.apk\n  Bundle (Play Store):   android/app/build/outputs/bundle/release/app-release.aab"
  : "\nDone: android/app/build/outputs/apk/debug/app-debug.apk");
