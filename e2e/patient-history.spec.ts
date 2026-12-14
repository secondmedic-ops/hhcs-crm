import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import postgres from '../cloudflare/node_modules/postgres/src/index.js';
import { assertLocalTest, blockLive, localUsers, openAs, pick } from './local';

test.use({ channel: 'chrome' });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

test('patient summary and history at mobile and desktop for coordinator, agent and provider', async ({ page, request }) => {
  test.setTimeout(900_000);
  await assertLocalTest(request);
  await page.route('**/*', (route) => ['localhost', '127.0.0.1'].includes(new URL(route.request().url()).hostname)
    ? route.continue() : route.abort('blockedbyclient'));
  const liveHits = await blockLive(page);
  // PGlite has one backend; serialize HTTP bootstrap requests on slow local hosts.
  let pending = Promise.resolve();
  await page.route('http://localhost:3100/api/v1/**', (route) => {
    if (new URL(route.request().url()).pathname === '/api/v1/health') return route.continue();
    const job = pending.then(async () => {
      const response = await route.fetch({ timeout: 120_000, maxRedirects: 0 });
      await route.fulfill({ response });
    });
    pending = job.catch(() => {});
    return job;
  });
  const users = await localUsers(request);
  const agent = pick(users, 'agent');
  const coordinator = pick(users, 'coordinator');
  const provider = pick(users, 'provider');
  // Only the disposable local database, after the local API identity check above.
  const sql = postgres({ host: '127.0.0.1', port: 54330, database: 'postgres', username: 'postgres', password: 'postgres', max: 1 });
  const patient = randomUUID(), earlier = randomUUID(), current = randomUUID(), unrelated = randomUUID(), callId = randomUUID();
  const marker = Date.now().toString();
  const earlierNo = 'PD-' + marker + '-1', currentNo = 'PD-' + marker + '-2';
  const mobile = '900' + marker.slice(-7);
  try {
    await sql.begin(async (tx) => {
      // Fixtures bypass workflow side effects; every page read still uses the real Worker and RLS.
      await tx`set local session_replication_role = replica`;
      const [staff] = await tx`select workspace_id, provider_id from profiles where id = ${provider.id}`;
      const [service] = await tx`select id, name, category, code from services where category = 'nursing' limit 1`;
      const [sm] = await tx`select id from providers where workspace_id = ${staff.workspace_id} and code = 'SM'`;
      await tx`insert into patients(id, workspace_id, mrn, full_name, mobile, age, gender, address, pincode)
        values (${patient}, ${staff.workspace_id}, ${'PDH-' + marker}, 'Patient history sample', ${mobile}, 60, 'F', 'Sample address', '400050')`;
      await tx`insert into patients(id, workspace_id, mrn, full_name, mobile)
        values (${unrelated}, ${staff.workspace_id}, ${'PDH-other-' + marker}, 'Unrelated sample', ${'901' + marker.slice(-7)})`;
      for (const [id, no, stage, days] of [[earlier, earlierNo, 'closed', 30], [current, currentNo, 'deployment', 10]]) {
        await tx`insert into cases(id, workspace_id, patient_id, case_no, stage, owner_id, coordinator_id, created_by, created_at, updated_at,
            clinical_notes, requested_service_start_on, requested_service_end_on, total, amount_collected, closed_at)
          values (${id}, ${staff.workspace_id}, ${patient}, ${no}, ${stage}, ${agent.id}, ${coordinator.id}, ${agent.id}, now() - ${days} * interval '1 day', now(),
            ${stage === 'closed' ? 'Earlier sample clinical note' : 'Latest sample clinical note'}, (now() at time zone 'Asia/Kolkata')::date,
            (now() at time zone 'Asia/Kolkata')::date + 13, 1250, 250, ${stage === 'closed' ? new Date().toISOString() : null})`;
        for (const providerId of [staff.provider_id, sm.id]) await tx`insert into case_referrals(workspace_id, case_id, provider_id, status)
          values (${staff.workspace_id}, ${id}, ${providerId}, 'accepted')`;
      }
      await tx`insert into case_items(case_id, service_id, service_code, service_name, category, partner_id, period_days, service_start_on, unit_price, qty, line_total)
        values (${current}, ${service.id}, ${service.code}, 'Sample active nursing service', ${service.category}, ${staff.provider_id}, 14,
          (now() at time zone 'Asia/Kolkata')::date, 1250, 1, 1250)`;
      await tx`insert into patient_assessments(workspace_id, patient_id, case_id, diagnosis, created_by, created_at)
        values (${staff.workspace_id}, ${patient}, ${earlier}, ${tx.json({ primary: 'Earlier sample diagnosis' })}, ${coordinator.id}, now() - interval '5 days'),
          (${staff.workspace_id}, ${patient}, ${current}, ${tx.json({ primary: 'Latest sample diagnosis', secondary: ['Sample finding'] })}, ${coordinator.id}, now() - interval '1 day')`;
      await tx`insert into calls(id, workspace_id, patient_id, case_id, agent_id, direction, status, talk_seconds, ai_summary, started_at)
        values (${callId}, ${staff.workspace_id}, ${patient}, ${earlier}, ${agent.id}, 'inbound', 'completed', 95, 'Sample AI call summary', now() - interval '3 days')`;
      await tx`insert into interactions(workspace_id, patient_id, case_id, channel, direction, summary, occurred_at, call_id)
        values (${staff.workspace_id}, ${patient}, ${earlier}, 'phone', 'inbound', 'Sample phone interaction', now() - interval '3 days', null),
          (${staff.workspace_id}, null, ${current}, 'note', 'internal', 'Sample case-only note', now() - interval '2 days', null),
          (${staff.workspace_id}, ${patient}, ${earlier}, 'note', 'internal', 'Sample callback outcome note', now() - interval '3 days', ${callId})`;
      await tx`insert into payments(workspace_id, case_id, amount, mode, collected_by, collected_at)
        values (${staff.workspace_id}, ${earlier}, 250, 'cash', ${agent.id}, now() - interval '2 days')`;
      await tx`insert into complaints(workspace_id, patient_id, case_id, category, description, opened_at)
        values (${staff.workspace_id}, null, ${earlier}, 'service', 'Sample case-only complaint', now() - interval '4 days')`;
      await tx`insert into case_stage_history(case_id, from_stage, to_stage, changed_at)
        values (${current}, 'booking', 'deployment', now() - interval '2 days')`;
    });
  } finally { await sql.end(); }

  for (const user of [coordinator, agent, provider]) {
    for (const width of [375, 1440]) {
      console.log('Patient history:', user.role, width);
      await page.setViewportSize({ width, height: 900 });
      const queriedTables: string[] = [];
      const observe = (req) => {
        if (req.url().endsWith('/api/v1/batch')) queriedTables.push(...(req.postDataJSON()?.ops || []).map((op) => op.spec?.table).filter(Boolean));
      };
      page.on('request', observe);
      await pending;
      await openAs(page, user, '/patients/' + patient);
      await page.getByRole('button', { name: 'Dismiss', exact: true }).click({ timeout: 1000 }).catch(() => {});
      await expect(page.getByRole('heading', { name: 'Patient history sample', exact: true })).toBeVisible({ timeout: 120_000 });
      const summary = page.locator('.pd-summary');
      const history = page.locator('.pd-history');
      await expect(summary.locator('.panel', { has: page.getByRole('heading', { name: 'Current case', exact: true }) }).getByText(currentNo, { exact: true })).toBeVisible();
      await expect(history.locator('[data-history-type="cases"]')).toHaveCount(2, { timeout: 120_000 });
      await expect(history.getByText('Sample case-only note', { exact: true })).toBeVisible();
      if (user.role === 'provider') await expect(history.getByText('Sample callback outcome note', { exact: true })).toHaveCount(0);
      else await expect(history.getByText('Sample callback outcome note', { exact: true })).toBeVisible();
      await expect(summary.getByText('Sample active nursing service', { exact: true })).toBeVisible();
      await expect(summary.getByText('₹1,000', { exact: true })).toBeVisible();
      await expect(summary.getByText('Latest sample clinical note', { exact: true })).toBeVisible();
      await expect(summary.getByText('Earlier sample clinical note', { exact: true })).toHaveCount(0);
      if (user.role === 'provider') {
        await expect(history.getByRole('button', { name: 'Calls', exact: true })).toHaveCount(0);
        await expect(history.locator('[data-history-type="calls"]')).toHaveCount(0);
        expect(queriedTables).not.toContain('v_calls');
        await expect(page.getByText('Sample AI call summary', { exact: true })).toHaveCount(0);
      } else {
        await expect(summary.getByText('Latest sample diagnosis · Sample finding', { exact: true })).toBeVisible();
        await history.getByRole('button', { name: 'Calls', exact: true }).click();
        await expect(history.getByText('Sample AI call summary', { exact: false })).toBeVisible();
        await expect(history.getByText('1:35 talk time', { exact: false })).toBeVisible();
        await history.getByRole('button', { name: 'Assessments', exact: true }).click();
        await expect(history.locator('[data-history-type="assessments"]')).toHaveCount(2);
        await expect(history.getByText('Assessed by ' + coordinator.full_name, { exact: true }).first()).toBeVisible();
        await history.getByRole('button', { name: 'Payments', exact: true }).click();
        await expect(history.getByText('₹250', { exact: true })).toBeVisible();
      }
      await history.getByRole('button', { name: 'Complaints', exact: true }).click();
      if (user.role === 'provider') await expect(history.getByText('Sample case-only complaint', { exact: true })).toHaveCount(0);
      else await expect(history.getByText('Sample case-only complaint', { exact: true })).toBeVisible();
      await history.getByRole('button', { name: 'Cases', exact: true }).click();
      await expect(history.locator('[data-history-type="stages"]')).toHaveCount(1);
      await history.getByRole('button', { name: 'All', exact: true }).click();
      if (user.role === 'agent') await expect(summary.getByText(mobile, { exact: true })).toHaveCount(0);
      const layout = await page.locator('.pd-layout').evaluate((el) => {
        const [left, right] = Array.from(el.children).map((child) => child.getBoundingClientRect());
        return { stacked: right.top > left.bottom, sideBySide: right.left >= left.right, overflow: document.documentElement.scrollWidth > innerWidth };
      });
      expect(layout.overflow).toBe(false);
      expect(width === 375 ? layout.stacked : layout.sideBySide).toBe(true);
      await page.screenshot({ path: 'test-results/patient-history-' + user.role + '-' + width + '.png', fullPage: true });
      page.off('request', observe);
    }
  }
  expect(liveHits).toEqual([]);
  const denied = await request.post('/api/v1/data/v_calls', { headers: { 'X-Local-User': provider.id }, data: { op: 'select', cols: 'id' } });
  expect(denied.status()).toBe(403);
  const hidden = await request.post('/api/v1/data/v_patients', { headers: { 'X-Local-User': provider.id }, data: { op: 'select', cols: 'id', filters: [{ col: 'id', op: 'eq', val: unrelated }] } });
  expect((await hidden.json()).data).toEqual([]);
  await openAs(page, provider, '/patients');
  // a partner login has no patients screen: it lands on its own leads (the BMM workspace was retired on 8 Dec 2026)
  await expect(page.getByRole('heading', { name: /leads$/ })).toBeVisible();
});
