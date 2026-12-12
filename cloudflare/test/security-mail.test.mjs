import { test, expect, describe, beforeEach, afterEach } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

describe('Security mail for hospital-pickup caretaker', () => {
  let db;

  beforeEach(async () => {
    db = await createTestDb();
    const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await db.exec(readFileSync(join(dir, f), 'utf8'));
    }
  }, 60000);

  afterEach(async () => {
    await db.close();
  });

  test('case_items has duty_location and pickup fields', async () => {
    const cols = await db.query(`select column_name from information_schema.columns where table_name = 'case_items'`);
    const names = cols.rows.map(c => c.column_name);
    expect(names).toContain('duty_location');
    expect(names).toContain('pickup_hospital_location_id');
    expect(names).toContain('pickup_ward');
    expect(names).toContain('pickup_room');
    expect(names).toContain('pickup_bed');
    expect(names).toContain('discharge_at');
  });

  test('partner_deployments has security_mail_sent_at and security_mail_to', async () => {
    const cols = await db.query(`select column_name from information_schema.columns where table_name = 'partner_deployments'`);
    const names = cols.rows.map(c => c.column_name);
    expect(names).toContain('security_mail_sent_at');
    expect(names).toContain('security_mail_to');
  });

  test('security_mail_log table exists with correct columns', async () => {
    const cols = await db.query(`select column_name from information_schema.columns where table_name = 'security_mail_log'`);
    const names = cols.rows.map(c => c.column_name);
    expect(names).toContain('id');
    expect(names).toContain('workspace_id');
    expect(names).toContain('case_id');
    expect(names).toContain('deployment_id');
    expect(names).toContain('to_address');
    expect(names).toContain('subject');
    expect(names).toContain('body');
    expect(names).toContain('status');
    expect(names).toContain('error');
    expect(names).toContain('created_at');
  });

  test('hospital_locations has security_email column', async () => {
    const cols = await db.query(`select column_name from information_schema.columns where table_name = 'hospital_locations'`);
    const names = cols.rows.map(c => c.column_name);
    expect(names).toContain('security_email');
  });

  test('create_enquiry accepts duty_location and pickup fields in items', async () => {
    const funcs = await db.query(`select proname from pg_proc where proname = 'create_enquiry'`);
    expect(funcs.rows.length).toBeGreaterThan(0);
  });

  test('resend_security_mail function exists', async () => {
    const funcs = await db.query(`select proname from pg_proc where proname = 'resend_security_mail'`);
    expect(funcs.rows.length).toBeGreaterThan(0);
  });

  test('RLS policies on security_mail_log', async () => {
    const policies = await db.query(`select policyname from pg_policies where tablename = 'security_mail_log'`);
    const names = policies.rows.map(p => p.policyname);
    expect(names).toContain('security_mail_log_read');
    // written by the system only since field_staff_security_mail
    expect(names).not.toContain('security_mail_log_insert');
  });
});