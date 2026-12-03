// Keep migration errors fatal. Recover only a saturated session pool, once, then retry the same migration command.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function pushMigrations(push, recover, pause) {
  let result = push();
  if (result.status !== 0 && /EMAXCONNSESSION/.test((result.stdout || '') + (result.stderr || ''))) {
    recover();
    await pause(10000);
    result = push();
  }
  return result.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const url = process.env.SUPABASE_DB_URL;
  if (!url) { console.error('SUPABASE_DB_URL is required.'); process.exit(1); }
  const push = () => {
    // SUPABASE_BIN: the CLI's real executable on Windows (deploy-fast.mjs), where `supabase` is only a .cmd shim.
    // A .js entry must be run through node; spawnSync cannot execute it directly on Windows.
    const bin = process.env.SUPABASE_BIN || 'supabase';
    const [cmd, args] = bin.endsWith('.js')
      ? [process.execPath, [bin, 'db', 'push', '--db-url', url, '--include-all', '--yes']]
      : [bin, ['db', 'push', '--db-url', url, '--include-all', '--yes']];
    const r = spawnSync(cmd, args, { encoding: 'utf8' });
    for (const output of [r.stdout, r.stderr]) if (output) process.stdout.write(output.split(url).join('[database connection]'));
    if (r.error) console.error('Could not run the Supabase migration command.');
    return r;
  };
  const recover = () => {
    console.log('Session pool is full. Recovering only the HHCS Hyperdrive pool before one migration retry.');
    const r = spawnSync(process.execPath, ['scripts/hyperdrive.mjs', '--release-connections'], { stdio: 'inherit' });
    if (r.status !== 0) throw new Error('HHCS pool recovery failed; migrations and deployment remain stopped.');
  };
  try {
    process.exitCode = await pushMigrations(push, recover, (ms) => new Promise((done) => setTimeout(done, ms)));
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
