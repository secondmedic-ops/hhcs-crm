// FAST DEPLOY from this computer, without waiting for GitHub Actions (about 1-2 minutes instead of ~10).
//   node scripts/deploy-fast.mjs "what changed" [--full] [--push] [--dry-run] [--force]   (or double-click DEPLOY-FAST.bat)
//
// What it does, in order (stops at the first failure; nothing in production changes before step 6):
//  1. commits your changes (with the Shipped-With trailer, so a later push passes the pipeline guard)
//  2. safety: the live site must be running a commit you already have, so you never roll back someone else's deploy
//  3. checks: lint, frontend API calls vs the Worker, both typechecks, plus the unit tests + rehearsal (~10 min)
//     whenever anything other than screens (src/pages), styles or docs changed since the live commit
//     (--full forces them), so a pushed commit passes the GitHub pipeline too
//  4. production build with the real Supabase settings (refuses a build that would show the in-browser demo)
//  5. new migrations since the live commit -> production Supabase (asks for the DB connection string, hidden;
//     --skip-db skips this step when the migrations were already applied another way, e.g. the Supabase connector)
//  6. wrangler deploy (frontend + API, one Worker; existing Worker secrets stay)  7. live smoke test  8. local deploy-* tag
//
// It does NOT push to GitHub unless you add --push. Until it is pushed, the next SHIP.bat / AI Studio push from anyone
// deploys main without your change. Skipped compared with the pipeline: the deployments row (and the tests, but only
// for screen/style/doc-only changes; SHIP.bat for the whole thing).
import { execSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const APP_URL = "https://hhcs-caredesk.secondmedichost.workers.dev";
const SUPABASE_URL = "https://eilshdpbnhcohroujaui.supabase.co";
const SUPABASE_REF = "eilshdpbnhcohroujaui";
const REPO = "secondmedic-ops/hhcs-crm";
const CF_ACCOUNT = "dbfc3f01b445eaf2028db6f060be9ea8"; // SecondMedic Cloudflare account that owns Worker hhcs-caredesk
const HYPERDRIVE_ID = process.env.HYPERDRIVE_ID || "bebdce35f60349119639992cd5120fb6"; // config hhcs-caredesk-db

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const msg = args.filter((a) => !a.startsWith("--")).join(" ").trim() || "update";
const DRY = flag("--dry-run");
const win = process.platform === "win32";
// tsc / vite / wrangler children: the default heap ran out once ("Zone Allocation failed") on a busy PC.
if (!/max-old-space-size/.test(process.env.NODE_OPTIONS || "")) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ""} --max-old-space-size=4096`.trim();

const out = (c, o = {}) => execSync(c, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...o }).trim();
const tryOut = (c) => { try { return out(c); } catch { return ""; } };
const t0 = Date.now();
const secs = () => `${Math.round((Date.now() - t0) / 1000)}s`;
const step = (n, t) => console.log(`\n=== ${n}. ${t}  (${secs()})`);
const die = (m) => { console.error(`\nSTOPPED: ${m}\nNothing after this step was changed in production.`); process.exit(1); };
/** Runs a command with its output on screen; stops on failure. */
function sh(cmd, a, opts = {}) {
  const r = spawnSync(cmd, a, { stdio: "inherit", shell: win && /^(npm|npx)$/.test(cmd), ...opts });
  if (r.status !== 0) die(opts.why || `${cmd} ${a.join(" ")} failed.`);
}
function ask(q) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((res) => rl.question(q, (a) => { rl.close(); res(a.trim()); }));
}
function askHidden(q) {
  return new Promise((resolve) => {
    const r = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    r._writeToOutput = (t) => { if (t.includes(q)) r.output.write(t); else if (!/[\r\n]/.test(t)) r.output.write("*"); };
    r.question(q, (a) => { r.close(); process.stdout.write("\n"); resolve(a.trim()); });
  });
}

// ---------------------------------------------------------------- 0. tools
for (const [dir, label] of [[".", "frontend"], ["cloudflare", "Worker"]]) {
  if (!existsSync(`${dir}/node_modules`)) { console.log(`Installing ${label} packages (first run only) ...`); sh("npm", ["ci", "--no-audit", "--no-fund"], { cwd: dir }); }
}

// ---------------------------------------------------------------- 1. commit
step(1, "Commit your changes");
if (DRY) console.log("(dry run: checking the working folder as it is, nothing committed)");
else if (tryOut("git status --porcelain")) {
  sh("git", ["add", "-A"]);
  const secret = out("git diff --cached --name-only").split(/\r?\n/).filter((f) =>
    (/(^|\/)\.env(\..+)?$/.test(f) && !/\.env\.example$/.test(f)) || /(^|\/)(secrets\.json|MY-SETUP-DETAILS\.json)$/.test(f));
  if (secret.length) { sh("git", ["reset", "-q", "--", ...secret]); die("refused to commit secret files: " + secret.join(", ")); }
  // no shell: on Windows it would split a message with spaces into pathspecs
  sh("git", ["commit", "-q", "-m", msg, "-m", "Shipped-With: ship"], { shell: false });
  console.log("Committed: " + out('git log -1 --format="%h %s"'));
} else console.log("Nothing new to commit; deploying " + out('git log -1 --format="%h %s"'));
const sha = out("git rev-parse HEAD");

// ---------------------------------------------------------------- 2. safety
step(2, "Safety: is the live site's commit already in yours?");
tryOut("git fetch -q origin --tags");
let live = "";
try { live = (await (await fetch(`${APP_URL}/api/version`)).text()).trim(); } catch { /* offline: handled below */ }
const known = /^[0-9a-f]{40}$/.test(live) && !!tryOut(`git cat-file -t ${live}`);
const isAncestor = (a) => spawnSync("git", ["merge-base", "--is-ancestor", a, "HEAD"]).status === 0;
let base = "";
if (known && isAncestor(live)) { base = live; console.log(`Live runs ${live.slice(0, 7)}, which your commit contains. OK.`); }
else if (known) {
  console.error(`Live runs ${live.slice(0, 7)} (${tryOut(`git log -1 --format=%s ${live}`)}), which your commit does NOT contain.`);
  console.error("Deploying now would remove that work from the live site. Bring it in first:  git pull --rebase origin main");
  if (!flag("--force")) die("live site has work you don't have (add --force only if you are sure).");
} else {
  base = tryOut('git describe --tags --abbrev=0 --match "deploy-*" HEAD');
  console.log(`Live reports "${live || "no answer"}" (no commit id), so it can't be checked against yours.`);
  console.log(`Migrations will be compared with the last deploy tag ${base || "(none)"} instead.`);
  if (!DRY && !flag("--force") && (await ask("Deploy anyway? [y/N] ")).toLowerCase() !== "y") die("cancelled.");
}
if (tryOut("git ls-remote --heads origin main") && !isAncestor("origin/main")) {
  console.log("Note: GitHub main has commits you don't have. They are not included (they may not have passed the checks).");
}
const running = tryOut(`gh run list --repo ${REPO} --workflow ship.yml --status in_progress --json displayTitle --jq ".[].displayTitle"`);
if (running) console.log(`Note: a GitHub ship is running ("${running.split(/\r?\n/)[0]}"). When it finishes it deploys main OVER this deploy.`);

