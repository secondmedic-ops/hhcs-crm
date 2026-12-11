import { test, expect } from '@playwright/test';
import { assertLocalTest, blockLive, localUsers, openAs, pick, select } from './local';

test.use({ actionTimeout: 20_000 });

// One open case per mobile number (a double click or a later second enquiry never makes a second case), and a case
// passed back to the agent shows a card on the agent's screen, also when CareDesk was in a background tab.
test('One case per mobile number; the agent is told when the case comes back', async ({ page, request }) => {
  test.setTimeout(240_000);
  await assertLocalTest(request);
  const liveHits = await blockLive(page);
  const users = await localUsers(request);
  const agent = pick(users, 'agent');
  const admin = pick(users, 'administrator');
  const services = await select<{ id: string; code: string }>(request, agent, 'services', { active: true });
  const oxygen = services.find((s) => s.code === 'O2-CONC-5L-PHILIPS')!;
  const mobile = `98126${String(Date.now()).slice(-5)}`;

  const fill = async () => {
    const form = page.locator('form', { has: page.getByRole('heading', { name: 'New enquiry', exact: true }) });
    await form.getByLabel(/^Relation to patient/).selectOption('self');
    await form.getByRole('textbox', { name: /^Self name/ }).fill('Synthetic Patient');
    await form.getByRole('textbox', { name: /^Self mobile/ }).fill(mobile);
    await form.getByRole('button').filter({ hasText: /^Hospital$/ }).click();
    const branch = form.locator('[data-field="branch"] .btn-group button').first();
    if (await branch.count()) await branch.click();
    await form.getByLabel('Rate card service category', { exact: true }).selectOption('equipment_hire');
    await form.getByLabel('Rate card product', { exact: true }).selectOption(oxygen.id);
    await form.getByRole('button', { name: '15 days', exact: true }).click();
    await form.getByRole('button', { name: 'Add product', exact: true }).click();
    await form.locator('.consent-box input[type=checkbox]').check();
    return form;
  };
  const mine = () => select<{ id: string; case_no: string; coordinator_id: string }>(request, admin, 'cases', { caller_mobile: `+91${mobile}` }, 'id,case_no,coordinator_id');

  // ---------- double click ----------
  await openAs(page, agent, '/console');
  await expect(page.getByRole('heading', { name: 'New enquiry', exact: true })).toBeVisible({ timeout: 60_000 });
  let form = await fill();
  await form.getByRole('button', { name: 'Create enquiry', exact: true }).dblclick();
  await page.waitForURL(/\/cases\/[0-9a-f-]{36}$/);
  expect((await mine()).length).toBe(1);
  const [made] = await mine();

  // ---------- a second enquiry for the same number, by another agent: refused with a link to the open case ----------
  await openAs(page, users.find((u) => u.role === 'agent' && u.id !== agent.id)!, '/console');
  form = await fill();
  await form.getByRole('button', { name: 'Create enquiry', exact: true }).click();
  const notice = form.getByRole('alert').filter({ hasText: made.case_no });
  await expect(notice).toBeVisible();
  await page.screenshot({ path: 'test-results/one-case-notice.png' });
  expect((await mine()).length).toBe(1);

  // ---------- the coordinator passes the case back to the first agent while the agent's tab is in the background ----------
  await openAs(page, agent, '/cases');
  await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true }));
  const r = await request.post('/api/v1/rpc/coordinator_complete_review', {
    headers: { 'X-Local-User': made.coordinator_id }, data: { p_case: made.id, p: { outcome: 'confirm_service' } },
  });
  expect(r.ok(), await r.text()).toBeTruthy();
  const card = page.getByRole('alertdialog', { name: 'Case passed to you' });
  await expect(card).toContainText(made.case_no, { timeout: 30_000 });
  await page.screenshot({ path: 'test-results/agent-handoff-card.png' });
  await card.getByRole('button', { name: 'Open case' }).click();
  await expect(page).toHaveURL(new RegExp(`/cases/${made.id}$`));
  await expect(card).toHaveCount(0);
  expect(liveHits).toEqual([]);
});
