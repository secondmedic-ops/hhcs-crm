import { test, expect, vi } from 'vitest';
vi.mock('cloudflare:workers', () => ({
  DurableObject: class {},
}));
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { deliverPatientFollowup } from '../src/services/patient-followup';

test('post-service 3-day patient follow-up scheduling, claim, callback, and cron integration', async () => {
  const db = await createTestDb();
  try {
    const dir = join(import.meta.dirname, '../../supabase/migrations');
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await db.exec(readFileSync(join(dir, f), 'utf8'));
    }

    const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
    const ws = (await one("select id from workspaces where code='HHC'")).id;

    // Set auth role to investigator / service_role
    await db.exec("select set_config('request.jwt.claim.role','service_role',false)");

    // 1. Create a patient and a case
    const pat = (await one(`insert into patients (workspace_id, full_name, mobile, email)
      values ($1, 'Ramesh Patil', '+919820011223', 'ramesh@example.com') returning id`, [ws])).id;

    const c = (await one(`insert into cases (workspace_id, patient_id, caller_name, caller_mobile, stage)
      values ($1, $2, 'Suresh Patil', '+919820011223', 'completion') returning id, case_no`, [ws, pat]));

    // 2. Mark service as completed: trigger schedules follow-up for 3 days later
    await db.query(`update cases set service_completed_at = now() where id = $1`, [c.id]);

    const updated = await one(`select patient_followup_status, patient_followup_due_at from cases where id = $1`, [c.id]);
    expect(updated.patient_followup_status).toBe('pending');
    expect(updated.patient_followup_due_at).not.toBeNull();

    // 3. Before due_at: claim returns null
    const notDue = (await one(`select patient_followup_claim() as claim`)).claim;
    expect(notDue).toBeNull();

    // 4. Fast forward due_at to the past
    await db.query(`update cases set patient_followup_due_at = now() - interval '1 minute' where id = $1`, [c.id]);

    // 5. Claim executes: creates callback & logs interaction & returns claim payload
    const claim = (await one(`select patient_followup_claim() as claim`)).claim;
    expect(claim).not.toBeNull();
    expect(claim.case_id).toBe(c.id);
    expect(claim.callback_id).not.toBeNull();
    expect(claim.message_text).toContain('Hinduja Home Care');
    expect(claim.message_text).toContain('Ramesh Patil');

    // Callback verification
    const cb = await one(`select reason, status, number, notes from callbacks where id = $1`, [claim.callback_id]);
    expect(cb.reason).toBe('followup');
    expect(cb.status).toBe('pending');
    expect(cb.number).toBe('+919820011223');
    expect(cb.notes).toContain('3-day post-service patient follow-up');

    // Case status verification
    const caseAfter = await one(`select patient_followup_status, patient_followup_sent_at from cases where id = $1`, [c.id]);
    expect(caseAfter.patient_followup_status).toBe('triggered');
    expect(caseAfter.patient_followup_sent_at).not.toBeNull();

    // 6. Test manual trigger RPC trigger_patient_followup for another case
    const c2 = (await one(`insert into cases (workspace_id, patient_id, caller_name, caller_mobile, stage, service_completed_at)
      values ($1, $2, 'Anil Shah', '+919820099887', 'completion', now()) returning id`, [ws, pat])).id;

    // Create a investigator profile and execute as that user
    const coordId = '22222222-2222-2222-2222-222222222222';
    await db.query(`insert into profiles (id, workspace_id, full_name, role) values ($1, $2, 'Coord User', 'investigator')
      on conflict (id) do nothing`, [coordId, ws]);

    await db.exec('reset role');
    await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [coordId]);
    await db.exec('set role caredesk_app');

    const manualRes = (await one(`select trigger_patient_followup($1::uuid) as r`, [c2])).r;
    expect(manualRes).not.toBeNull();
    expect(manualRes.case_id).toBe(c2);

    await db.exec('reset role');

    const c2After = await one(`select patient_followup_status from cases where id = $1`, [c2]);
    expect(c2After.patient_followup_status).toBe('triggered');

    // 7. The cron claims follow-ups only from 09:00 to 19:00 IST (no patient message or callback at night)
    const hours = async (at) => (await one(`select patient_followup_hours($1::timestamptz) as ok`, [at])).ok;
    expect(await hours('2026-10-27T08:59:00+05:30')).toBe(false);
    expect(await hours('2026-10-27T09:00:00+05:30')).toBe(true);
    expect(await hours('2026-10-27T18:59:00+05:30')).toBe(true);
    expect(await hours('2026-10-27T19:00:00+05:30')).toBe(false);
    expect(await hours('2026-10-27T02:30:00+05:30')).toBe(false);

    // 8. Verify cron_minute integration
    await db.exec("select set_config('request.jwt.claim.role','service_role',false)");
    const cronRes = (await one(`select cron_minute(false, false) as r`)).r;
    expect(cronRes.errors).toEqual({});
    expect(cronRes).toHaveProperty('patient_followup');
  } finally {
    await db.close();
  }
}, 120000);
