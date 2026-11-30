// Service renewal callbacks (20261028190000): before a case's service ends, a 'renewal' callback for the family goes to
// the callback queue, renewal_call_days_before (default 2) days before the inclusive end date: an 8-day service is
// called on day 6. Once per case and end date; products, unbooked and finished cases never.
import { test, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

test('renewal callbacks: N days before the service end, once per end date, to the investigator', async () => {
  const db = await PGlite.create();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));
    const rows = async (sql, params = []) => (await db.query(sql, params)).rows;
    const ws = (await rows(`select id from workspaces where code='HHC'`))[0].id;
    const svc = Object.fromEntries((await rows(`select code, id from services where workspace_id = $1 and code in
      ('NURSE-12H', 'CARETAKER-12H', 'OXY-CONC')`, [ws])).map((r) => [r.code, r.id]));
    expect(Object.keys(svc)).toHaveLength(3);

    const coord = '22222222-2222-2222-2222-222222222222';
    const owner = '55555555-5555-5555-5555-555555555555';
    for (const [id, name, role] of [[coord, 'Farhan investigator', 'investigator'], [owner, 'Priya Agent', 'agent']]) {
      await db.query(`insert into profiles(id, workspace_id, full_name, role) values ($1, $2, $3, $4)`, [id, ws, name, role]);
    }

    let n = 0;
    async function newCase({ stage = 'deployment', investigator = coord, ownerId = null, lines = [], reqStart = null, reqEnd = null, dm = null, mobile = true }) {
      n++;
      const [{ id: pid }] = await rows(`insert into patients(workspace_id, full_name, mobile) values ($1, $2, $3) returning id`,
        [ws, `Renewal Patient ${n}`, mobile ? `98200200${String(n).padStart(2, '0')}` : null]);
      const [{ id }] = await rows(`insert into cases(workspace_id, patient_id, owner_id, investigator_id, stage, requested_service_start_on,
          requested_service_end_on, decision_maker_mobile) values ($1, $2, $3, $4, 'pricing', $5, $6, $7) returning id`,
        [ws, pid, ownerId, investigator, reqStart, reqEnd, dm]);
      const items = [];
      for (const l of lines) {
        const [it] = await rows(`insert into case_items(case_id, service_id, period_days, service_start_on, qty) values ($1, $2, $3, $4, 1) returning id`,
          [id, svc[l.code], l.days ?? null, l.start ?? null]);
        items.push(it.id);
      }
      await db.exec('set session_replication_role = replica');
      await rows(`update cases set stage = $2 where id = $1`, [id, stage]);
      await db.exec('set session_replication_role = origin');
      return { id, items, pid };
    }

    const scan = async (at) => {
      await db.exec("select set_config('request.jwt.claim.role', 'service_role', false)");
      try { return (await rows(`select service_renewal_scan($1::timestamptz) n`, [at]))[0].n; }
      finally { await db.exec("select set_config('request.jwt.claim.role', '', false)"); }
    };
    const cbs = async (c) => rows(`select cb.reason, cb.number, cb.assigned_to, cb.patient_id, cb.status, cb.notes, cb.due_at::text due
      from service_renewal_calls r join callbacks cb on cb.id = r.callback_id where r.case_id = $1 order by r.end_on`, [c.id]);
    const day = (d) => `2026-11-${String(d).padStart(2, '0')} 11:00+05:30`;

    // 8-day nursing service 1 Nov to 8 Nov: called on 6 Nov (day 6), not before
    const A = await newCase({ lines: [{ code: 'NURSE-12H', days: 8, start: '2026-11-01' }] });
    expect((await rows(`select service_end_on::text e from case_items where id = $1`, [A.items[0]]))[0].e).toBe('2026-11-08');
    const [{ case_no: caseNoA }] = await rows(`select case_no from cases where id = $1`, [A.id]);
    expect(await scan(day(5))).toBe(0);
    expect(await scan(day(6))).toBe(1); // WhatsApp fires (2 days before)
    expect(await scan(day(7))).toBe(1); // callback fires (1 day before)
    let a = await cbs(A);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ reason: 'renewal', number: '+919820020001', assigned_to: coord, patient_id: A.pid, status: 'pending' });
    expect(a[0].notes).toBe(`Service renewal · ${caseNoA} · service ends tomorrow (08 Nov 2026). Ask the family whether to continue, then update the service period on the case.`);
    expect(new Date(a[0].due).toISOString()).toBe('2026-11-07T18:30:00.000Z'); // end of 7 Nov in IST
    const [{ service_name: nurseName }] = await rows(`select service_name from case_items where id = $1`, [A.items[0]]);
    expect(await rows(`select summary from interactions where case_id = $1 and summary like 'Renewal call%'`, [A.id]))
      .toEqual([{ summary: `Renewal call scheduled · ${nurseName} ends tomorrow (08 Nov 2026)` }]);
    // again on the same day and up to the end: nothing new
    expect(await scan(day(7))).toBe(0);
    expect(await scan(day(8))).toBe(0);

    // the service extended to a new end date: a new renewal call for it
    await db.exec('set session_replication_role = replica');
    await rows(`update case_items set period_days = 15 where id = $1`, [A.items[0]]);
    await db.exec('set session_replication_role = origin');
    expect(await scan(day(13))).toBe(1); // WhatsApp fires (2 days before new end)
    expect(await scan(day(14))).toBe(1); // callback fires (1 day before new end)
    expect((await cbs(A)).map((x) => x.notes.split(' (')[1].slice(0, 11))).toEqual(['08 Nov 2026', '15 Nov 2026']);

    // a case first booked after its call day still gets the call before the end; never after the end
    const L = await newCase({ lines: [{ code: 'CARETAKER-12H', days: 7, start: '2026-11-10' }] }); // ends 16 Nov
    expect(await scan(day(17))).toBe(0);
    expect(await cbs(L)).toEqual([]);

    // a short service never gets a call before it starts: 2 days from 20 Nov (ends 21 Nov) is called on 20 Nov
    const Sh = await newCase({ lines: [{ code: 'NURSE-12H', days: 2, start: '2026-11-20' }] });
    expect(await scan(day(19))).toBe(0); // service starts 20 Nov, WhatsApp not before start
    expect(await scan(day(20))).toBeGreaterThanOrEqual(1); // WhatsApp + callback fire on start day
    expect((await cbs(Sh))[0].notes).toContain('ends tomorrow (21 Nov 2026)');

    // no dated service line: the requested end date on the enquiry, called the decision maker
    const R = await newCase({ investigator: null, ownerId: owner, reqStart: '2026-11-01', reqEnd: '2026-11-24', dm: '+919876500001' });
    // products and unbooked or finished cases: never
    const P = await newCase({ lines: [{ code: 'OXY-CONC', days: 7, start: '2026-11-16' }] });
    const stages = [];
    for (const stage of ['enquiry', 'pricing', 'closed', 'cancelled']) stages.push(await newCase({ stage, lines: [{ code: 'NURSE-12H', days: 7, start: '2026-11-16' }] }));
    expect(await scan(day(22))).toBe(1); // WhatsApp fires (2 days before)
    expect(await scan(day(23))).toBe(1); // callback fires (1 day before)
    expect((await cbs(R))[0]).toMatchObject({ number: '+919876500001', assigned_to: owner });
    expect(await cbs(P)).toEqual([]);
    for (const s of stages) expect(await cbs(s)).toEqual([]);

    // a dated service line wins over the requested end date
    const W = await newCase({ reqEnd: '2026-11-29', lines: [{ code: 'NURSE-12H', days: 7, start: '2026-11-20' }] }); // line ends 26 Nov
    expect(await scan(day(24))).toBe(1); // WhatsApp fires (2 days before line end)
    expect(await scan(day(25))).toBe(1); // callback fires (1 day before line end)
    expect(await scan(day(27))).toBe(0);
    expect((await cbs(W))).toHaveLength(1);

    // no number anywhere: no callback, a timeline note, not retried every minute
    const N = await newCase({ mobile: false, reqEnd: '2026-11-27' });
    expect(await scan(day(25))).toBe(1); // WhatsApp fires (2 days before)
    expect(await scan(day(25))).toBe(0);
    expect(await rows(`select callback_id from service_renewal_calls where case_id = $1`, [N.id])).toEqual([{ callback_id: null }]);
    expect(await scan(day(26))).toBe(1); // callback step fires for N (or another case)
    expect((await rows(`select summary from interactions where case_id = $1 and summary like 'Renewal call%'`, [N.id]))[0].summary)
      .toMatch(/^Renewal call not scheduled · no mobile number/);

    // days from settings (0 = the last day); invalid values fall back to 1
    await rows(`update workspaces set settings = coalesce(settings, '{}'::jsonb) || '{"renewal_call_days_before": 0}'::jsonb where id = $1`, [ws]);
    const Z = await newCase({ lines: [{ code: 'NURSE-12H', days: 7, start: '2026-11-22' }] }); // ends 28 Nov
    expect(await scan(day(27))).toBe(1); // WhatsApp fires (2 days before)
    expect(await scan(day(28))).toBe(1); // callback fires (0 days before = end day)
    for (const bad of ['"x"', '99', '1.5', '-1']) {
      await rows(`update workspaces set settings = settings || jsonb_build_object('renewal_call_days_before', $2::jsonb) where id = $1`, [ws, bad]);
      expect((await rows(`select renewal_call_days($1) d`, [ws]))[0].d).toBe(1);
    }
    expect((await cbs(Z))).toHaveLength(1);

    // system only, and not callable by the Worker's user role
    await expect(db.query(`select service_renewal_scan()`)).rejects.toThrow(/System only/);
    expect((await rows(`select has_function_privilege('caredesk_app', 'public.service_renewal_scan(timestamptz)', 'EXECUTE') ok`))[0].ok).toBe(false);

    // the minute cron runs it inside working hours
    expect((await rows(`select prosrc from pg_proc where proname = 'cron_minute' and pronargs = 2`))[0].prosrc).toContain('service_renewal_scan()');
  } finally {
    await db.close();
  }
}, 120000);
