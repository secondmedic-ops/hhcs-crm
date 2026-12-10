// Push setup, once per channel (docs/MOBILE-APP.md). Secrets go straight from this PC to the live Worker (wrangler
// secret put), never into git.
//
//   node scripts/push-setup.mjs status
//       what is set up: Worker secrets, android/app/google-services.json, release signing
//   node scripts/push-setup.mjs firebase <google-services.json> <service-account.json>
//       Android app: checks both Firebase files belong to the same project and to com.secondmedic.caredesk, copies
//       google-services.json into android/app/ (then rebuild the app) and gives the service account to the Worker
//   node scripts/push-setup.mjs web [--force]
//       iPhone home-screen app + browsers: makes a Web Push (VAPID) key pair and gives it to the Worker. --force makes a
//       new pair; devices then re-subscribe by themselves the next time CareDesk opens.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { CF_ACCOUNT, WORKER, loginReaches } from "./cf-account.mjs";

const PACKAGE = "com.secondmedic.caredesk";
const win = process.platform === "win32";
const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT };
const [cmd, ...rest] = process.argv.slice(2);
// secrets go only to the pinned account (account_id in cloudflare/wrangler.jsonc)
if (!(await loginReaches(env))) {
  console.error(`
The Cloudflare login cannot reach account ${CF_ACCOUNT}. Nothing was changed. Log in as delvin.nadar@secondmedic.com: cd cloudflare, npx wrangler login.`);
  process.exit(1);
}

const die = (m) => { console.error(`\n${m}`); process.exit(1); };
const readJson = (p, what) => {
  if (!p || !existsSync(p)) die(`${what} not found: ${p || "(no path given)"}`);
  try { return JSON.parse(readFileSync(p, "utf8")); } catch { die(`${what} is not valid JSON: ${p}`); }
};

function secretNames() {
  const r = spawnSync("npx", ["wrangler", "secret", "list", "--name", WORKER, "--format", "json"], { cwd: "cloudflare", shell: win, env, encoding: "utf8" });
  if (r.status !== 0) die(`Could not read the Worker's secrets. Log in first: cd cloudflare, then npx wrangler login (as the SecondMedic account).\n${(r.stderr || "").slice(-400)}`);
  try { return JSON.parse(r.stdout.slice(r.stdout.indexOf("["))).map((s) => s.name); } catch { return []; }
}
function putSecret(name, value) {
  const r = spawnSync("npx", ["wrangler", "secret", "put", name, "--name", WORKER], { cwd: "cloudflare", shell: win, env, input: value, encoding: "utf8" });
  if (r.status !== 0) die(`wrangler secret put ${name} failed:\n${(r.stderr || r.stdout || "").slice(-600)}`);
  console.log(`Worker secret ${name} saved (live at once, no deploy needed).`);
}

if (cmd === "status" || !cmd) {
  const names = secretNames();
  const has = (n) => (names.includes(n) ? "yes" : "NO");
  console.log(`Cloudflare account ${CF_ACCOUNT}, Worker ${WORKER}`);
  console.log(`  Android push (FCM_SERVICE_ACCOUNT secret):        ${has("FCM_SERVICE_ACCOUNT")}`);
  console.log(`  iPhone / browser push (WEB_PUSH_VAPID secret):    ${has("WEB_PUSH_VAPID")}`);
  console.log(`  android/app/google-services.json (app build):     ${existsSync("android/app/google-services.json") ? "yes" : "NO"}`);
  console.log(`  Release signing (android/keystore.properties):    ${existsSync("android/keystore.properties") ? "yes" : "NO"}`);
} else if (cmd === "firebase") {
  const [gsPath, saPath] = rest;
  const gs = readJson(gsPath, "google-services.json");
  const sa = readJson(saPath, "Service-account key");
  const project = gs.project_info?.project_id;
  const app = (gs.client || []).find((c) => c.client_info?.android_client_info?.package_name === PACKAGE);
  if (!project) die("google-services.json has no project_info.project_id: download it again from Firebase > Project settings > Your apps.");
  if (!app) die(`google-services.json has no Android app ${PACKAGE}: in Firebase add an Android app with exactly that package name.`);
  if (sa.type !== "service_account" || !sa.private_key || !sa.client_email) die("The second file is not a service-account key: Firebase > Project settings > Service accounts > Generate new private key.");
  if (sa.project_id !== project) die(`The two files are from different Firebase projects (${project} and ${sa.project_id}).`);
  copyFileSync(gsPath, "android/app/google-services.json");
  console.log(`android/app/google-services.json saved (project ${project}; git ignores it).`);
  putSecret("FCM_SERVICE_ACCOUNT", JSON.stringify(sa));
  console.log("\nNext: build the app with push switched on:  node scripts/build-android.mjs --release");
  console.log("Then delete the downloaded service-account file from Downloads: the Worker has it now.");
} else if (cmd === "web") {
  if (secretNames().includes("WEB_PUSH_VAPID") && !rest.includes("--force")) {
    console.log("WEB_PUSH_VAPID is already set; nothing changed (add --force to make a new key pair).");
    process.exit(0);
  }
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pub = publicKey.export({ format: "jwk" });
  const priv = privateKey.export({ format: "jwk" });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(pub.x, "base64url"), Buffer.from(pub.y, "base64url")]).toString("base64url");
  putSecret("WEB_PUSH_VAPID", JSON.stringify({ publicKey: raw, privateKey: priv.d, subject: "mailto:support@secondmedic.com" }));
  console.log("iPhone / browser push is on. Users turn it on per device: bell > Turn on (iPhone: Add to Home Screen first).");
} else {
  die("Usage: node scripts/push-setup.mjs status | firebase <google-services.json> <service-account.json> | web [--force]");
}
