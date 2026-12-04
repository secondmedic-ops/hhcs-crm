// Vitest global setup: build the fully migrated test database once per run and save it to a temp file, so each
// database test loads it in about a second instead of applying every migration again (see createTestDb in pglite.mjs).
// Built fresh every run (never reused between runs), so seed data and timestamps match a newly built database.
// If a migration fails here, no snapshot is made and each test builds its own database and reports the real error.
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRawTestDb, migrationTexts } from './pglite.mjs';

export default async function setup() {
  const file = join(tmpdir(), `caredesk-pglite-${process.pid}-${Date.now()}.tar.gz`);
  try {
    const db = await createRawTestDb();
    try {
      for (const sql of migrationTexts()) await db.exec(sql);
      const blob = await db.dumpDataDir('gzip');
      writeFileSync(file, Buffer.from(await blob.arrayBuffer()));
      process.env.CAREDESK_PGLITE_SNAPSHOT = file;
    } finally {
      await db.close();
    }
  } catch (e) {
    console.warn('Test database snapshot not built (each test builds its own): ' + (e?.message || e));
  }
  return () => { try { rmSync(file, { force: true }); } catch {} };
}