// ---------------------------------------------------------------- 3. checks
// The tests GitHub runs on every push (step 3b/3c of ship.yml) run here too whenever the change can break them,
// so a push never lands a commit that fails on GitHub. Only screens, styles and docs skip them: no test reads those.
const changed = base ? tryOut(`git diff --name-only ${base} HEAD`).split(/\r?\n/).filter(Boolean) : null;
const SAFE = /^(src\/pages\/|src\/[^/]+\.css$|docs\/|public\/|[^/]+\.(md|bat)$|\.claude\/)/;
const needTests = flag("--full") || !changed || changed.some((f) => !SAFE.test(f));
if (needTests && !flag("--full")) {
  const why = changed ? changed.filter((f) => !SAFE.test(f)).slice(0, 5).join(", ") : "can't tell what changed since the live commit";
  console.log(`Running the unit tests and rehearsal too (as --full), because of: ${why}`);
}
step(3, needTests ? "Checks (full: lint, API contract, typechecks, unit tests, rehearsal)" : "Quick checks (lint, API contract, typechecks; only screens/styles/docs changed)");
sh("node", ["scripts/lint.mjs"], { env: { ...process.env, BEFORE_SHA: base || "HEAD~1" } });
sh("node", ["scripts/check-api.mjs"]);
sh("npx", ["tsc", "--noEmit", "-p", "."], { cwd: "cloudflare", why: "Worker typecheck failed." });
sh("npx", ["tsc", "--noEmit", "-p", "."], { why: "frontend typecheck failed." });
if (needTests) {
  sh("npm", ["test"], { cwd: "cloudflare", why: "unit tests failed." });
  sh("npm", ["run", "rehearse"], { cwd: "cloudflare", why: "rehearsal failed." });
}

// ---------------------------------------------------------------- 4. build
step(4, "Production build");
const anon = process.env.VITE_SUPABASE_ANON_KEY || tryOut(`gh variable get VITE_SUPABASE_ANON_KEY --repo ${REPO}`);
if (!anon) die(`could not read the Supabase anon key (gh variable get VITE_SUPABASE_ANON_KEY --repo ${REPO}). Log in with: gh auth login`);
sh("npm", ["run", "build"], { env: { ...process.env, VITE_SUPABASE_URL: SUPABASE_URL, VITE_SUPABASE_ANON_KEY: anon }, why: "build failed." });
const js = readdirSync("dist/assets").filter((f) => f.endsWith(".js")).map((f) => readFileSync(`dist/assets/${f}`, "utf8")).join("");
if (!js.includes(SUPABASE_REF)) die("the build does not contain the production Supabase address; it would show the demo. Not deployed.");

// ---------------------------------------------------------------- 5. migrations
step(5, "Database migrations");
const newMigrations = base
  ? tryOut(`git diff --name-only --diff-filter=A ${base} HEAD -- supabase/migrations`).split(/\r?\n/).filter(Boolean)
  : null;
