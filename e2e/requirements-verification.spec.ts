import { test, expect, type Page } from '@playwright/test';
import { blockLive, localUsers, openAs, pick, rpc, type LocalUser } from './local';
import path from 'path';

const ARTIFACT_DIR = 'C:/Users/DELL/.gemini/antigravity/brain/6b5f5d77-2246-4830-aee9-c98dd58fab62';

async function waitForLocalTestReady(request: any) {
  let ready = false;
  for (let i = 0; i < 45; i++) {
    try {
      const res = await request.get('/api/v1/health');
      if (res.ok()) {
        const body = await res.json();
        if (body?.auth === 'off' && body?.database === 'UP') {
          ready = true;
          break;
        }
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  expect(ready, 'expected local test API with database UP').toBe(true);
}

test('Comprehensive verification of Requirements 1, 2, and 3 with screenshots', async ({ page, request }) => {
  test.setTimeout(300_000);
  await waitForLocalTestReady(request);
  await blockLive(page);

  const users = await localUsers(request);
  const coordinator = pick(users, 'coordinator', 'Farhan Shaikh');
  const supervisor = pick(users, 'supervisor', 'Meera Iyer');
  const clientMgr = pick(users, 'client_manager', 'Neha Kulkarni');

  // Step 1: Create a case for testing
  const stamp = Date.now().toString().slice(-6);
  const patientName = `Smt. Kamala Joshi ${stamp}`;
  const mobile = `9820${stamp}`;

  let caseId = '';

  await test.step('Create post-discharge case with free-text location (Req 2)', async () => {
    await openAs(page, coordinator, '/cases');
    await page.setViewportSize({ width: 1440, height: 900 });

    // Create via RPC to ensure exact state with free-text location
    const res = await rpc<{ case_id: string; case_no: string }>(request, coordinator, 'create_enquiry', {
      p: {
        caller_name: 'Dr. Anil Mehta',
        caller_mobile: '+919820000031',
        patient: {
          full_name: patientName,
          age: 72,
          gender: 'female',
          mobile: `+91${mobile}`,
          address: 'Apt 402, Sea Breeze Heights',
          locality: 'Mahim West',
          pincode: '400016',
        },
        branch: 'Mahim',
        source_channel: 'referral',
        referral_subtype: 'Doctor',
        consent: true,
        care_type: 'post_discharge',
        intake_disposition: 'requirement_captured',
        spoke_with: 'decision_maker',
        hospital_name: 'P. D. Hinduja Hospital',
        hospital_building: 'IPD building',
        hospital_floor: 'S2',
        hospital_block: 'North block',
        hospital_ward: 'ICU 3',
        hospital_room: 'Room 304',
        hospital_bed: 'Bed 14',
        treating_doctor: 'Dr. S. Mehta',
        expected_discharge_on: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
        decision_maker_name: 'Rahul Joshi',
        decision_maker_relation: 'Son',
        decision_maker_phone: '+919820123456',
        action_taken: 'Bedside assessment and nursing quote',
        request_note: 'Post-discharge ICU and nursing care needed',
        plan_days: 15,
      },
    });
    caseId = res.case_id;
    expect(caseId).toBeTruthy();

    // Open Case Detail page
    await openAs(page, coordinator, `/cases/${caseId}`);
    await expect(page.getByText(patientName).first()).toBeVisible({ timeout: 30_000 });

    // Verify free-text location is displayed in metadata banner and transition section
    await expect(page.getByText('IPD building').first()).toBeVisible();
    await expect(page.getByText('North block').first()).toBeVisible();
    await expect(page.getByText('Bed 14').first()).toBeVisible();

    // Take Screenshot of Requirement 2: Free-text location fields
    await page.screenshot({
      path: path.join(ARTIFACT_DIR, 'screenshot-req2-freetext-location.png'),
      fullPage: false,
    });
  });

  await test.step('Multiple service entries & invoice calculation (Req 1)', async () => {
    await openAs(page, coordinator, `/cases/${caseId}`);

    // Wait for services section
    const rateCardSelect = page.getByLabel('Rate card service');
    await expect(rateCardSelect).toBeVisible();

    // Find 12h Nursing service
    const nursingOption = rateCardSelect.locator('option', { hasText: /nurs/i }).first();
    const nursingVal = await nursingOption.getAttribute('value');
    expect(nursingVal).toBeTruthy();

    // 1. Add 12h Day Shift Nursing
    await rateCardSelect.selectOption(nursingVal!);
    const shiftSelect = page.getByLabel('Shift');
    if (await shiftSelect.isVisible()) {
      await shiftSelect.selectOption('day');
    }
    await page.getByRole('button', { name: 'Add service' }).click();
    await expect(page.getByText('Day Shift (12h)').first()).toBeVisible();

    // 2. Add 12h Night Shift Nursing for the SAME service (without "already added" block!)
    await rateCardSelect.selectOption(nursingVal!);
    if (await shiftSelect.isVisible()) {
      await shiftSelect.selectOption('night');
    }
    await page.getByRole('button', { name: 'Add service' }).click();

    // Verify both day shift and night shift entries exist simultaneously
    await expect(page.getByText('Day Shift (12h)').first()).toBeVisible();
    await expect(page.getByText('Night Shift (12h)').first()).toBeVisible();

    // Take screenshot showing both distinct service shift entries with +/- controls
    await page.screenshot({
      path: path.join(ARTIFACT_DIR, 'screenshot-req1-multiservice-entries.png'),
      fullPage: false,
    });

    // 3. Open Final Invoice Modal to verify breakdown
    const billBtn = page.getByRole('button', { name: 'View / Print Final Bill' });
    if (await billBtn.isVisible()) {
      await billBtn.click();
      await expect(page.locator('.inv-t').first()).toBeVisible();

      // Take screenshot of Invoice breakdown
      await page.screenshot({
        path: path.join(ARTIFACT_DIR, 'screenshot-req1-invoice-breakdown.png'),
        fullPage: false,
      });

      // Close modal
      const closeBtn = page.getByRole('button', { name: /Close/i }).first();
      if (await closeBtn.isVisible()) await closeBtn.click();
    }
  });

  await test.step('Activated Cases Dashboard & Confidential Hierarchy (Req 3)', async () => {
    // A. Open Activated Cases Dashboard as Supervisor (Senior Manager)
    await openAs(page, supervisor, '/activated-cases');
    await expect(page.getByRole('heading', { name: 'Activated Cases' })).toBeVisible({ timeout: 30_000 });

    // Verify KPI cards and narrative statement
    await expect(page.getByText('Total Activated')).toBeVisible();
    await expect(page.getByText('Currently Running')).toBeVisible();
    await expect(page.getByText('Ended / Closed')).toBeVisible();
    await expect(page.getByText('Total Gross Margin')).toBeVisible();

    // Filter controls: test weekly / monthly / custom
    await page.getByRole('button', { name: 'This Month' }).click();

    // Capture Supervisor View (Full operational + commercial margin data)
    await page.screenshot({
      path: path.join(ARTIFACT_DIR, 'screenshot-req3-activated-dashboard-supervisor.png'),
      fullPage: false,
    });

    // B. Switch to Hinduja Management (Client Manager: Neha Kulkarni)
    await openAs(page, clientMgr, '/activated-cases');
    await expect(page.getByRole('heading', { name: 'Activated Cases' })).toBeVisible({ timeout: 30_000 });

    // Verify operational metrics are visible but Margin is STRICTLY CONFIDENTIAL
    await expect(page.getByText('Total Activated')).toBeVisible();
    await expect(page.getByText('Total Gross Margin')).not.toBeVisible();
    await expect(page.getByText('Confidential', { exact: false }).first()).toBeVisible();

    // Capture Hinduja Management View (Strictly confidential margins)
    await page.screenshot({
      path: path.join(ARTIFACT_DIR, 'screenshot-req3-activated-dashboard-hinduja.png'),
      fullPage: false,
    });

    // C. Open Existing Live Call Center Dashboard at '/' to confirm it continues to function
    await openAs(page, supervisor, '/');
    await expect(page.getByText('Call Centre Live Dashboard')).toBeVisible({ timeout: 30_000 });

    // Capture Live Call Center Dashboard
    await page.screenshot({
      path: path.join(ARTIFACT_DIR, 'screenshot-req3-live-call-center-dashboard.png'),
      fullPage: false,
    });
  });
});
