// Background half of deploy-fast: after a fast deploy, run the full unit tests + rehearsal (what the GitHub pipeline
// runs) on a clean copy of exactly the deployed commit, and push it to GitHub main ONLY if they pass. So the deploy
// itself takes 1-2 minutes and GitHub never receives a commit that fails its tests.
//   node scripts/verify-and-push.mjs <sha> [tag]      (deploy-fast starts it detached; you don't run it by hand)
// Status: <git common dir>/caredesk-verify/last.json (+ <sha>.log). deploy-fast reads it: after a failure the next
// deploy runs the tests first, and nothing is pushed until they pass.
import { spawn, spawnSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [sha, tag] = process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(sha || "")) { console.error("usage: verify-and-push.mjs <40-char sha> [tag]"); process.exit(2); }
const out = (c, cwd) => execSync(c, { encoding: "utf8", cwd, stdio: ["ignore", "pipe", "pipe"] }).trim();
// Upper-case drive letter: from "c:\..." Vitest fails every file with "failed to find the current suite".
const upperDrive = (p) => p.replace(/^[a-z]:/, (d) => d.toUpperCase());
process.chdir(upperDrive(process.cwd()));
const repo = process.cwd();
const dir = verifyDir();
const logFile = join(dir, `${sha.slice(0, 12)}.log`);
const log = (m) => appendFileSync(logFile, `[${new Date().toISOString().slice(11, 19)}] ${m}\n`);
const status = (s, extra = {}) => writeFileSync(join(dir, "last.json"),
  JSON.stringify({ sha, tag: tag || null, status: s, at: new Date().toISOString(), log: logFile, ...extra }, null, 2));

function verifyDir(cwd = process.cwd()) {
  const common = resolve(cwd, execSync("git rev-parse --git-common-dir", { encoding: "utf8", cwd }).trim());
  const d = join(common, "caredesk-verify");
  mkdirSync(d, { recursive: true });
  return d;
}

// One verification at a time (the rehearsal uses fixed ports). A lock older than 30 min is left over: take it.
const lock = join(dir, "lock");
for (let waited = 0; ; waited += 10) {
  try { mkdirSync(lock); break; } catch {
    if (Date.now() - statSync(lock).mtimeMs > 30 * 60e3) { rmSync(lock, { recursive: true, force: true }); continue; }
    if (waited === 0) log("Another check is running; waiting for it.");
    await new Promise((r) => setTimeout(r, 10e3));
  }
}
status("running");
log(`Checking ${sha.slice(0, 7)}: unit tests + rehearsal on a clean copy, then push to GitHub main if they pass.`);

const work = join(upperDrive(tmpdir()),`caredesk-verify-${sha.slice(0, 7)}-${Date.now()}`);
const links = [];
let ok = false;
let reason = "";
try {
  out(`git worktree add --detach "${work}" ${sha}`, repo);
  // Reuse the installed packages instead of installing again (junctions: no admin rights needed on Windows).
  for (const sub of [".", "cloudflare"]) {
    const src = join(repo, sub, "node_modules");
    const dst = join(work, sub, "node_modules");
    if (existsSync(src) && !existsSync(dst)) { symlinkSync(src, dst, "junction"); links.push(dst); }
  }
  const run = (name, cmd, args) => new Promise((res) => {
    const p = spawn(cmd, args, { cwd: join(work, "cloudflare"), shell: process.platform === "win32", windowsHide: true,
      env: { ...process.env, CI: "true", FORCE_COLOR: "0" } });
    let text = "";
    p.stdout.on("data", (d) => (text += d));
    p.stderr.on("data", (d) => (text += d));
    p.on("close", (code) => { log(`--- ${name}: exit ${code} ---\n${text.split("\n").filter((l) => !/^\s+✓/.test(l)).slice(-80).join("\n")}`); res({ code, text }); });
  });
  // A crash is not a test result: running both at once on a busy PC sometimes kills a vitest worker
  // ("Worker exited unexpectedly", exit 2147483651) or the rehearsal's local Worker ("fetch failed").
  // Such a step is run once more on its own; a real failing test (assertion, SQL error) is never retried.
  const CRASH = /Worker exited unexpectedly|Vitest failed to find the current suite|exit code 2147483651|fetch failed|ECONNREFUSED|ECONNRESET|EADDRINUSE|EPERM|out of memory|Zone Allocation failed/i;
  const REAL = /AssertionError|expected .* to |PostgresError|error: .* does not exist|\bFAIL\b.*>/;
  const crashed = (r) => { const t = r.text.replace(/\x1b\[[0-9;]*m/g, ""); return r.code !== 0 && CRASH.test(t) && !REAL.test(t); };
  const steps = [["unit tests", "npx", ["vitest", "run"]], ["rehearsal", "node", ["test/rehearse.mjs", "--pglite"]]];
  const t0 = Date.now();
  const results = await Promise.all(steps.map((s) => run(...s)));
  for (let i = 0; i < steps.length; i++) {
    if (crashed(results[i])) { log(`${steps[i][0]} crashed (not a test failure); running it again on its own.`); results[i] = await run(...steps[i]); }
  }
  const [tests, rehearsal] = results.map((r) => r.code);
  log(`Checks took ${Math.round((Date.now() - t0) / 1000)} s.`);
  if (tests !== 0 || rehearsal !== 0) reason = [tests !== 0 && "unit tests failed", rehearsal !== 0 && "rehearsal failed"].filter(Boolean).join(", ");
  else ok = true;
} catch (e) {
  reason = "could not run the checks: " + (e?.stderr || e?.message || e);
} finally {
  for (const l of links) { try { unlinkSync(l); } catch {} } // remove the links first, never what they point to
  spawnSync("git", ["worktree", "remove", "--force", work], { cwd: repo });
  spawnSync("git", ["worktree", "prune"], { cwd: repo });
}

if (!ok) {
  log(`NOT PUSHED: ${reason}. The deploy is live; fix the problem and deploy again (the next deploy runs the tests first).`);
  status("failed", { reason });
} else {
  // always as secondmedic-ops, whatever GitHub account this PC uses by default (scripts/gh-owner.mjs)
  const { ownerGitEnv } = await import("./gh-owner.mjs");
  const gitEnv = ownerGitEnv();
  const push = spawnSync("git", ["push", "origin", `${sha}:refs/heads/main`], { cwd: repo, encoding: "utf8", env: gitEnv });
  if (push.status === 0) {
    if (tag) spawnSync("git", ["push", "origin", tag], { cwd: repo, env: gitEnv });
    log(`Passed and pushed ${sha.slice(0, 7)} to GitHub main.`);
    status("pushed");
  } else {
    reason = /403|denied|Authentication failed/i.test(push.stderr || "")
      ? "GitHub refused the account (needs the secondmedic-ops login in gh: gh auth login), then deploy again"
      : "push rejected (GitHub main has commits this one doesn't): git pull --rebase origin main, then deploy again";
    log(`Tests passed but NOT PUSHED: ${reason}\n${push.stderr}`);
    status("push-failed", { reason });
  }
}
rmSync(lock, { recursive: true, force: true });