if (flag("--skip-db")) console.log("--skip-db: migrations not applied here" + (newMigrations?.length ? " (new: " + newMigrations.join(", ") + ")" : "") + ". They must already be in production.");
else if (newMigrations && newMigrations.length === 0) console.log("No new migrations since the live commit.");
else {
  console.log(newMigrations ? "New migrations:\n  " + newMigrations.join("\n  ") : "Can't tell which migrations are new; supabase db push will apply any missing ones.");
  if (DRY) console.log("(dry run: not applied)");
  else {
    const url = process.env.SUPABASE_DB_URL ||
      await askHidden("Supabase DB connection string (Supabase > Connect > Session pooler URI with password; hidden): ");
    if (!/^postgres(ql)?:\/\//.test(url)) die("that is not a postgresql:// connection string.");
    // On Windows `supabase` is a .cmd shim that can't be started without a shell (which would mangle the password).
    const exe = [
      `${process.env.APPDATA}/npm/node_modules/supabase/dist/supabase.js`,
      "node_modules/supabase/dist/supabase.js",
      `${process.env.APPDATA}/npm/node_modules/supabase/bin/supabase.exe`,
      "node_modules/supabase/bin/supabase.exe"
    ].find((p) => existsSync(p));
    if (win && !exe) die("Supabase CLI not found. Install it once:  npm install -g supabase");
    sh("node", ["scripts/migrate.mjs"], { env: { ...process.env, SUPABASE_DB_URL: url, ...(exe ? { SUPABASE_BIN: exe } : {}) }, why: "migrations failed (production Worker unchanged)." });
  }
}

// ---------------------------------------------------------------- 6. deploy
step(6, DRY ? "Deploy (dry run: bundle only, nothing uploaded)" : "Deploy frontend + API to Cloudflare");
const cfg = readFileSync("cloudflare/wrangler.jsonc", "utf8");
const deployCfg = cfg.replace(/("binding":\s*"HYPERDRIVE",\s*"id":\s*")[0-9a-f]{32}(")/, `$1${HYPERDRIVE_ID}$2`);
if (deployCfg === cfg) die('cloudflare/wrangler.jsonc has no hyperdrive binding "HYPERDRIVE" to fill in.');
writeFileSync("cloudflare/wrangler.deploy.jsonc", deployCfg);
const cfEnv = { ...process.env, CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT };
if (!DRY && spawnSync("npx", ["wrangler", "whoami"], { cwd: "cloudflare", shell: win, env: cfEnv, stdio: "ignore" }).status !== 0) {
  console.log("Cloudflare login needed: a browser opens; log in as the SecondMedic account and click Allow.");
  sh("npx", ["wrangler", "login"], { cwd: "cloudflare", env: cfEnv });
}
// Someone else (another agent, SHIP.bat) may have deployed during the checks: look again right before uploading.
if (!DRY && live) {
  let now = "";
  try { now = (await (await fetch(`${APP_URL}/api/version`)).text()).trim(); } catch { /* keep going: checked in step 2 */ }
  if (now && now !== live && !flag("--force") && !(/^[0-9a-f]{40}$/.test(now) && tryOut(`git cat-file -t ${now}`) && isAncestor(now))) {
    die(`the live site changed to ${now.slice(0, 7)} while checking (another deploy). Run git pull --rebase origin main and deploy again.`);
  }
}
sh("npx", ["wrangler", "deploy", "--config", "wrangler.deploy.jsonc",
  "--var", `BUILD_SHA:${sha}`, "--var", `SUPABASE_URL:${SUPABASE_URL}`, "--var", `APP_URL:${APP_URL}`,
  ...(DRY ? ["--dry-run", "--outdir", ".wrangler/dry-run"] : [])], { cwd: "cloudflare", env: cfEnv, why: "wrangler deploy failed." });

if (DRY) { console.log(`\nDRY RUN OK in ${secs()}: checks, build and bundle passed for ${sha.slice(0, 7)}. Nothing was deployed.`); process.exit(0); }

// ---------------------------------------------------------------- 7. smoke + 8. tag
step(7, "Live smoke test");
const smoke = spawnSync("node", ["scripts/smoke.mjs", APP_URL, sha], { stdio: "inherit" });
if (smoke.status !== 0) {
  console.error(`\nDeployed, but the smoke test FAILED. Roll back: GitHub > Actions > ship > Run workflow, ref = last deploy-* tag, tick skip_db.`);
  process.exit(1);
}
const tag = "deploy-" + new Date().toISOString().replace(/\D/g, "").slice(0, 12);
tryOut(`git tag ${tag} ${sha}`);
if (flag("--push")) {
  step(8, "Push to GitHub");
  sh("git", ["push", "origin", "HEAD:main"], { why: "push failed (the deploy itself is live). Run: git pull --rebase origin main, then push." });
  tryOut(`git push origin ${tag}`);
}
console.log(`\nLIVE in ${secs()}: ${APP_URL} serves ${sha.slice(0, 7)} (tag ${tag}).`);
if (!flag("--push")) console.log("Not pushed to GitHub yet. Push it (SHIP.bat, or: git push origin HEAD:main) before anyone else ships, or their ship removes this change.");
