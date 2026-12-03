import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

test('stage forward repair preserves the production JSONB case-step contract', async () => {
  const db = await createTestDb();
  try {
    const dir = join(import.meta.dirname, '../../supabase/migrations');
    const forward = '20261202100001_stage_vs_task_forward_repair.sql';
    const files = readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
    const splitIdx = files.indexOf(forward);
    for (let i = 0; i < splitIdx; i++) {
      await db.exec(readFileSync(join(dir, files[i]), 'utf8'));
    }

    // Reproduce the published JSONB signature without dropping any function.
    await db.exec('alter function public.case_step_of(uuid) rename to fixture_case_step_rows');
    await db.exec("create function public.case_step_of(p_case uuid) returns jsonb language sql stable security definer set search_path = public as $$ select jsonb_build_object('step','legacy','holder','agent','user',null) $$");
    await db.exec(readFileSync(join(dir, forward), 'utf8'));
    await db.exec(readFileSync(join(dir, forward), 'utf8'));

    for (let i = splitIdx + 1; i < files.length; i++) {
      await db.exec(readFileSync(join(dir, files[i]), 'utf8'));
    }

    const result = await db.query("select pg_get_function_result('public.case_step_of(uuid)'::regprocedure) as result_type");
    expect(result.rows[0].result_type).toBe('jsonb');

    const ws = (await db.query("select id from workspaces where code = 'HHC'")).rows[0].id;
    const uid = '8e8e8e8e-8e8e-4e8e-8e8e-8e8e8e8e8e8e';
    await db.query("insert into profiles(id, workspace_id, full_name, role, active) values ($1,$2,'Compatibility agent','agent',true)", [uid, ws]);
    await db.query("select set_config('request.jwt.claim.sub',$1,false), set_config('request.jwt.claim.role','authenticated',false)", [uid]);
    await db.exec('set role caredesk_app');
    const created = await db.query('select create_enquiry($1::jsonb) as result', [JSON.stringify({
      patient: { full_name: 'Compatibility sample', mobile: '9800000123' },
      caller_name: 'Sample family', caller_relation: 'self', caller_mobile: '9800000123',
      source_channel: 'phone', services_requested: 'Test requirement', consent: true,
    })]);
    const id = created.rows[0].result.case_id;
    const fields = (await db.query('select * from public.case_step_fields($1)', [id])).rows[0];
    expect(fields).toBeTruthy();
    const legacy = (await db.query('select public.case_step_of($1) as result', [id])).rows[0].result;
    expect(legacy).toEqual({ step: fields.step, holder: fields.holder, user: fields.holder_user });
  } finally {
    await db.close();
  }
}, 120000);
