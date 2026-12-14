// Quote and Terms & Conditions: admin upload, single-use 24-hour customer links, online acceptance, owner popup,
// the patient's details filled in on the Terms form, the Care@Home wording.
import { test, expect } from 'vitest';
import { createTestDb } from './pglite.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

const dir = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');
const PDF_B64 = Buffer.from('%PDF-1.4\n% test terms\n%%EOF\n').toString('base64');
const newHash = () => createHash('sha256').update(randomBytes(32).toString('hex')).digest('hex');

test('quote and terms: upload, issue, accept, reject, expiry, supersede, review, popup', { timeout: 180000 }, async () => {
  const db = await createTestDb();
  try {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(dir, f), 'utf8'));

    const ws = (await db.query(`select id from workspaces where code = 'HHC'`)).rows[0].id;
    const prov = Object.fromEntries((await db.query(`select id, code from providers where workspace_id = $1`, [ws])).rows.map((p) => [p.code, p.id]));
    const uid = (n) => `81000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const users = { agent1: uid(1), agent2: uid(2), coord1: uid(3), admin: uid(4), administrator: uid(5) };
    await db.query(
      `insert into profiles (id, workspace_id, role, full_name, email, active) values
        ($1, $6, 'agent', 'Agent One', 'qa1@example.com', true),
        ($2, $6, 'agent', 'Agent Two', 'qa2@example.com', true),
        ($3, $6, 'coordinator', 'Coord One', 'qc1@example.com', true),
        ($4, $6, 'admin', 'Platform Admin', 'qad@example.com', true),
        ($5, $6, 'administrator', 'Administrator', 'qadm@example.com', true)`,
      [users.agent1, users.agent2, users.coord1, users.admin, users.administrator, ws]);
    await db.query(`update workspaces set settings = settings || jsonb_build_object('default_coordinator_id', $1::text) where id = $2`, [users.coord1, ws]);

    const svc = (await db.query(`select id from services where workspace_id = $1 and active and price > 0 and category in ('nursing','icu') order by code limit 1`, [ws])).rows[0]
      || (await db.query(`select id from services where workspace_id = $1 and active and price > 0 order by code limit 1`, [ws])).rows[0];
    const tplWa = (await db.query(`select id from templates where code = 'T-03' and status = 'approved' limit 1`)).rows[0].id;
    const tplMail = (await db.query(`select id, kind from templates where code = 'T-12' and workspace_id = $1`, [ws])).rows[0];
    expect(tplMail.kind).toBe('email');

    async function as(who, sql, params = []) {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)`, [users[who]]);
      await db.exec('set role caredesk_app');
      try { return await db.transaction(async (tx) => (await tx.query(sql, params)).rows); } finally { await db.exec('reset role'); }
    }
    async function system(sql, params = []) {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claim.sub', '', false), set_config('request.jwt.claim.role', 'service_role', false)`);
      try { return await db.transaction(async (tx) => (await tx.query(sql, params)).rows); }
      finally { await db.query(`select set_config('request.jwt.claim.role', '', false)`); }
    }
    async function expectErr(fn, match) {
      let err = null;
      try { await fn(); } catch (e) { err = e; }
      expect(err?.message || '').toMatch(match);
    }

    async function quotedCase(mobile) {
      const [{ res: enq }] = await as('agent1', `select create_enquiry($1::jsonb) as res`, [JSON.stringify({
        patient: { full_name: 'Patient ' + mobile, mobile, address: '10 Hill Road', pincode: '400050' },
        caller_name: 'Caller ' + mobile, caller_mobile: mobile, service_location: 'home', consent: true,
        service_ids: [svc.id], service_days: { [svc.id]: 5 },
      })]);
      const cid = enq.case_id;
      await db.query(`insert into calls(workspace_id, direction, customer_number, status, case_id) values ($1,'inbound',$2,'completed',$3)`, [ws, '+91' + mobile, cid]);
      await as('coord1', `select coordinator_complete_review($1, $2::jsonb)`, [cid, JSON.stringify({ outcome: 'confirm_service' })]);
      await as('agent1', `select advance_case($1, null)`, [cid]);
      await db.query(`insert into case_referrals(workspace_id, case_id, provider_id, categories, status, auto, created_by) values ($1, $2, $3, '{"nursing"}', 'new', true, $4) on conflict (case_id, provider_id) do nothing`, [ws, cid, prov.BMM, users.agent1]);
      await db.query(`update case_items set partner_id = $1 where case_id = $2`, [prov.BMM, cid]);
      return cid;
    }
    async function sendWithTerms(cid, tpl, channel) {
      const hash = newHash();
      const [{ r }] = await as('agent1', `select send_quote($1, $2) as s, quote_terms_issue($1, $3, $4) as r`, [cid, tpl, hash, channel]);
      return { hash, r };
    }

    // ---- Terms upload: platform admin / administrator only, PDF only, newest active ----
    await expectErr(() => as('agent1', `select upload_terms_document('T', 't.pdf', $1)`, [PDF_B64]), /Only the platform admin or an administrator/);
    await expectErr(() => as('admin', `select upload_terms_document('T', 't.txt', $1)`, [Buffer.from('hello world').toString('base64')]), /Upload a PDF/);
    const [{ r: up1 }] = await as('admin', `select upload_terms_document('Homecare Terms', 'terms.pdf', $1) as r`, [PDF_B64]);
    expect(up1.version).toBe(1);

    // no terms in another workspace yet -> issue refused there is covered by "No Terms" below; here a second version
    const [{ r: up2 }] = await as('administrator', `select upload_terms_document('Homecare Terms v2', 'terms2.pdf', $1) as r`, [PDF_B64]);
    expect(up2.version).toBe(2);
    const [{ r: up3 }] = await as('admin', `select upload_terms_document('Terms', 't.pdf', $1, '{"fields":[]}'::jsonb) as r`, [PDF_B64]);
    expect((await as('agent1', `select prefills from v_terms_documents where id = $1`, [up3.id]))[0].prefills).toBe(true);
    await db.query(`delete from terms_documents where id = $1`, [up3.id]);
    await db.query(`update terms_documents set is_active = true where id = $1`, [up2.id]);
    const docs = await as('agent1', `select version, is_active from v_terms_documents order by version`);
    expect(docs).toEqual([{ version: 1, is_active: false }, { version: 2, is_active: true }]);
    const [mime] = (await db.query(`select mime_b64 from terms_documents where version = 2 and workspace_id = $1`, [ws])).rows;
    expect(mime.mime_b64.replace(/\r\n/g, '')).toBe(PDF_B64);

    // ---- Accept: moves to Booking, terms version recorded, owner popup ----
    const cA = await quotedCase('9820300001');
    const { hash: hA, r: issued } = await sendWithTerms(cA, tplMail.id, 'email');
    expect(issued.terms_version).toBe(2);
    // the patient's details for the Terms form are kept with the link, and never reach the agent's browser
    const [{ fill_values }] = (await db.query(`select fill_values from quote_acceptances where token_hash = $1`, [hA])).rows;
    expect(fill_values).toMatchObject({ patient_name: 'Patient 9820300001', representative: 'Caller 9820300001' });
    expect(fill_values.address).toMatch(/^10 Hill Road.*400050$/);
    expect(fill_values.mobile).toContain('9820300001');
    expect(JSON.stringify(issued)).not.toContain('Patient 9820300001');
    await expectErr(() => as('agent1', `select quote_terms_fields($1)`, [cA]), /permission denied/);
    // CareDesk's own patient number is not a hospital UHID; a patient who decides for themself is not their own representative
    expect(fill_values.uhid).toBeUndefined();
    await db.query(`update cases set decision_maker_name = 'Patient', decision_maker_relation = 'self', caller_relation = 'self' where id = $1`, [cA]);
    const [{ f: own }] = (await db.query(`select quote_terms_fields($1) as f`, [cA])).rows;
    expect(own.representative).toBeUndefined();
    expect(own.representative_contact).toBeUndefined();
    // the e-mail wording: to the patient, Care@Home, acceptance only
    const [{ t: mailText }] = await as('agent1', `select render_template($1, $2) as t`, [tplMail.id, cA]);
    expect(mailText).toMatch(/^Dear Patient 9820300001\n\nThank you for choosing Care@Home\.\nReference: HHC-/);
    expect(mailText).not.toMatch(/reject|home ?care|secondmedic/i);
    const exp = new Date(issued.expires_at).getTime() - Date.now();
    expect(exp).toBeGreaterThan(23.5 * 3600e3);
    expect(exp).toBeLessThan(24.5 * 3600e3);

    // users cannot call the system-only functions
    await expectErr(() => as('agent1', `select quote_terms_open($1)`, [hA]), /permission denied/);
    await expectErr(() => as('agent1', `select quote_terms_respond($1,'accepted','A','Self',null,null)`, [hA]), /permission denied/);
    // and never see the token hash
    await expectErr(() => as('agent1', `select token_hash from v_quote_acceptances`), /token_hash/);

    const [{ r: opened }] = await system(`select quote_terms_open($1) as r`, [hA]);
    expect(opened.state).toBe('pending');
    expect(opened.terms_version).toBe(2);
    expect(opened.items.length).toBeGreaterThan(0);
    expect(JSON.stringify(opened)).not.toContain('Patient 9820300001');

    const [{ r: bad }] = await system(`select quote_terms_respond($1,'accepted','A','Self',null,null) as r`, [hA]);
    expect(bad.error).toBe('bad_request');
    const [{ r: ok }] = await system(`select quote_terms_respond($1,'accepted','Ravi Kumar','Son',null,null) as r`, [hA]);
    expect(ok).toMatchObject({ ok: true, status: 'accepted', needs_review: false });
    const [caseA] = (await db.query(`select stage, quote_response, signoff_mode, signoff_by_name, owner_id from cases where id = $1`, [cA])).rows;
    expect(caseA).toMatchObject({ stage: 'booking', quote_response: 'accepted', signoff_mode: 'email', signoff_by_name: 'Ravi Kumar' });
    const [accA] = await as('agent1', `select status, accepted_by_name, accepted_relationship, terms_version, needs_review from v_quote_acceptances where case_id = $1`, [cA]);
    expect(accA).toMatchObject({ status: 'accepted', accepted_by_name: 'Ravi Kumar', accepted_relationship: 'Son', terms_version: 2, needs_review: false });
    const notesA = (await db.query(`select user_id, kind, title, link from notifications where kind = 'quote_response' and link = $1`, ['/cases/' + cA])).rows;
    expect(notesA).toHaveLength(1);
    expect(notesA[0].user_id).toBe(caseA.owner_id || users.agent1);
    expect(notesA[0].title).toMatch(/ACCEPTED the quote and terms/);
    // single use
    const [{ r: again }] = await system(`select quote_terms_respond($1,'rejected',null,null,'price',null) as r`, [hA]);
    expect(again).toMatchObject({ error: 'answered', status: 'accepted' });

    // ---- Reject on WhatsApp: recorded as declined, persuade attempt, stays in Pricing ----
    const cR = await quotedCase('9820300002');
    const { hash: hR } = await sendWithTerms(cR, tplWa, 'whatsapp');
    const [{ r: badReason }] = await system(`select quote_terms_respond($1,'rejected',null,null,'nope',null) as r`, [hR]);
    expect(badReason.error).toBe('bad_request');
    const [{ r: rej }] = await system(`select quote_terms_respond($1,'rejected',null,null,'price','Too costly for us') as r`, [hR]);
    expect(rej).toMatchObject({ ok: true, status: 'rejected', needs_review: false });
    const [caseR] = (await db.query(`select stage, quote_response, quote_decline_reason, persuade_count from cases where id = $1`, [cR])).rows;
    expect(caseR).toMatchObject({ stage: 'pricing', quote_response: 'declined', quote_decline_reason: 'price', persuade_count: 1 });
    const notesR = (await db.query(`select title, body from notifications where kind = 'quote_response' and link = $1`, ['/cases/' + cR])).rows;
    expect(notesR[0].title).toMatch(/REJECTED/);

    // ---- Resend supersedes the older link; expiry; quote changed after sending -> needs review, case not moved ----
    const cS = await quotedCase('9820300003');
    const { hash: old } = await sendWithTerms(cS, tplMail.id, 'email');
    const { hash: fresh } = await sendWithTerms(cS, tplMail.id, 'email');
    expect((await system(`select quote_terms_open($1) as r`, [old]))[0].r.state).toBe('superseded');
    expect((await system(`select quote_terms_respond($1,'accepted','Ravi Kumar','Son',null,null) as r`, [old]))[0].r.error).toBe('superseded');
    expect((await system(`select quote_terms_open($1) as r`, [newHash()]))[0].r.error).toBe('invalid');

    await db.query(`update quote_acceptances set expires_at = now() - interval '1 minute' where token_hash = $1`, [fresh]);
    expect((await system(`select quote_terms_open($1) as r`, [fresh]))[0].r.state).toBe('expired');
    expect((await system(`select quote_terms_respond($1,'accepted','Ravi Kumar','Son',null,null) as r`, [fresh]))[0].r.error).toBe('expired');

    const { hash: changed } = await sendWithTerms(cS, tplMail.id, 'email');
    await db.query(`update quote_acceptances set quote_total = quote_total + 100 where token_hash = $1`, [changed]);
    const [{ r: review }] = await system(`select quote_terms_respond($1,'accepted','Ravi Kumar','Son',null,null) as r`, [changed]);
    expect(review).toMatchObject({ ok: true, status: 'accepted', needs_review: true });
    expect((await db.query(`select stage from cases where id = $1`, [cS])).rows[0].stage).toBe('pricing');
    const notesS = (await db.query(`select body from notifications where kind = 'quote_response' and link = $1`, ['/cases/' + cS])).rows;
    expect(notesS[0].body).toMatch(/Needs your review: The quote changed/);

    // ---- issue needs a sent quote and an active Terms document ----
    const cN = await quotedCase('9820300004');
    await expectErr(() => as('agent1', `select quote_terms_issue($1, $2, 'email')`, [cN, newHash()]), /Send the quote first/);
    await db.query(`update terms_documents set is_active = false where workspace_id = $1`, [ws]);
    await expectErr(() => sendWithTerms(cN, tplMail.id, 'email'), /No Terms & Conditions uploaded/);
  } finally {
    await db.close();
  }
});
