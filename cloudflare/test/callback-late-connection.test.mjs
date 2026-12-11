// Without MyOperator webhooks a connected auto-dialled call stays 'ringing' until the call log lists it after it ends;
// the call-log sync closes it as failed after 5 minutes and autodial_claim re-queues its callback. When the log later
// shows the call connected, the callback is reached (no second call to the patient, not reported unreachable).
import { test, expect } from 'vitest';
import { createTestDb, CALLBACKS_ALWAYS_OPEN } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

test('a callback whose call is confirmed connected after it was re-queued is reached', async () => {
  const db = await createTestDb();
  try {
    const dir = join(import.meta.dirname, '../../supabase/migrations');
    for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    await db.exec(CALLBACKS_ALWAYS_OPEN);
    const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
    const ws = (await one("select id from workspaces where code='HHC'")).id;
    const agent = '11111111-1111-4111-8111-111111111111';
    await db.query("insert into profiles(id,workspace_id,full_name,role,myoperator_user_id,available,available_since) values ($1,$2,'Test agent','agent','mo-a',true,now())", [agent, ws]);
    await db.exec("select set_config('request.jwt.claim.role','service_role',false)");
    await db.query("update workspaces set settings = settings || jsonb_build_object('autodial', jsonb_build_object('enabled', true, 'buffer_minutes', 60, 'max_attempts', $2::int)) where id = $1", [ws, 2]);

    // one auto-dialled attempt: claimed, then swept by the call-log sync while the call is still live
    const attempt = async (cbId) => {
      const [k] = (await one('select autodial_claim() c')).c;
      expect(k.callback_id).toBe(cbId);
      await db.query("update calls set status='failed', ended_at=now(), notes='Provider outcome unconfirmed after 3-hour call-log recovery; connection not verified' where id=$1", [k.call_id]);
      await db.query("update callbacks set last_attempt_at = now() - interval '6 minutes' where id=$1", [cbId]);
      await one('select autodial_claim() c'); // recovery: re-queues (or unreachable on the last attempt)
      return k.call_id;
    };
    const logArrives = (callId, talk) => db.query(`update calls set status='completed', talk_seconds=$2::int, answered_at=now() - make_interval(secs => $2::int),
      ended_at=now(), notes=null where id=$1`, [callId, talk]);
    const callback = (id) => one('select * from callbacks where id=$1', [id]);
    const fresh = async () => {
      await db.exec("update calls set disposition='test_internal' where disposition is null and status='completed'");
      return (await one("insert into callbacks(workspace_id,number,due_at) values ($1,'+919800000001',now()+interval '60 minutes') returning id", [ws])).id;
    };

    // attempt 1 of 2: re-queued as pending, then confirmed connected for 7 minutes -> reached, never dialled again
    const cb1 = await fresh();
    const call1 = await attempt(cb1);
    expect((await callback(cb1)).status).toBe('pending');
    await logArrives(call1, 420);
    expect((await one('select callback_call_ended($1) r', [call1])).r).toBe('reached');
    expect(await callback(cb1)).toMatchObject({ status: 'reached', reached_call_id: call1, next_attempt_at: null, completed_at: null });
    expect((await callback(cb1)).notes).toContain('confirmed by the call log');
    const sla = await one("select met_at from sla_timers where callback_id=$1 and policy_key='missed_callback'", [cb1]);
    if (sla) expect(sla.met_at).not.toBeNull();
    await db.query("update callbacks set due_at = now() - interval '1 minute' where id=$1", [cb1]);

    // the last attempt went to unreachable, then the log shows the patient was on the line -> reached, not unreachable
    const cb2 = await fresh();
    await db.query("update callbacks set attempts = 1 where id=$1", [cb2]);
    const call2 = await attempt(cb2);
    expect((await callback(cb2)).status).toBe('unreachable');
    await logArrives(call2, 300);
    expect((await one('select callback_call_ended($1) r', [call2])).r).toBe('reached');
    expect(await callback(cb2)).toMatchObject({ status: 'reached', completed_at: null });

    // a drop-off under 20 s confirmed late stays where the retry put it (no second retry, no reach)
    const cb3 = await fresh();
    const call3 = await attempt(cb3);
    const before = await callback(cb3);
    await logArrives(call3, 8);
    expect((await one('select callback_call_ended($1) r', [call3])).r).toBe('pending');
    expect(await callback(cb3)).toMatchObject({ status: 'pending', attempts: before.attempts, next_attempt_at: before.next_attempt_at });
  } finally {
    await db.close();
  }
}, 120000);
