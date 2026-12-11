// A follow-up scheduled in the call wrap-up is called back at the time the agent chose, once, and does not swallow a
// missed call from the same customer before then.
import { test, expect } from 'vitest';
import { createTestDb, CALLBACKS_ALWAYS_OPEN } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

test('a wrap-up follow-up waits for the chosen time', async () => {
  const db = await createTestDb();
  try {
    const dir = join(import.meta.dirname, '../../supabase/migrations');
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const realHours = (await db.query("select pg_get_functiondef('public.callback_open_at(timestamptz)'::regprocedure) d")).rows[0].d;
    await db.exec(CALLBACKS_ALWAYS_OPEN);
    const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
    const ws = (await one("select id from workspaces where code='HHC'")).id;
    const agent = '11111111-1111-4111-8111-111111111111';
    await db.query("insert into profiles(id,workspace_id,full_name,role,myoperator_user_id,available,available_since) values ($1,$2,'Test agent','agent','mo-a',true,now())", [agent, ws]);
    const role = (r, sub = '') => db.query("select set_config('request.jwt.claim.role',$1,false), set_config('request.jwt.claim.sub',$2,false)", [r, sub]);
    const settings = (enabled) => db.query("update workspaces set settings = settings || jsonb_build_object('autodial', jsonb_build_object('enabled', $2::boolean, 'buffer_minutes', 60, 'max_attempts', 2)) where id = $1", [ws, enabled]);
    const answered = async (number) => (await one("insert into calls(workspace_id,direction,customer_number,status,started_at,ended_at,agent_id) values ($1,'inbound',$2,'completed',now()-interval '5 minutes',now(),$3) returning id", [ws, number, agent])).id;
    const wrap = async (call, followupAt) => {
      await role('authenticated', agent);
      const r = (await one('select wrap_up_call($1, $2::jsonb) r', [call, JSON.stringify({ disposition: 'callback_requested', followup_at: followupAt })])).r;
      await role('service_role');
      return r.callback_id;
    };
    const cb = (id) => one("select status, eligible_at, next_attempt_at, due_at, (select t.due_at from sla_timers t where t.callback_id = b.id and t.status = 'running') sla from callbacks b where id = $1", [id]);
    const count = async (call) => (await one("select count(*)::int n from callbacks where call_id = $1 and reason = 'followup'", [call])).n;
    const claim = async () => (await one('select autodial_claim() c')).c.map((k) => k.callback_id);
    const at = (hours) => new Date(Math.floor(Date.now() / 60000) * 60000 + hours * 3600e3);
    const planned = (t) => ({ status: 'pending', eligible_at: t, next_attempt_at: t, due_at: new Date(+t + 3600e3), sla: new Date(+t + 3600e3) });
    await role('service_role');
    await settings(true);

    // tomorrow means tomorrow: not dialled now
    const call = await answered('+919800000301');
    const tomorrow = at(24);
    const id = await wrap(call, tomorrow.toISOString());
    expect(await cb(id)).toEqual(planned(tomorrow));
    expect(await claim()).toEqual([]);

    // saved again: same time changes nothing, a new time moves the same follow-up
    expect(await wrap(call, tomorrow.toISOString())).toBe(id);
    const later = at(30);
    expect(await wrap(call, later.toISOString())).toBe(id);
    expect(await cb(id)).toEqual(planned(later));
    expect(await count(call)).toBe(1);

    // the customer calls before then and is missed: a callback of its own, dialled now; a repeat joins that one
    const missed = async () => {
      const k = await one("insert into calls(workspace_id,direction,customer_number,status,started_at,ended_at) values ($1,'inbound','+919800000301','missed',now()-interval '1 minute',now()) returning id", [ws]);
      return (await one('select queue_missed_callback($1) id', [k.id])).id;
    };
    const today = await missed();
    expect(today).not.toBe(id);
    expect(await missed()).toBe(today);
    expect(await claim()).toEqual([today]);

    // the chosen time comes: dialled
    await db.query("update callbacks set status = 'done' where id = $1", [today]);
    await db.exec("update calls set status = 'failed' where status = 'ringing'");
    await db.query("update callbacks set eligible_at = now(), next_attempt_at = now(), due_at = now() + interval '1 hour' where id = $1", [id]);
    expect(await claim()).toEqual([id]);
    await db.exec("update calls set status = 'failed' where status = 'ringing'");
    await db.query("update callbacks set status = 'done' where id = $1", [id]);
    expect(await wrap(call, later.toISOString())).toBe(id); // already handled: not called a second time
    expect(await count(call)).toBe(1);

    // a time already past: called now
    const past = await wrap(await answered('+919800000302'), at(-2).toISOString());
    expect(await claim()).toEqual([past]);

    // a time after working hours waits for 08:00, both when set and when moved
    await db.exec(realHours);
    const day = new Date(Date.now() + 48 * 3600e3 + 5.5 * 3600e3).toISOString().slice(0, 10);
    const ist = (d, t) => new Date(`${d}T${t}:00+05:30`);
    const next = new Date(+ist(day, '08:00') + 86400e3);
    const nightCall = await answered('+919800000303');
    const night = await wrap(nightCall, ist(day, '21:30').toISOString());
    expect(await cb(night)).toEqual(planned(next));
    await wrap(nightCall, ist(day, '10:00').toISOString());
    expect(await cb(night)).toEqual(planned(ist(day, '10:00')));
    await wrap(nightCall, ist(day, '22:00').toISOString());
    expect(await cb(night)).toEqual(planned(next));

    // auto-dialer off: due at the chosen time, moved when it changes, never dialled by itself
    await settings(false);
    const offCall = await answered('+919800000304');
    const off = await wrap(offCall, tomorrow.toISOString());
    expect(await cb(off)).toMatchObject({ status: 'pending', next_attempt_at: null, due_at: tomorrow, sla: tomorrow });
    await wrap(offCall, later.toISOString());
    expect(await cb(off)).toMatchObject({ status: 'pending', next_attempt_at: null, due_at: later, sla: later });
  } finally { await db.close(); }
}, 120000);
