// The coordinator review screen no longer has the "Clinical review note" and "Assessment & diagnosis" fields.
// It completes the review with { note: <the case's saved review_note>, outcome } (CaseDetail.jsx complete()).
// That must not blank a review note or assessment & diagnosis already saved on the case.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('review completed from the screen keeps the saved review note and assessment & diagnosis', { timeout: 180000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ws = (await db.query(`select id from workspaces where code='HHC'`)).rows[0].id;
    const users = { agent: '85000000-0000-4000-8000-000000000001', coord: '85000000-0000-4000-8000-000000000002' };
    await db.query(`insert into profiles(id, workspace_id, full_name, role, active) values ($1,$3,'Agent R','agent',true), ($2,$3,'Coordinator R','coordinator',true)`,
      [users.agent, users.coord, ws]);
    const as = async (user, sql, params = []) => {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [users[user]]);
      await db.exec('set role caredesk_app');
      try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
    };
    // What the screen sends: the case row it shows (v_cases) gives review_note
    const completeFromScreen = async (cid) => {
      const [c] = await as('coord', `select review_note from v_cases where id = $1`, [cid]);
      await as('coord', `select coordinator_complete_review($1, $2::jsonb)`, [cid, JSON.stringify({ note: c.review_note || null, outcome: 'confirm_service' })]);
    };
    const saved = async (cid) => (await db.query(`select review_note, assessment_diagnosis, clinical_notes, requirements_reviewed_at from cases where id = $1`, [cid])).rows[0];

    const [{ create_enquiry: enq }] = await as('agent', `select create_enquiry($1::jsonb)`, [JSON.stringify({
      patient: { full_name: 'Review Notes Patient', age: 60, gender: 'F', mobile: '9811100071' },
      caller_name: 'Self', caller_relation: 'self', consent: true, services_requested: 'Nursing care', service_location: 'home',
    })]);
    const cid = enq.case_id;
    await db.exec(`update cases set coordinator_id = '${users.coord}' where id = '${cid}'`);

    // Round 1 with the old form: note and assessment & diagnosis typed in
    await as('coord', `select coordinator_complete_review($1, $2::jsonb)`, [cid, JSON.stringify({ note: 'Round 1 note', assessment_diagnosis: 'Round 1 assessment', outcome: 'confirm_service' })]);
    expect(await saved(cid)).toMatchObject({ review_note: 'Round 1 note', assessment_diagnosis: 'Round 1 assessment' });

    // Pulled back (clears review_note, keeps assessment_diagnosis); round 2 from the new screen keeps the assessment
    await as('coord', `select pull_back_to_coordinator($1, $2)`, [cid, 'Recheck the vitals']);
    await completeFromScreen(cid);
    let row = await saved(cid);
    expect(row.requirements_reviewed_at).not.toBeNull();
    expect(row.assessment_diagnosis).toBe('Round 1 assessment');
    expect(row.clinical_notes).toBe('Round 1 note');

    // A case that still carries a review note when the review is completed again keeps it unchanged
    await as('coord', `select pull_back_to_coordinator($1, $2)`, [cid, 'One more look']);
    await db.exec(`select rpc_on(); update cases set review_note = 'Kept note' where id = '${cid}'`);
    await completeFromScreen(cid);
    row = await saved(cid);
    expect(row).toMatchObject({ review_note: 'Kept note', assessment_diagnosis: 'Round 1 assessment' });
  } finally {
    await db.close();
  }
});
