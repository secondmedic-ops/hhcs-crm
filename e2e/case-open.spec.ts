import { test, expect } from '@playwright/test';
import { assertLocalTest, blockLive, localUsers, openAs, pick, select } from './local';

test('opening a case from Cases renders ServicesQuote and VendorSelection without errors', async ({ page, request }) => {
  test.setTimeout(120_000);
  await assertLocalTest(request);
  const liveHits = await blockLive(page);

  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const users = await localUsers(request);
  const agent = pick(users, 'agent', 'Priya Nair');
  const supervisor = pick(users, 'supervisor');

  const cases = await select<{ id: string; case_no: string; stage: string; service_names: string | null }>(
    request,
    agent,
    'v_cases',
    {},
    'id,case_no,stage,service_names',
  );
  const openWithServices = cases.find((c) => ['enquiry', 'pricing'].includes(c.stage) && c.service_names);
  expect(openWithServices, 'expected at least one seeded open case with services').toBeTruthy();

  await test.step('Agent opens Cases and navigates into a case with services', async () => {
    await openAs(page, agent, '/cases');
    const row = page.locator('tr.click', { hasText: openWithServices!.case_no }).first();
    await expect(row).toBeVisible({ timeout: 20_000 });
    await row.click();

    await page.waitForURL(new RegExp(`/cases/${openWithServices!.id}$`));
    await expect(page.getByText('This screen could not open')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: openWithServices!.case_no })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Services & quote' })).toBeVisible();
    await expect(page.getByText('Vendor selection & comparison')).toBeVisible();

    const vendorBtn = page.getByRole('button', { name: /^(Select vendor|Change)$/ }).first();
    await expect(vendorBtn).toBeVisible();
    await vendorBtn.click();

    const modal = page.locator('.modal');
    await expect(modal).toBeVisible();
    const providerSelect = modal.locator('select').first();
    await expect(providerSelect).toBeVisible();
    // Wait for providers query to resolve (not stuck on Loading or error fallback)
    await expect(providerSelect.locator('option')).not.toHaveCount(1, { timeout: 10_000 });
    await modal.getByRole('button', { name: 'Close' }).click();
  });

  await test.step('Supervisor opens a booking/active case with services', async () => {
    const booked = cases.find((c) => ['booking', 'deployment', 'completion'].includes(c.stage) && c.service_names) || openWithServices!;
    await openAs(page, supervisor, `/cases/${booked.id}`);
    await expect(page.getByText('This screen could not open')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: booked.case_no })).toBeVisible();
    await expect(page.getByText('Vendor selection & comparison')).toBeVisible();
  });

  expect(pageErrors).toEqual([]);
  expect(liveHits).toEqual([]);
});
