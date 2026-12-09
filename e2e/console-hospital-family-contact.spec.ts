import { test, expect } from '@playwright/test';
import { assertLocalTest, blockLive, localUsers, openAs, pick, select } from './local';

test.use({ actionTimeout: 20_000 });

// Hospital enquiries no longer ask "Family contact (who HHCS will call)" a second time: the family contact saved on the
// case is the person on the call from the details at the top of the form (the patient's own details when the caller
// is the patient).
for (const who of ['self', 'son'] as const) {
  test(`Hospital enquiry, caller is ${who}: no separate family contact, saved from the details above`, async ({ page, request }) => {
    test.setTimeout(180_000);
    await assertLocalTest(request);
    const liveHits = await blockLive(page);
    const users = await localUsers(request);
    const agent = pick(users, 'agent');
    const admin = pick(users, 'administrator');
    const services = await select<{ id: string; code: string; category: string }>(request, agent, 'services', { active: true });
    const oxygen = services.find((s) => s.code === 'O2-CONC-5L-PHILIPS')!;
    expect(oxygen).toBeTruthy();

    await openAs(page, agent, '/console');
    await expect(page.getByRole('heading', { name: 'New enquiry', exact: true })).toBeVisible({ timeout: 60_000 });
    const form = page.locator('form', { has: page.getByRole('heading', { name: 'New enquiry', exact: true }) });
    const stamp = String(Date.now()).slice(-5);
    const callerName = who === 'self' ? `Synthetic Self Patient ${stamp}` : `Synthetic Son ${stamp}`;
    const callerMobile = `98124${stamp}`;

    await form.getByLabel(/^Relation to patient/).selectOption(who);
    await form.getByRole('textbox', { name: who === 'self' ? /^Self name/ : /^Relative name/ }).fill(callerName);
    await form.getByRole('textbox', { name: who === 'self' ? /^Self mobile/ : /^Relative mobile/ }).fill(callerMobile);
    if (who !== 'self') {
      await form.getByRole('textbox', { name: /^Patient name/ }).fill(`Synthetic Parent ${stamp}`);
      await form.getByRole('textbox', { name: /^Patient mobile/ }).fill(`98125${stamp}`);
    }
    await form.getByRole('button').filter({ hasText: /^Hospital$/ }).click();
    await expect(form.getByText('Patient details (for ward request)', { exact: true })).toBeVisible();
    await expect(form.getByText(/Family contact/)).toHaveCount(0);
    await expect(form.getByText('Contact person name', { exact: true })).toHaveCount(0);
    await expect(form.getByText(/Using relative details from above/)).toHaveCount(0);
    const branch = form.locator('[data-field="branch"] .btn-group button').first();
    if (await branch.count()) await branch.click();

    await form.getByLabel('Rate card service category', { exact: true }).selectOption('equipment_hire');
    await form.getByLabel('Rate card product', { exact: true }).selectOption(oxygen.id);
    await form.getByRole('button', { name: '15 days', exact: true }).click();
    await form.getByRole('button', { name: 'Add product', exact: true }).click();
    await form.locator('.consent-box input[type=checkbox]').check();
    await form.screenshot({ path: `test-results/console-hospital-${who}.png` });
    await form.getByRole('button', { name: 'Create enquiry', exact: true }).click();
    await page.waitForURL(/\/cases\/[0-9a-f-]{36}$/);
    const caseId = page.url().split('/cases/')[1];

    const [saved] = await select<{ service_location: string; decision_maker_name: string; decision_maker_relation: string; decision_maker_mobile: string }>(
      request, admin, 'cases', { id: caseId }, 'service_location,decision_maker_name,decision_maker_relation,decision_maker_mobile');
    expect(saved).toMatchObject({
      service_location: 'hospital',
      decision_maker_name: callerName,
      decision_maker_relation: who,
      decision_maker_mobile: `+91${callerMobile}`,
    });
    expect(liveHits).toEqual([]);
  });
}
