// THE Cloudflare account CareDesk deploys to: "account_id" in cloudflare/wrangler.jsonc, the only place it is written.
// Every path that changes the live Worker checks it here, so nothing ever lands in another account:
//   deploy-fast.mjs, push-setup.mjs  the wrangler login must reach this account (checkLogin) before anything is uploaded
//   hyperdrive.mjs (GitHub step 5)   the GitHub secret CLOUDFLARE_ACCOUNT_ID must be this account (assertAccount)
//   cloudflare-token.mjs             refuses to save a token for another account
//   lint.mjs                         wrangler.jsonc must keep account_id
//   a bare `npx wrangler deploy` in cloudflare/ uses account_id from wrangler.jsonc
// Moving to another account: change account_id in wrangler.jsonc (and the Hyperdrive id in deploy-fast.mjs), nothing else.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cfg = readFileSync(join(root, "cloudflare", "wrangler.jsonc"), "utf8");
const m = cfg.match(/^\s*"account_id"\s*:\s*"([0-9a-f]{32})"/m);
if (!m) throw new Error('cloudflare/wrangler.jsonc has no "account_id" (32 hex): the deploy account must be pinned there.');

export const CF_ACCOUNT = m[1];
export const WORKER = "hhcs-caredesk";

/** Stops when an account id (env / GitHub secret / pasted) is not the pinned one. */
export function assertAccount(id, where = "CLOUDFLARE_ACCOUNT_ID") {
  if (String(id || "").trim().toLowerCase() === CF_ACCOUNT) return;
  console.error(`\nWrong Cloudflare account: ${where} is ${id ? String(id).slice(0, 8) + "…" : "(empty)"}, but CareDesk deploys only to ${CF_ACCOUNT} `
    + `(account_id in cloudflare/wrangler.jsonc). Nothing was changed.`);
  process.exit(1);
}

/** True when the current wrangler login (or CLOUDFLARE_API_TOKEN) can reach the pinned account. */
export async function loginReaches(env = process.env) {
  const win = process.platform === "win32";
  const r = spawnSync("npx", ["wrangler", "whoami"], { cwd: join(root, "cloudflare"), shell: win, env, encoding: "utf8" });
  if (r.status === 0 && (r.stdout || "").includes(CF_ACCOUNT)) return true;
  // an account-scoped API token cannot list memberships: ask the account itself
  if (env.CLOUDFLARE_API_TOKEN) {
    try {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/workers/scripts`, { headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` } });
      return res.ok;
    } catch { return false; }
  }
  return false;
}
