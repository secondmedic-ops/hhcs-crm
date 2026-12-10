// FAST DEPLOY from this computer, without waiting for GitHub Actions (about 1-2 minutes instead of ~10).
//   node scripts/deploy-fast.mjs "what changed" [--full] [--push] [--dry-run] [--force]   (or double-click DEPLOY-FAST.bat)
//
// What it does, in order (stops at the first failure; nothing in production changes before step 6):
//  1. commits your changes (with the Shipped-With trailer, so a later push passes the pipeline guard)
//  2. safety: the live site must be running a commit you already have, so you never roll back someone else's deploy
//  3. quick checks: lint, frontend API calls vs the Worker, both typechecks (the unit tests + rehearsal run here too
//     with --full, or when the previous background check failed)
//  4. production build with the real Supabase settings (refuses a build that would show the in-browser demo)
//  5. new migrations since the live commit -> production Supabase (asks for the DB connection string, hidden;
//     --skip-db skips this step when the migrations were already applied another way, e.g. the Supabase connector)
//  6. wrangler deploy (frontend + API, one Worker; existing Worker secrets stay)  7. live smoke test  8. local deploy-* tag
//  9. with --push: screens/styles/docs-only changes are pushed at once; anything else starts scripts/verify-and-push.mjs
//     in the background (unit tests + rehearsal on a clean copy, ~3-5 min), which pushes ONLY if they pass
//
// It does NOT push to GitHub unless you add --push. Until it is pushed, the next SHIP.bat / AI Studio push from anyone
// deploys main without your change. Skipped compared with the pipeline: the deployments row (SHIP.bat for the whole thing).
import { execSync, spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const APP_URL = "https://hhcs-caredesk.secondmedichost.workers.dev";
const SUPABASE_URL = "https://eilshdpbnhcohroujaui.supabase.co";
const SUPABASE_REF = "eilshdpbnhcohroujaui";
const REPO = "secondmedic-ops/hhcs-crm";
// The Cloudflare account that owns Worker hhcs-caredesk: account_id in cloudflare/wrangler.jsonc (scripts/cf-account.mjs)
const { CF_ACCOUNT, loginReaches } = await import("./cf-account.mjs");
const HYPERDRIVE_ID = process.env.HYPERDRIVE_ID || "bebdce35f60349119639992cd5120fb6"; // config hhcs-caredesk-db

// Windows: started from "c:\..." (lowercase drive, as AI agents' shells often do), Vitest loads itself twice and
// EVERY test file fails with "Vitest failed to find the current suite". Children inherit an upper-case drive.
if (/^[a-z]:/.test(process.cwd())) process.chdir(process.cwd()[0].toUpperCase() + process.cwd().slice(1));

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
/** Folder shared by all worktrees of this repo where the background test check keeps its status and logs. */
function verifyDir() {
  const d = join(resolve(out("git rev-parse --git-common-dir")), "caredesk-verify");
  mkdirSync(d, { recursive: true });
  return d;
}
/** The last background check: { sha, status: running | pushed | failed | push-failed, reason, log } or null. */
function readLastCheck() {
  try {
    // PowerShell writes UTF-16: read either, so a hand-edited file can't silently hide a failed check.
    const b = readFileSync(join(verifyDir(), "last.json"));
    const text = b[0] === 0xff && b[1] === 0xfe ? b.toString("utf16le") : b.toString("utf8");
    return JSON.parse(text.replace(/^﻿/, ""));
  } catch { return null; }
}
/** Frontend files (src/...) the unit tests depend on: named in a test file's text (import or readFileSync), plus
 *  everything those import. A change to any other src/ file can't change a unit test or rehearsal result. */
function testReachableFrontend() {
  const reached = new Set();
  const listFiles = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === "node_modules" ? [] : listFiles(join(d, e.name))) : [join(d, e.name).replace(/\\/g, "/")]);
  const srcFiles = existsSync("src") ? listFiles("src") : [];
  const byName = new Map();
  for (const f of srcFiles) { const n = f.split("/").pop(); byName.set(n, [...(byName.get(n) || []), f]); }
  const testText = listFiles("cloudflare/test").map((f) => { try { return readFileSync(f, "utf8"); } catch { return ""; } }).join("\n");
  const queue = [];
  const add = (f) => { if (!reached.has(f)) { reached.add(f); queue.push(f); } };
  for (const [name, files] of byName) if (testText.includes(name)) files.forEach(add);
  const IMPORT = /(?:from\s*|import\s*\(?\s*|require\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
  while (queue.length) {
    const f = queue.pop();
    let text = "";
    try { text = readFileSync(f, "utf8"); } catch { continue; }
    for (const m of text.matchAll(IMPORT)) {
      const p = join(f, "..", m[1]).replace(/\\/g, "/");
      const hit = [p, ...[".js", ".jsx", ".ts", ".tsx", ".mjs"].map((e) => p + e), ...["/index.js", "/index.jsx", "/index.ts"].map((e) => p + e)]
        .find((c) => srcFiles.includes(c));
      if (hit) add(hit);
    }
  }
  return reached;
}
/** Supabase anon key for the build: env, else the GitHub variable (with the default gh login, then secondmedic-ops). */
function anonKey() {
  if (process.env.VITE_SUPABASE_ANON_KEY) return process.env.VITE_SUPABASE_ANON_KEY;
  const get = `gh variable get VITE_SUPABASE_ANON_KEY --repo ${REPO}`;
  const k = tryOut(get);
  if (k) return k;
  const token = tryOut("gh auth token --user secondmedic-ops");
  if (!token) return "";
  try { return out(get, { env: { ...process.env, GH_TOKEN: token } }); } catch { return ""; }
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
// The build and tests use what is installed, not what package-lock.json says: a folder whose node_modules predates a
// package upgrade would put the old packages back on the live site (e.g. a library a security fix moved up a major
// version). npm records what it installed in node_modules/.package-lock.json; stop when that differs from the lockfile.
function stalePackages(dir) {
  let want, have;
  try { want = JSON.parse(readFileSync(`${dir}/package-lock.json`, "utf8")).packages || {}; } catch { return []; }
  try { have = JSON.parse(readFileSync(`${dir}/node_modules/.package-lock.json`, "utf8")).packages || {}; }
  catch { return ["(npm's record of the installed packages is missing)"]; }
  const stale = [];
  for (const [path, p] of Object.entries(want)) {
    if (!path.startsWith("node_modules/")) continue;
    const got = have[path];   // optional packages for other platforms are never installed
    if (got ? got.version !== p.version : !(p.optional || p.devOptional)) stale.push(`${path.slice(13)} ${got?.version || "missing"} (lockfile: ${p.version})`);
  }
  return stale;
}
for (const [dir, label] of [[".", "frontend"], ["cloudflare", "Worker"]]) {
  if (!existsSync(`${dir}/node_modules`)) { console.log(`Installing ${label} packages (first run only) ...`); sh("npm", ["ci", "--no-audit", "--no-fund"], { cwd: dir }); continue; }
  const stale = stalePackages(dir);
  if (!stale.length) continue;
  const nm = resolve(dir, "node_modules");
  die(`the installed ${label} packages differ from package-lock.json: ${stale.slice(0, 3).join(", ")}${stale.length > 3 ? ` and ${stale.length - 3} more` : ""}.\n` +
    "  Building now would put the old packages on the live site. Reinstall them from the lockfile, then deploy again:\n" +
    (lstatSync(nm).isSymbolicLink() ? `  cmd /c rmdir "${nm}"   (it links to another folder's packages; this removes only the link)\n` : "") +
    `  npm ci   (in ${resolve(dir)})`);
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
  // Other AI sessions share this folder: show everything that went in, so swept-in work is noticed.
  console.log(out("git show --stat --format= HEAD"));
} else console.log("Nothing new to commit; deploying " + out('git log -1 --format="%h %s"'));
const sha = out("git rev-parse HEAD");

// One deploy at a time on this computer (several AI sessions deploy): wait for the other one (a lock older than
// 15 min is left over from a crashed run and is taken over). Released when this script ends, however it ends.
if (!DRY) {
  const lockDir = join(verifyDir(), "deploy-lock");
  for (let waited = 0; ; waited += 5) {
    try { mkdirSync(lockDir); break; } catch {
      let age = 0;
      try { age = Date.now() - statSync(lockDir).mtimeMs; } catch { continue; }
      if (age > 15 * 60e3) { rmSync(lockDir, { recursive: true, force: true }); continue; }
      if (waited === 0) console.log("Another deploy is running on this computer; waiting for it to finish ...");
      if (waited > 15 * 60) die("waited 15 minutes for the other deploy.");
      await new Promise((r) => setTimeout(r, 5e3));
    }
  }
  process.on("exit", () => { try { rmSync(lockDir, { recursive: true, force: true }); } catch {} });
}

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
  const pending = readLastCheck();
  if (pending?.sha === live && pending.status === "running") {
    console.error("It was deployed a few minutes ago and its background test check has not pushed it to GitHub yet.");
    console.error(`Wait until it does (${join(verifyDir(), "last.json")} shows "pushed"), then: git pull --rebase origin main`);
  } else if (pending?.sha === live && /failed/.test(pending.status)) {
    console.error(`Its background check ${pending.status} (${pending.reason || ""}), so it is not on GitHub. Bring it in with: git rebase ${live.slice(0, 7)}`);
  }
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
// The unit tests + rehearsal (what GitHub runs, ship.yml 3b/3c) take ~5 min here, so they normally run AFTER the
// deploy, in the background (scripts/verify-and-push.mjs), which pushes to GitHub only if they pass: the deploy stays
// 1-2 min and GitHub never gets a failing commit. Screens, styles and docs need no tests (no test reads them).
// They run here, before deploying, with --full or when the previous background check failed (until it passes).
const changed = base ? tryOut(`git diff --name-only ${base} HEAD`).split(/\r?\n/).filter(Boolean) : null;
const SAFE = /^(src\/pages\/|src\/[^/]+\.css$|docs\/|public\/|e2e\/|\.playwright-mcp\/|[^/]+\.(md|bat|pdf|png|jpe?g|html)$|\.claude\/)/;
// Any other frontend file is safe too when no unit test reaches it (imports, or its file name in a test's text).
const testReached = testReachableFrontend();
const safeFile = (f) => !testReached.has(f) && (SAFE.test(f) || f.startsWith("src/"));
const needTests = !changed || changed.some((f) => !safeFile(f));
if (changed && !needTests) console.log("Only screens / frontend files no unit test reads changed: no unit tests or rehearsal needed.");
const touches = (re) => !changed || changed.some((f) => re.test(f));
const lastCheck = readLastCheck();
const testsFirst = flag("--full") || (needTests && /failed/.test(lastCheck?.status || ""));
if (testsFirst && !flag("--full")) {
  console.log(`The last background check (${lastCheck.sha.slice(0, 7)}) ${lastCheck.status}: ${lastCheck.reason || ""}\n  Log: ${lastCheck.log}\n  So this deploy runs the unit tests and rehearsal first.`);
}
step(3, testsFirst ? "Checks (full: lint, API contract, typechecks, unit tests, rehearsal)" : "Quick checks (lint, API contract, typechecks)" + (needTests ? "; unit tests + rehearsal run in the background after the deploy" : ""));
sh("node", ["scripts/lint.mjs"], { env: { ...process.env, BEFORE_SHA: base || "HEAD~1" } });
sh("node", ["scripts/check-api.mjs"]);
// Both typechecks at once (each ~20-40 s); one is skipped when nothing it reads changed.
const typechecks = [];
if (touches(/^(cloudflare\/|supabase\/|package|tsconfig)/)) typechecks.push(["cloudflare", "Worker typecheck failed."]);
else console.log("Worker typecheck skipped: nothing in cloudflare/ changed.");
if (touches(/^(src\/|cloudflare\/src\/|package|tsconfig|vite|index\.html)/)) typechecks.push([".", "frontend typecheck failed."]);
else console.log("Frontend typecheck skipped: nothing in src/ changed.");
const tcResults = await Promise.all(typechecks.map(([cwd, why]) => new Promise((res) => {
  const p = spawn("npx", ["tsc", "--noEmit", "-p", "."], { cwd, shell: win });
  let text = "";
  p.stdout.on("data", (d) => (text += d)); p.stderr.on("data", (d) => (text += d));
  p.on("close", (code) => res({ code, text, why }));
})));
for (const r of tcResults) if (r.code !== 0) { console.error(r.text); die(r.why); }
if (testsFirst) {
  // Two vitest runs at once on this PC break each other ("failed to find the current suite" in every file):
  // wait while a background check (verify-and-push) holds its lock.
  const vlock = join(verifyDir(), "lock");
  for (let waited = 0; existsSync(vlock) && Date.now() - statSync(vlock).mtimeMs < 30 * 60e3; waited += 10) {
    if (waited === 0) console.log("A background test check is running; waiting for it before running the tests ...");
    await new Promise((r) => setTimeout(r, 10e3));
  }
  // A start-up crash is not a test result: run that step once more. A real failing test is never retried.
  const CRASH = /Vitest failed to find the current suite|Worker exited unexpectedly|exit code 2147483651|fetch failed|EADDRINUSE|EPERM/i;
  const REAL = /AssertionError|PostgresError|error: .* does not exist|\bFAIL\b.*>/;
  const runStep = (args, why) => {
    for (let attempt = 1; ; attempt++) {
      const r = spawnSync("npm", args, { cwd: "cloudflare", shell: win, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
      const text = `${r.stdout || ""}${r.stderr || ""}`;
      process.stdout.write(text.split("\n").filter((l) => !/^\s+✓/.test(l)).slice(-60).join("\n") + "\n");
      if (r.status === 0) return;
      const plain = text.replace(/\x1b\[[0-9;]*m/g, "");
      if (attempt === 1 && CRASH.test(plain) && !REAL.test(plain)) { console.log(`${why} looked like a crash, not a test failure: running it once more.`); continue; }
      die(why);
    }
  };
  runStep(["test"], "unit tests failed.");
  runStep(["run", "rehearse"], "rehearsal failed.");
  // Clear the earlier failure: without this every later deploy (every AI) kept running the full ~8 min tests.
  if (!DRY) writeFileSync(join(verifyDir(), "last.json"), JSON.stringify({ sha, tag: null, status: "passed", at: new Date().toISOString(), log: null, reason: "full tests passed during deploy-fast" }, null, 2));
}

// ---------------------------------------------------------------- 4. build
step(4, "Production build");
const anon = anonKey();
if (!anon) die(`could not read the Supabase anon key (gh variable get VITE_SUPABASE_ANON_KEY --repo ${REPO}). Log in with: gh auth login (as secondmedic-ops), or set VITE_SUPABASE_ANON_KEY`);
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
    if (!process.env.SUPABASE_DB_URL && !process.stdin.isTTY) {
      die("new migrations, but no SUPABASE_DB_URL and no terminal to ask for it (an AI agent's shell).\n" +
        "  Either set SUPABASE_DB_URL (Supabase > Connect > Session pooler URI) and run again, or apply each new migration\n" +
        "  with the Supabase connector (apply_migration, name = file name without the timestamp) and run again with --skip-db.");
    }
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
// Only ever deploy into the pinned account: the login must reach it, else log in again and check once more.
if (!DRY && !(await loginReaches(cfEnv))) {
  console.log(`Cloudflare login needed for account ${CF_ACCOUNT}: a browser opens; log in as delvin.nadar@secondmedic.com (SecondMedic) and click Allow.`);
  sh("npx", ["wrangler", "login"], { cwd: "cloudflare", env: cfEnv });
  if (!(await loginReaches(cfEnv))) die(`the Cloudflare login cannot reach account ${CF_ACCOUNT} (account_id in cloudflare/wrangler.jsonc). Nothing was deployed. Log in with the SecondMedic login: cd cloudflare, npx wrangler logout, npx wrangler login.`);
}
console.log(`Cloudflare account: ${CF_ACCOUNT} (checked)`);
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
let background = false;
if (flag("--push") && needTests && !testsFirst) {
  step(8, "Push to GitHub after the tests (background)");
  const logFd = openSync(join(verifyDir(), `${sha.slice(0, 12)}.log`), "a");
  spawn(process.execPath, ["scripts/verify-and-push.mjs", sha, tag], { detached: true, windowsHide: true, stdio: ["ignore", logFd, logFd] }).unref();
  background = true;
} else if (flag("--push")) {
  step(8, "Push to GitHub");
  // always as secondmedic-ops, whatever GitHub account this PC uses by default (scripts/gh-owner.mjs)
  const { ownerGitEnv } = await import("./gh-owner.mjs");
  const gitEnv = ownerGitEnv();
  sh("git", ["push", "origin", "HEAD:main"], { env: gitEnv, why: "push failed (the deploy itself is live). Check that gh has the secondmedic-ops login (gh auth status), git pull --rebase origin main, then deploy again." });
  spawnSync("git", ["push", "origin", tag], { env: gitEnv, stdio: "ignore" });
}
console.log(`\nLIVE in ${secs()}: ${APP_URL} serves ${sha.slice(0, 7)} (tag ${tag}).`);
if (background) {
  console.log(`Unit tests + rehearsal now run in the background (~5 min) on a clean copy of ${sha.slice(0, 7)}; it is pushed to GitHub main only if they pass.`);
  console.log(`No need to wait. Result: ${join(verifyDir(), "last.json")} (the next deploy also reports it).`);
}
if (!flag("--push")) console.log("Not pushed to GitHub yet. Push it (SHIP.bat, or: git push origin HEAD:main) before anyone else ships, or their ship removes this change.");
