import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

test('live popup feed enforces roles, tenancy, masking, terminal states and separate queue limits', { timeout: 120000 }, async () => {
  const db = await createTestDb();
  try {
    const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const ws = (await db.query("select id from workspaces where code='HHC'")).rows[0].id;
    const otherWs = (await db.query("insert into workspaces(code,name,brand_name) values ('TEST2','Test workspace','Test') returning id")).rows[0].id;
    const provider = (await db.query("select id from providers where code='BMM' and workspace_id=$1", [ws])).rows[0].id;
    const users = {};
    for (const role of ['agent','telecaller','coordinator','supervisor','administrator','admin','medical_desk','field_staff','client_manager']) {
      const id = crypto.randomUUID(); users[role] = id;
      await db.query('insert into profiles(id,workspace_id,full_name,role,provider_id) values ($1,$2,$3,$4,$5)',
        [id, ws, 'Test staff', role, role === 'field_staff' ? provider : null]);
    }
    const add = async (agent, { workspace = ws, status = 'ringing', age = '0 minutes', direction = 'inbound', ended = false } = {}) =>
      (await db.query(`insert into calls(workspace_id,agent_id,direction,status,started_at,ended_at,customer_number)
        values ($1,$2,$3,$4,now()-$5::interval,case when $6 then now() else null end,'+919800000001') returning id`,
      [workspace, agent, direction, status, age, ended])).rows[0].id;
    const queue = await add(null);
    const foreign = await add(null, { workspace: otherWs });
    const stale = await add(null, { age: '11 minutes' });
    const ended = await add(null, { ended: true });
    const outbound = await add(null, { direction: 'outbound' });
    const terminal = await add(null, { status: 'missed' });
    const own = {};
    for (const [role, id] of Object.entries(users)) own[role] = await add(id, { status: 'answered' });
    const read = async (id, query = 'select my_live_calls() as rows') => db.transaction(async (tx) => {
      await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [id || '']);
      await tx.exec('set local role caredesk_app');
      return (await tx.query(query)).rows;
    });
    for (const role of ['agent','telecaller','coordinator','supervisor','administrator','admin','medical_desk']) {
      const rows = (await read(users[role]))[0].rows;
      expect(rows.some((r) => r.id === own[role])).toBe(true);
      expect(rows.some((r) => r.id === queue)).toBe(role !== 'medical_desk');
      expect(rows.every((r) => r.id === own[role] || r.id === queue)).toBe(true);
      for (const id of [foreign, stale, ended, outbound, terminal]) expect(rows.some((r) => r.id === id)).toBe(false);
      // The popup shows the full caller number (like the incoming-call notice); the call and callback lists mask it.
      if (role === 'agent' || role === 'telecaller') expect(rows[0].customer_number).toBe('+919800000001');
      if (role === 'admin') for (const r of rows) {
        expect(r.restricted).toBe(true);
        for (const key of ['customer_number','patient_id','patient_name','case_id','session_id','recording_filename','transcript','notes']) expect(r).not.toHaveProperty(key);
      }
    }
    for (const role of ['provider','field_staff','client_manager']) await expect(read(users[role])).rejects.toMatchObject({ code: '42501' });
    await expect(read(null)).rejects.toMatchObject({ code: '42501' });
    for (const role of ['telecaller','admin']) expect(await read(users[role], 'select id from calls')).toHaveLength(0);
    for (let i = 0; i < 15; i++) await add(users.supervisor);
    expect((await read(users.agent))[0].rows.some((r) => r.id === own.agent)).toBe(true);
    for (let i = 0; i < 15; i++) await add(null);
    const busy = (await read(users.telecaller))[0].rows;
    expect(busy.some((r) => r.id === own.telecaller)).toBe(true);
    expect(busy.filter((r) => r.agent_id === null)).toHaveLength(10);
    await db.query('update profiles set active=false where id=$1', [users.telecaller]);
    await expect(read(users.telecaller)).rejects.toMatchObject({ code: '42501' });
  } finally { await db.close(); }
});
