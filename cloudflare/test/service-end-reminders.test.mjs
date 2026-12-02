// Service ending reminders (20261028150000): a time-based service line reminds the case's Care investigator before its
// inclusive end date (default 3 days, 1 day and the last day), once per lead and end date; products never do.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('service ending reminders: services only, once per lead, grouped per case, to the investigator', async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const rows = async (sql, params = []) => (await db.query(sql, params)).rows;
    const ws = (await rows(`select id from workspaces where code='HHC'`))[0].id;
    const svc = Object.fromEntries((await rows(`select code, id from services where workspace_id = $1 and code in
      ('NURSE-12H', 'CARETAKER-12H', 'OXY-CONC', 'BED-MANUAL-2FN', 'WOUND-DRESSING-STANDARD')`, [ws])).map((r) => [r.code, r.id]));
    expect(Object.keys(svc)).toHaveLength(5);

    const coord = '22222222-2222-2222-2222-222222222222';
    const coord2 = '22222222-2222-2222-2222-222222222223';
    const owner = '55555555-5555-5555-5555-555555555555';
    for (const [id, name, role] of [[coord, 'Farhan investigator', 'investigator'], [coord2, 'Rahul investigator', 'investigator'], [owner, 'Priya Agent', 'agent']]) {
      await db.query(`insert into profiles(id, workspace_id, full_name, role) values ($1, $2, $3, $4)`, [id, ws, name, role]);
    }

    let n = 0;
    // a case in Pricing with lines (start date, period), then moved to its stage the way the stage gates would
    async function newCase({ stage = 'deployment', investigator = coord, ownerId = null, lines }) {
      n++;
      const [{ id: pid }] = await rows(`insert into patients(workspace_id, full_name, mobile) values ($1, $2, $3) returning id`,
        [ws, `Reminder Patient ${n}`, `98200100${String(n).padStart(2, '0')}`]);
      const [{ id }] = await rows(`insert into cases(workspace_id, patient_id, owner_id, investigator_id, stage) values ($1, $2, $3, $4, 'pricing') returning id`,
        [ws, pid, ownerId, investigator]);
      const items = [];
      for (const l of lines) {
        const [it] = await rows(`insert into case_items(case_id, service_id, period_days, service_start_on, qty) values ($1, $2, $3, $4, 1) returning id`,
          [id, svc[l.code], l.days ?? null, l.start ?? null]);
        if (l.excluded) await rows(`update case_items set excluded = true, exclude_reason = 'Family declined' where id = $1`, [it.id]);
        items.push(it.id);
      }
      await db.exec('set session_replication_role = replica');
      await rows(`update cases set stage = $2 where id = $1`, [id, stage]);
      await db.exec('set session_replication_role = origin');
      return { id, items };
    }

    const scan = async (at) => {
      await db.exec("select set_config('request.jwt.claim.role', 'service_role', false)");
      try { return (await rows(`select service_end_scan($1::timestamptz) n`, [at]))[0].n; }
      finally { await db.exec("select set_config('request.jwt.claim.role', '', false)"); }
    };
    const notes = async (caseId) => rows(`select user_id, role, kind, title, body, link from notifications where link = $1 and kind = 'service_ending' order by created_at, id`, ['/cases/' + caseId]);
    const day = (d) => `2026-11-${String(d).padStart(2, '0')} 11:00+05:30`;

    // 7-day nursing line 30 Oct to 5 Nov: on 2 Nov it ends in 3 days
    const A = await newCase({ lines: [{ code: 'NURSE-12H', days: 7, start: '2026-10-30' }] });
    const [{ case_no: caseNoA }] = await rows(`select case_no from cases where id = $1`, [A.id]);
    expect(await scan(day(1))).toBe(0); // 4 days left: no lead applies yet
    expect(await scan(day(2))).toBe(1);
    let a = await notes(A.id);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ user_id: coord, role: null, kind: 'service_ending', link: '/cases/' + A.id, title: 'Service ending · ' + caseNoA });
    expect(a[0].body).toBe('1 service ends in 3 days (05 Nov 2026). Plan an extension or closure with the family.');
    expect(a[0].title + a[0].body).not.toMatch(/Reminder Patient|Nurs/i);
    const [{ service_name: nurseName }] = await rows(`select service_name from case_items where id = $1`, [A.items[0]]);
    expect(await rows(`select lead_days, end_on::text, notification_id is not null as linked from service_end_reminders where case_id = $1`, [A.id]))
      .toEqual([{ lead_days: 3, end_on: '2026-11-05', linked: true }]);
    expect(await rows(`select summary from interactions where case_id = $1 and summary like 'Service ending reminder%'`, [A.id]))
      .toEqual([{ summary: `Service ending reminder · ${nurseName} ends in 3 days (05 Nov 2026)` }]);

    // same day again, and the day after (still inside the 3-day lead): nothing new
    expect(await scan(day(2))).toBe(0);
    expect(await scan(day(3))).toBe(0);
    // the day before, the last day: one each; the day after the end: none
    expect(await scan(day(4))).toBe(1);
    expect(await scan(day(5))).toBe(1);
    expect(await scan(day(6))).toBe(0);
    a = await notes(A.id);
    expect(a.map((x) => x.body.split(' (')[0])).toEqual(['1 service ends in 3 days', '1 service ends tomorrow', '1 service ends today']);

    // a line added with 2 days left: one reminder that says "in 2 days", not two
    const B = await newCase({ lines: [{ code: 'NURSE-12H', days: 3, start: '2026-11-08' }] }); // ends 10 Nov
    expect(await scan(day(8))).toBeGreaterThanOrEqual(1);
    expect((await notes(B.id)).map((x) => x.body.split(' (')[0])).toEqual(['1 service ends in 2 days']);

    // two services on one case ending the same day: one notification; a product and an excluded line on it add nothing
    const C = await newCase({ lines: [
      { code: 'NURSE-12H', days: 7, start: '2026-11-09' }, { code: 'CARETAKER-12H', days: 7, start: '2026-11-09' },
      { code: 'OXY-CONC', days: 7, start: '2026-11-09' }, { code: 'NURSE-12H', days: 7, start: '2026-11-09', excluded: true },
    ] }); // all end 15 Nov
    // products, per-visit lines, and cases not yet booked or already finished: never
    const P = await newCase({ lines: [{ code: 'OXY-CONC', days: 7, start: '2026-11-09' }, { code: 'BED-MANUAL-2FN', days: 7, start: '2026-11-09' },
      { code: 'WOUND-DRESSING-STANDARD' }] });
    const stages = [];
    for (const stage of ['enquiry', 'pricing', 'closed', 'cancelled']) stages.push(await newCase({ stage, lines: [{ code: 'NURSE-12H', days: 7, start: '2026-11-09' }] }));
    // no investigator: the owner; neither: every supervisor
    const O = await newCase({ investigator: null, ownerId: owner, lines: [{ code: 'NURSE-12H', days: 7, start: '2026-11-09' }] });
    const S = await newCase({ investigator: null, lines: [{ code: 'NURSE-12H', days: 7, start: '2026-11-09' }] });

    expect(await scan(day(12))).toBe(3); // C, O and S
    const c = await notes(C.id);
    expect(c).toHaveLength(1);
    expect(c[0].body).toBe('2 services end in 3 days (15 Nov 2026). Plan an extension or closure with the family.');
    expect(Number((await rows(`select count(*) n from service_end_reminders where case_id = $1`, [C.id]))[0].n)).toBe(2);
    expect(await notes(P.id)).toEqual([]);
    for (const s of stages) expect(await notes(s.id)).toEqual([]);
    expect((await notes(O.id))[0]).toMatchObject({ user_id: owner, role: null });
    expect((await notes(S.id))[0]).toMatchObject({ user_id: null, role: 'investigator' });

    // the period changed to a new end date: reminders start again for it
    await db.exec('set session_replication_role = replica');
    await rows(`update case_items set service_start_on = '2026-11-16' where id = $1`, [A.items[0]]); // now ends 22 Nov
    await db.exec('set session_replication_role = origin');
    expect(await scan(day(19))).toBe(1);
    expect((await notes(A.id)).at(-1).body).toBe('1 service ends in 3 days (22 Nov 2026). Plan an extension or closure with the family.');

    // lead days from settings; invalid values fall back to [3, 1, 0]
    await rows(`update workspaces set settings = coalesce(settings, '{}'::jsonb) || '{"service_end_alert_days": [2]}'::jsonb where id = $1`, [ws]);
    const D = await newCase({ lines: [{ code: 'NURSE-12H', days: 7, start: '2026-11-20' }] }); // ends 26 Nov
    expect(await scan(day(23))).toBe(0); // 3 days left: no lead of 2 applies
    expect(await scan(day(24))).toBe(1);
    expect(await scan(day(26))).toBe(0); // no last-day lead configured
    await rows(`update workspaces set settings = settings || '{"service_end_alert_days": ["x", 99, 1.5]}'::jsonb where id = $1`, [ws]);
    expect((await rows(`select service_end_leads($1) l`, [ws]))[0].l.sort()).toEqual([0, 1, 3]);
    await rows(`update workspaces set settings = settings - 'service_end_alert_days' where id = $1`, [ws]);
    expect((await notes(D.id))).toHaveLength(1);

    // system only, and not callable by the Worker's user role
    await expect(db.query(`select service_end_scan()`)).rejects.toThrow(/System only/);
    expect((await rows(`select has_function_privilege('caredesk_app', 'public.service_end_scan(timestamptz)', 'EXECUTE') ok`))[0].ok).toBe(false);

    // a investigator reads the reminders of their own case only
    async function as(user, sql, params = []) {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [user]);
      await db.exec('set role caredesk_app');
      try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
    }
    expect((await as(coord, `select count(*)::int n from service_end_reminders where case_id = $1`, [A.id]))[0].n).toBe(4);
    // investigators see every SecondMedic case (can_see_case); make A a partner (BMM) lead so only its own investigator sees it
    await rows(`insert into case_referrals(workspace_id, case_id, provider_id, categories, status, auto)
      select $1, $2, id, '{nursing}', 'accepted', true from providers where code = 'BMM' and workspace_id = $1`, [ws, A.id]);
    expect((await as(coord2, `select count(*)::int n from service_end_reminders where case_id = $1`, [A.id]))[0].n).toBe(0);
  } finally {
    await db.close();
  }
}, 180000);
