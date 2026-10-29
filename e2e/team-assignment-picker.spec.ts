import { test, expect } from '@playwright/test';
import { assertLocalTest, blockLive, localUsers, openAs, pick, rpc, type LocalUser } from './local';

const ARTIFACT_DIR = 'C:/Users/DELL/.gemini/antigravity/brain/c65419d1-e032-46f1-bde3-97d51e2285b7';
const localInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

test('Change B Slice 3: Coordinator assignment picker prioritizes own team', async ({ page, request }) => {
  test.setTimeout(180_000);
  page.on('pageerror', (err) => console.log('BROWSER UNCAUGHT ERROR:', err.message, err.stack));
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.log('BROWSER CONSOLE ERROR:', msg.text());
  });
  await assertLocalTest(request);
  const liveHits = await blockLive(page);

  const users = await localUsers(request);
  const agent = pick(users, 'agent', 'Priya Nair');
  const supervisor = pick(users, 'supervisor');
  const coordinator = pick(users, 'coordinator', 'Farhan Shaikh');
  const fieldStaffList = users.filter((u) => ['field_staff', 'nurse', 'phlebotomist', 'physiotherapist'].includes(u.role));
  const teamMember = users.find((u) => u.full_name === 'Imran Qureshi') || fieldStaffList[0]; // will be assigned to coordinator's team
  const otherStaff = fieldStaffList.find((u) => u.id !== teamMember.id) || fieldStaffList[1]; // will not be in coordinator's team

  // 1. Establish staff hierarchy: supervisor -> coordinator -> teamMember
  await rpc(request, supervisor, 'assign_reporting', {
    p_staff: coordinator.id,
    p_manager: supervisor.id,
    p_reason: 'Assign coordinator to supervisor',
  });
  if (teamMember) {
    await rpc(request, supervisor, 'assign_reporting', {
      p_staff: teamMember.id,
      p_manager: coordinator.id,
      p_reason: 'Assign team member to coordinator',
    });
  }

  // 2. Create case and advance to deployment
  const stamp = Date.now().toString().slice(-6);
  const patient = `Picker Test ${stamp}`;
  const mobile = `98${stamp}${Math.floor(10 + Math.random() * 89)}`;
  const slot = new Date(Date.now() + 150 * 60_000);

  // Create enquiry as agent
  await openAs(page, agent, '/console');
  const form = page.locator('.panel', { has: page.getByRole('heading', { name: 'New enquiry' }) });
  await form.getByRole('textbox', { name: /^Patient name/ }).fill(patient);
  await form.getByRole('textbox', { name: /^Age/ }).fill('62');
  await form.getByRole('textbox', { name: /^Patient mobile/ }).fill(mobile);
  await form.getByRole('textbox', { name: /^Address/ }).fill('12 Sunrise Villa, Khar');
  await form.getByRole('textbox', { name: /^Locality/ }).fill('Khar West');
  await form.getByRole('textbox', { name: /^Pincode/ }).fill('400052');
  await form.getByRole('textbox', { name: /^Request note/ }).fill('Team assignment test');
  const branch = form.locator('label.f', { hasText: 'Hinduja branch' }).getByRole('button').first();
  if (await branch.isVisible()) await branch.click();
  await form.locator('.consent-box input[type=checkbox]').check();
  await form.getByRole('button', { name: 'Create enquiry', exact: true }).click();

  await page.waitForURL(/\/cases\/[0-9a-f-]{36}$/);
  const caseId = page.url().split('/cases/')[1];

  // Stage gate: advance to Pricing
  const gate = page.locator('.panel', { has: page.getByRole('heading', { name: /^Stage gate · / }) });
  await expect(gate.getByText('Ready', { exact: true })).toBeVisible({ timeout: 10_000 });
  await gate.getByRole('button', { name: 'Advance to Pricing' }).click();
  await expect(page.getByRole('heading', { name: 'Stage gate · Pricing' })).toBeVisible({ timeout: 10_000 });

  // Add service and send quote
  const service = page.getByLabel('Rate card service');
  const ecg = service.locator('option', { hasText: /ECG/ }).filter({ hasNotText: 'not priced' }).first();
  await service.selectOption(await ecg.getAttribute('value'));
  await page.getByRole('button', { name: 'Add service' }).click();
  await expect(page.locator('.cd-totals .grand')).not.toContainText('₹0');

  await page.getByRole('button', { name: 'Send quote', exact: true }).click();
  await expect(gate.locator('li', { hasText: 'Quote sent on approved template' }).getByText('Met')).toBeVisible({ timeout: 10_000 });
  await expect(gate.getByText('Ready', { exact: true })).toBeVisible({ timeout: 10_000 });
  await gate.getByRole('button', { name: 'Advance to Booking' }).click();
  await expect(page.getByRole('heading', { name: 'Stage gate · Booking' })).toBeVisible({ timeout: 10_000 });

  // Booking as coordinator
  await openAs(page, coordinator, `/cases/${caseId}`);
  await expect(page.getByRole('heading', { name: 'Stage gate · Booking' })).toBeVisible({ timeout: 10_000 });
  const booking = page.locator('.panel', { has: page.getByRole('heading', { name: 'Booking' }) });
  await booking.locator('input[type=datetime-local]').fill(localInput(slot));
  await booking.getByLabel('Coordinator').selectOption(coordinator.id);
  await booking.getByRole('button', { name: 'Confirm booking' }).click();
  await expect(booking.getByText('Confirmed', { exact: true })).toBeVisible({ timeout: 10_000 });

  await expect(gate.getByText('Ready', { exact: true })).toBeVisible({ timeout: 10_000 });
  await gate.getByRole('button', { name: 'Advance to Deployment' }).click();
  await expect(page.getByRole('heading', { name: 'Stage gate · Deployment' })).toBeVisible({ timeout: 10_000 });

  // 3. Open Field panel Assign modal
  const fieldPanel = page.locator('.panel', { has: page.getByRole('heading', { name: 'Field visit' }) });
  const assignBtn = fieldPanel.getByRole('button', { name: 'Assign' });
  await expect(assignBtn).toBeVisible({ timeout: 15_000 });
  await assignBtn.click();

  // 4. Verify Assign Modal has [My team] on the team member and it is listed first
  const assignModalHeading = page.getByRole('heading', { name: /^Assign field staff/ });
  await expect(assignModalHeading).toBeVisible();

  const staffSelect = page.getByLabel(/Staff with .* skill/i);
  await expect(staffSelect).toBeVisible();

  // Verify the options: teamMember has '[My team]' tag
  const teamOption = staffSelect.locator('option', { hasText: `[My team] ${teamMember.full_name}` });
  await expect(teamOption).toBeAttached();

  // Verify default selected value is teamMember.id
  await expect(staffSelect).toHaveValue(teamMember.id);

  // Take Screenshot 1: Assignment picker with [My team] prioritization
  await page.screenshot({ path: `${ARTIFACT_DIR}/screenshot_b3_team_assignment_picker.png` });

  // 5. Submit assignment
  const modalAssignBtn = page.getByRole('dialog').getByRole('button', { name: 'Assign', exact: true });
  await modalAssignBtn.click();
  await expect(assignModalHeading).not.toBeVisible();

  // Verify the assignment appears in the Field panel
  await expect(fieldPanel.getByText(teamMember.full_name).first()).toBeVisible({ timeout: 10_000 });

  // Take Screenshot 2: Assigned to team member
  await page.screenshot({ path: `${ARTIFACT_DIR}/screenshot_b3_assigned_to_team_member.png` });

  expect(liveHits).toHaveLength(0);
});
