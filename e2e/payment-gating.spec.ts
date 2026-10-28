import { test, expect } from '@playwright/test';
import { assertLocalTest, blockLive, localUsers, openAs, pick, rpc, select, type LocalUser } from './local';
import { join } from 'node:path';

const ARTIFACT_DIR = 'C:/Users/DELL/.gemini/antigravity/brain/c65419d1-e032-46f1-bde3-97d51e2285b7';
const localInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

test('Change A: field visit completion gated by payment with live due sync', async ({ page, request }) => {
  test.setTimeout(180_000);
  await assertLocalTest(request);
  const liveHits = await blockLive(page);

  const users = await localUsers(request);
  const agent = pick(users, 'agent', 'Priya Nair');
  const coordinator = pick(users, 'coordinator');
  const field = pick(users, 'field_staff', 'Deepak Pawar');

  const stamp = Date.now().toString().slice(-6);
  const patient = `Visit Test ${stamp}`;
  const mobile = `97${stamp}${Math.floor(10 + Math.random() * 89)}`;
  const slot = new Date(Date.now() + 150 * 60_000);

  // 1. Create enquiry as agent
  await openAs(page, agent, '/console');
  const form = page.locator('.panel', { has: page.getByRole('heading', { name: 'New enquiry' }) });
  await form.getByRole('textbox', { name: /^Patient name/ }).fill(patient);
  await form.getByRole('textbox', { name: /^Age/ }).fill('55');
  await form.getByRole('textbox', { name: /^Patient mobile/ }).fill(mobile);
  await form.getByRole('textbox', { name: /^Address/ }).fill('Flat 101, Sea View Apartments');
  await form.getByRole('textbox', { name: /^Locality/ }).fill('Bandra West');
  await form.getByRole('textbox', { name: /^Pincode/ }).fill('400050');
  await form.getByRole('textbox', { name: /^Request note/ }).fill('Home ECG');
  const branch = form.locator('label.f', { hasText: 'Hinduja branch' }).getByRole('button').first();
  if (await branch.isVisible()) await branch.click();
  await form.locator('.consent-box input[type=checkbox]').check();
  await form.getByRole('button', { name: 'Create enquiry', exact: true }).click();

  await page.waitForURL(/\/cases\/[0-9a-f-]{36}$/);
  const caseId = page.url().split('/cases/')[1];

  // Advance to Pricing
  const gate = page.locator('.panel', { has: page.getByRole('heading', { name: /^Stage gate · / }) });
  await gate.getByRole('button', { name: 'Advance to Pricing' }).click();

  // Add ECG service
  const service = page.getByLabel('Rate card service');
  const ecg = service.locator('option', { hasText: /ECG/ }).filter({ hasNotText: 'not priced' }).first();
  await service.selectOption(await ecg.getAttribute('value'));
  await page.getByRole('button', { name: 'Add service' }).click();
  await page.getByRole('button', { name: 'Send quote', exact: true }).click();
  await gate.getByRole('button', { name: 'Advance to Booking' }).click();

  // Booking
  await openAs(page, coordinator, `/cases/${caseId}`);
  const booking = page.locator('.panel', { has: page.getByRole('heading', { name: 'Booking' }) });
  await booking.locator('input[type=datetime-local]').fill(localInput(slot));
  await booking.getByLabel('Coordinator').selectOption(coordinator.id);
  await booking.getByRole('button', { name: 'Confirm booking' }).click();
  await gate.getByRole('button', { name: 'Advance to Deployment' }).click();

  // Assign field staff
  await rpc<string>(request, coordinator, 'assign_staff', {
    p_case: caseId, p_staff: field.id, p_task: 'visit', p_eta: slot.toISOString(),
  });

  // 2. Open My Visits as field staff in mobile viewport
  await page.setViewportSize({ width: 390, height: 844 });
  await openAs(page, field, '/my-visits');

  // Find the visit card
  let visitCard = page.locator('.mv-card', { hasText: patient });
  if (!await visitCard.isVisible()) {
    const upcomingTab = page.getByRole('tab', { name: /Upcoming/i });
    if (await upcomingTab.isVisible()) {
      await upcomingTab.click();
      visitCard = page.locator('.mv-card', { hasText: patient });
    }
  }
  await expect(visitCard).toBeVisible({ timeout: 15_000 });
  await visitCard.click();

  // Step 1: Start travel
  const travelBtn = page.getByRole('button', { name: /Start travel|Start journey/i });
  await expect(travelBtn).toBeVisible({ timeout: 10_000 });
  await travelBtn.click();

  // Step 2: Check in
  const checkinBtn = page.getByRole('button', { name: /Check in here|Reached address/i });
  await expect(checkinBtn).toBeVisible({ timeout: 10_000 });
  await checkinBtn.click();

  // Step 3: Fill checklist
  await page.getByLabel('Consent taken (digital)').check();
  await page.getByLabel('Patient ID verified').check();
  await page.getByLabel('Home visit done').check();

  // Step 5: Tick patient signoff
  await page.getByLabel('Patient or family confirmed the visit was completed').check();

  // Verify Payment pending warning and Complete visit button disabled
  const pendingWarning = page.getByText(/Payment pending:.*due\. Collect payment before completing\./);
  await expect(pendingWarning).toBeVisible();
  const completeBtn = page.getByRole('button', { name: 'Complete visit' });
  await expect(completeBtn).toBeDisabled();

  // Screenshot 1: Complete visit blocked with payment pending notice
  await page.screenshot({ path: join(ARTIFACT_DIR, 'screenshot_1_payment_pending_blocked.png'), fullPage: true });

  // Step 4: Record payment
  const txnInput = page.getByLabel(/Txn reference/);
  await txnInput.fill('UPI-TEST-998877');
  await page.getByRole('button', { name: 'Record payment' }).click();

  // Verify live sync: Due drops to 0, Payment pending warning disappears, Complete visit enables
  await expect(page.getByText(/Nothing due ·.*collected/)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/Payment pending/)).toHaveCount(0);
  await expect(completeBtn).toBeEnabled();

  // Screenshot 2: Payment recorded, amount due 0, Complete visit enabled
  await page.screenshot({ path: join(ARTIFACT_DIR, 'screenshot_2_payment_recorded_enabled.png'), fullPage: true });

  // Complete visit
  await completeBtn.click();

  // Verify visit is marked completed
  await expect(page.getByText(/Completed.*sign-off yes/)).toBeVisible({ timeout: 10_000 });

  // Screenshot 3: Visit completed successfully
  await page.screenshot({ path: join(ARTIFACT_DIR, 'screenshot_3_visit_completed.png'), fullPage: true });

  expect(liveHits).toEqual([]);
});
