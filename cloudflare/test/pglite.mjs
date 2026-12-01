import { PGlite } from '@electric-sql/pglite';
import { STANDALONE_ROLES } from '../../src/demo/pg-roles.js';

// Build the same standalone database for every test before applying migrations.
export async function createTestDb() {
  const db = await PGlite.create();
  try {
    await db.exec(STANDALONE_ROLES);
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}
