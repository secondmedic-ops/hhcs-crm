import { PGlite } from '@electric-sql/pglite';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { STANDALONE_ROLES } from '../../src/demo/pg-roles.js';

const MIGRATIONS = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

/** The auto-dialer works 08:00-20:00 IST only. Tests of its other rules run this so they pass at any hour of the day. */
export const CALLBACKS_ALWAYS_OPEN = 'create or replace function public.callback_open_at(p_at timestamptz) returns timestamptz language sql stable as $$ select p_at $$';

/** Every migration as the tests read it: file name order, raw text. */
export function migrationTexts() {
  return readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort().map((f) => readFileSync(join(MIGRATIONS, f), 'utf8'));
}

// Build the same standalone database for every test before applying migrations.
export async function createRawTestDb() {
  const db = await PGlite.create();
  try {
    await db.exec(STANDALONE_ROLES);
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}

// Speed-up, same result: test/snapshot-setup.mjs builds the fully migrated database ONCE per test run. A test that
// then applies every migration in order (what almost every database test does first) gets that copy instead of
// rebuilding it (~1 s instead of ~8 s). The moment a test does anything else first (a subset of the migrations,
// extra setup, a query), it gets a real database with exactly the migrations it applied so far, built from scratch.
export async function createTestDb() {
  const file = process.env.CAREDESK_PGLITE_SNAPSHOT;
  if (!file || !existsSync(file)) return createRawTestDb();
  const texts = migrationTexts();
  let inner = await PGlite.create({ loadDataDir: new Blob([readFileSync(file)]) });
  let applied = 0; // migrations the test has applied "for free" so far
  let real = false; // inner holds exactly what the test asked for
  const leave = async () => {
    if (real) return;
    real = true;
    if (applied === texts.length) return; // the snapshot IS the fully migrated database
    await inner.close();
    inner = await createRawTestDb();
    for (let i = 0; i < applied; i++) await inner.exec(texts[i]);
  };
  return new Proxy({}, {
    get(_, prop) {
      if (prop === 'then') return undefined; // not a thenable
      if (prop === 'exec') {
        return async (sql, opts) => {
          if (!real && applied < texts.length && sql === texts[applied]) {
            applied++;
            if (applied === texts.length) real = true;
            return [];
          }
          await leave();
          return inner.exec(sql, opts);
        };
      }
      if (prop === 'close') return () => inner.close();
      const v = inner[prop];
      if (typeof v !== 'function') return v;
      if (real) return v.bind(inner);
      return async (...args) => { await leave(); return inner[prop](...args); };
    },
  });
}
