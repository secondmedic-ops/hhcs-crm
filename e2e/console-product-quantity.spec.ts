import { test, expect } from '@playwright/test';
import { assertLocalTest, blockLive, localUsers, openAs, pick, select } from './local';

test.use({ actionTimeout: 20_000 });

for (const width of [375, 1280]) {
  test(`Agent adds and corrects equipment and consumable quantities at ${width}px`, async ({ page, request }) => {
    test.setTimeout(180_000);
    await assertLocalTest(request);
    const liveHits = await blockLive(page);
    const agent = pick(await localUsers(request), 'agent');
    const services = await select<{ id: string; code: string; name: string; category: string }>(request, agent, 'services', { active: true });
    const oxygen = services.find((s) => s.code === 'O2-CONC-5L-PHILIPS')!;
    const consumable = services.find((s) => s.category === 'consumables')!;
    expect(oxygen).toBeTruthy();
    expect(consumable).toBeTruthy();
    await page.setViewportSize({ width, height: 900 });
    await openAs(page, agent, '/console');
    await expect(page.getByRole('heading', { name: 'New enquiry', exact: true })).toBeVisible({ timeout: 60_000 });
    const form = page.locator('form', { has: page.getByRole('heading', { name: 'New enquiry', exact: true }) });
    await form.getByRole('textbox', { name: /^Patient name/ }).fill(`Synthetic quantity test ${width}`);
    await form.getByRole('textbox', { name: /^Patient mobile/ }).fill(`98123${String(Date.now()).slice(-5)}`);
    await form.getByLabel(/^Relation to patient/).selectOption('self');
    await form.getByRole('button').filter({ hasText: /^Home$/ }).click();
    await form.getByLabel('Rate card service category', { exact: true }).selectOption('equipment_hire');
    const product = form.getByLabel('Rate card product', { exact: true });
    await product.selectOption(oxygen.id);
    const oxygenQuantity = form.getByRole('spinbutton', { name: `Quantity for ${oxygen.name}`, exact: true });
    await oxygenQuantity.fill('21');
    await expect(oxygenQuantity).toHaveValue('20');
    await oxygenQuantity.fill('2');
    await form.getByRole('button', { name: '15 days', exact: true }).click();
    await form.getByRole('button', { name: 'Add product', exact: true }).click();
    const selected = form.getByLabel('Selected rate-card products');
    const oxygenLine = selected.locator('.list-row', { hasText: oxygen.name });
    await expect(oxygenLine.getByText('2 units x 15 days', { exact: true })).toBeVisible();
    await oxygenLine.getByRole('spinbutton', { name: `Quantity for ${oxygen.name}`, exact: true }).fill('3');
    await oxygenLine.getByRole('button', { name: `Decrease Quantity for ${oxygen.name}`, exact: true }).click();
    await oxygenLine.getByRole('spinbutton', { name: `Days for ${oxygen.name}`, exact: true }).fill('16');
    await oxygenLine.getByRole('button', { name: 'Decrease days', exact: true }).click();
    await expect(oxygenLine.getByText('2 units x 15 days', { exact: true })).toBeVisible();

    await product.selectOption(consumable.id);
    await expect(form.getByLabel('Manual days', { exact: true })).toHaveCount(0);
    const consumableQuantity = form.getByRole('spinbutton', { name: `Quantity for ${consumable.name}`, exact: true });
    await consumableQuantity.fill('101');
    await expect(consumableQuantity).toHaveValue('100');
    await consumableQuantity.fill('4');
    await form.getByRole('button', { name: 'Add product', exact: true }).click();
    const consumableLine = selected.locator('.list-row', { hasText: consumable.name });
    await consumableLine.getByRole('button', { name: `Increase Quantity for ${consumable.name}`, exact: true }).click();
    await expect(consumableLine.getByText('5 units', { exact: true })).toBeVisible();
    await expect(consumableLine.getByRole('spinbutton', { name: /^Days for/ })).toHaveCount(0);
    expect(await selected.evaluate((el) => el.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
    await selected.screenshot({ path: `test-results/console-products-${width}.png` });

    await form.locator('.consent-box input[type=checkbox]').check();
    await form.getByRole('button', { name: 'Create enquiry', exact: true }).click();
    await page.waitForURL(/\/cases\/[0-9a-f-]{36}$/);
    const caseId = page.url().split('/cases/')[1];
    const lines = await select<{ service_id: string; staff_count: number; qty: string; period_days: number | null }>(request, agent, 'case_items', { case_id: caseId });
    expect(lines.find((it) => it.service_id === oxygen.id)).toMatchObject({ staff_count: 2, period_days: 15 });
    const savedConsumable = lines.find((it) => it.service_id === consumable.id)!;
    expect(Number(savedConsumable.qty)).toBe(5);
    expect(savedConsumable.period_days).toBe(null);
    await expect(page.locator('tr', { hasText: oxygen.name }).first()).toContainText('15');
    await expect(page.locator('tr', { hasText: consumable.name }).first()).toContainText('5');
    expect(liveHits).toEqual([]);
  });
}
