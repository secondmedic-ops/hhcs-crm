// The auto-dialer works 08:00-20:00 IST: a callback raised after hours waits for the next 08:00, one still waiting at
// 20:00 moves there with a fresh window, and no customer is dialled in between.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

test('after-hours callbacks are held until 08:00 IST', async () => {
  const db = await createTestDb();
  try {
    const dir = join(import.meta.dirname, '../../supabase/migrations');
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];

    // the real hours
    for (const [at, open] of [
      ['2026-12-11 07:59:59+05:30', '2026-12-11 08:00:00+05:30'],
      ['2026-12-11 08:00:00+05:30', '2026-12-11 08:00:00+05:30'],
      ['2026-12-11 19:59:59+05:30', '2026-12-11 19:59:59+05:30'],
      ['2026-12-11 20:00:00+05:30', '2026-12-12 08:00:00+05:30'],
      ['2026-12-11 23:38:00+05:30', '2026-12-12 08:00:00+05:30'],
      ['2026-12-12 00:10:00+05:30', '2026-12-12 08:00:00+05:30'],
      ['2026-12-31 22:00:00+05:30', '2027-01-01 08:00:00+05:30'],
    ]) expect((await one('select callback_open_at($1::timestamptz) = $2::timestamptz ok', [at, open])).ok, at).toBe(true);

    // the clock is stood in for: "closed" = next opening in 10 hours, so the test does not depend on when it runs
    const opens = new Date(Date.now() + 10 * 3600e3).toISOString();
    const clock = (open) => db.exec(`create or replace function callback_open_at(p_at timestamptz) returns timestamptz language sql stable as $$ select ${
      open ? 'p_at' : `greatest(p_at, '${opens}'::timestamptz)`} $$`);
    const ws = (await one("select id from workspaces where code='HHC'")).id;
    const agent = '11111111-1111-4111-8111-111111111111';
    await db.query("insert into profiles(id,workspace_id,full_name,role,myoperator_user_id,available,available_since) values ($1,$2,'Test agent','agent','mo-a',true,now())", [agent, ws]);
    await db.exec("select set_config('request.jwt.claim.role','service_role',false)");
    const settings = (enabled) => db.query("update workspaces set settings = settings || jsonb_build_object('autodial', jsonb_build_object('enabled', $2::boolean, 'buffer_minutes', 60, 'max_attempts', 2)) where id = $1", [ws, enabled]);
    const claim = async () => (await one('select autodial_claim() c')).c;
    const missed = async (number) => {
      const call = await one("insert into calls(workspace_id,direction,customer_number,status,started_at,ended_at) values ($1,'inbound',$2,'missed',now()-interval '1 minute',now()) returning id", [ws, number]);
      return (await one('select queue_missed_callback($1) id', [call.id])).id;
    };
    const held = (id) => one(`select status, attempts, round(extract(epoch from eligible_at - now())/3600)::int eligible_h,
      round(extract(epoch from next_attempt_at - now())/3600)::int next_h, round(extract(epoch from due_at - next_attempt_at)/60)::int window_m,
      (select t.due_at = b.due_at from sla_timers t where t.callback_id = b.id and t.status = 'running') sla_ok from callbacks b where id = $1`, [id]);
    const HELD = { status: 'pending', attempts: 0, eligible_h: 10, next_h: 10, window_m: 60, sla_ok: true };
    await settings(true);

    // missed after hours: held, not dialled although an agent is Available, and a repeat call joins it
    await clock(false);
    const night = await missed('+919800000201');
    expect(await held(night)).toEqual(HELD);
    expect(await claim()).toEqual([]);
    expect(await missed('+919800000201')).toBe(night);
    expect(await held(night)).toEqual(HELD);

    // waiting (or to be retried) when the day ends: moved, attempts kept; a second run does not move it again
    await clock(true);
    const evening = await missed('+919800000202');
    const retry = await missed('+919800000203');
    await db.query("update callbacks set attempts = 1, next_attempt_at = now() + interval '20 minutes' where id = $1", [retry]);
    await clock(false);
    expect(await claim()).toEqual([]);
    expect(await held(evening)).toEqual(HELD);
    expect(await held(retry)).toEqual({ ...HELD, attempts: 1 });
    const moved = await one('select due_at from callbacks where id = $1', [evening]);
    await claim();
    expect(await one('select due_at from callbacks where id = $1', [evening])).toEqual(moved);

    // a callback whose whole window passed during the day still closes
    const expired = await missed('+919800000204');
    await db.query("update callbacks set due_at = now() - interval '1 minute' where id = $1", [expired]);
    await claim();
    expect((await held(expired)).status).toBe('agent_unavailable');

    // 08:00: the held callback is dialled
    await db.query("update callbacks set status = 'done' where id <> $1", [night]);
    await clock(true);
    await db.query("update callbacks set eligible_at = now(), next_attempt_at = now(), due_at = now() + interval '1 hour' where id = $1", [night]);
    expect((await claim()).map((k) => k.callback_id)).toEqual([night]);

    // auto-dialer off: the manual queue is unchanged at night
    await settings(false); await clock(false);
    const manual = await missed('+919800000205');
    expect(await one('select next_attempt_at, round(extract(epoch from due_at - created_at)/60)::int m from callbacks where id = $1', [manual])).toEqual({ next_attempt_at: null, m: 10 });
  } finally { await db.close(); }
}, 120000);
