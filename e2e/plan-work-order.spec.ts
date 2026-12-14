import { test, expect } from '@playwright/test';
import { assertLocalTest, blockLive, localUsers, openAs, pick, rpc } from './local';

test.use({ actionTimeout: 20_000 });

// Plan work order (Provider fulfilment): the box shows what was agreed on the case next to the form, and a click outside
// or Esc never throws away what was filled in.
test('Plan work order shows the case details and keeps what was filled in', async ({ page, request }) => {
  test.setTimeout(180_000);
  await assertLocalTest(request);
  const liveHits = await blockLive(page);
  const users = await localUsers(request);
  const who = pick(users, 'supervisor');
  type Lead = { id: string; case_no: string; patient_name: string; provider_name: string; status: string; can_manage: boolean; on_hold: boolean; items: { planned: number; qty: number }[] };
  const { leads } = await rpc<{ leads: Lead[] }>(request, who, 'provider_portal', {});
  const lead = leads.find((l) => l.can_manage && !l.on_hold && ['accepted', 'scheduled', 'dispatched', 'in_progress'].includes(l.status) && l.items.some((i) => i.planned < i.qty))!;
  expect(lead, 'a lead that can be planned in the test data').toBeTruthy();

  await openAs(page, who, `/fulfilment?referral=${lead.id}`);
  const open = page.getByRole('button', { name: 'Plan work order', exact: true }).first();
  await open.click();
  const box = page.getByRole('dialog', { name: new RegExp(lead.case_no) });
  const brief = box.getByRole('region', { name: 'Case details' });
  for (const label of ['Start date & time', 'End date', 'Requirements', /^Selected partners?$/, 'Services', 'Patient', 'Address']) {
    await expect(brief.locator('dt').filter({ hasText: label }).first()).toBeVisible();
  }
  await expect(brief).toContainText(lead.patient_name);
  await expect(brief).toContainText(lead.provider_name);
  await page.screenshot({ path: 'test-results/plan-work-order.png' });

  // nothing filled in yet: a click outside still closes the box
  const outside = () => page.mouse.click(5, 400);
  await outside();
  await expect(box).toHaveCount(0);

  // something filled in: neither a click outside nor Esc closes it
  await open.click();
  await box.getByPlaceholder('Full name').fill('Synthetic Person');
  await outside();
  await expect(page.getByText('Your details are still here')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(box.getByPlaceholder('Full name')).toHaveValue('Synthetic Person');

  // Cancel still closes it
  await box.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(box).toHaveCount(0);
  expect(liveHits).toEqual([]);
});
