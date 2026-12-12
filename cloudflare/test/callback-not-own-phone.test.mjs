// A callback never goes to the agent whose own phone is the number being called back: MyOperator cannot ring a phone
// and connect it to itself. Another Available agent takes it; with nobody else free it waits.
import { test, expect } from 'vitest';
import { createTestDb, CALLBACKS_ALWAYS_OPEN } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

test("a callback is not given to the agent whose own phone called", async () => {
  const db = await createTestDb();
  try {
    const dir = join(import.meta.dirname, '../../supabase/migrations');
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    await db.exec(CALLBACKS_ALWAYS_OPEN);
    const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
    const ws = (await one("select id from workspaces where code='HHC'")).id;
    const sandhya = '11111111-1111-4111-8111-111111111111', atul = '22222222-2222-4222-8222-222222222222';
    await db.query(`insert into profiles(id,workspace_id,full_name,role,myoperator_user_id,phone,available,available_since)
      values ($1,$2,'Own phone agent','agent','mo-a','9800000301',true,now() - interval '1 hour')`, [sandhya, ws]);
    await db.exec("select set_config('request.jwt.claim.role','service_role',false)");
    await db.query("update workspaces set settings = settings || jsonb_build_object('autodial', jsonb_build_object('enabled', true, 'buffer_minutes', 60, 'max_attempts', 2)) where id = $1", [ws]);
    const claim = async () => (await one('select autodial_claim() c')).c;
    const missed = async (number) => {
      const call = await one("insert into calls(workspace_id,direction,customer_number,status,started_at,ended_at) values ($1,'inbound',$2,'missed',now()-interval '1 minute',now()) returning id", [ws, number]);
      return (await one('select queue_missed_callback($1) id', [call.id])).id;
    };

    // the only Available agent's own phone called (written with +91): nobody is dialled, the callback waits
    const own = await missed('+919800000301');
    expect(await claim()).toEqual([]);
    expect((await one('select status, attempts from callbacks where id = $1', [own]))).toEqual({ status: 'pending', attempts: 0 });

    // a second agent becomes Available: they take it
    await db.query(`insert into profiles(id,workspace_id,full_name,role,myoperator_user_id,phone,available,available_since)
      values ($1,$2,'Other agent','agent','mo-b','9800000302',true,now())`, [atul, ws]);
    const first = await claim();
    expect(first.map((k) => [k.callback_id, k.agent_id])).toEqual([[own, atul]]);

    // any other customer still goes to the first agent as before
    const other = await missed('+919800000399');
    expect((await claim()).map((k) => [k.callback_id, k.agent_id])).toEqual([[other, sandhya]]);
  } finally { await db.close(); }
});
