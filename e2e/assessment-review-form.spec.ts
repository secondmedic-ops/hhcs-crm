import { test, expect, type Page } from '@playwright/test';
import { assertLocalTest, blockLive, localUsers, openAs, pick, rpc, select, type LocalUser } from './local';

// Coordinator review on the case screen (local test, login off, in-memory TEST database):
// diagnosis boxes use AI rephrase ("Assessment Addons" + "AI rephrased"), no Observations section and no review
// notes, the assessment history sits above "Save assessment", the form opens blank even when the case already has an
// assessment, "Service start date" labels the rate-card date, and Complete review works with the "Confirmed" outcome.

const REPHRASED = 'Type 2 diabetes mellitus with peripheral neuropathy (AI)';

async function newReviewCase(request: Parameters<typeof rpc>[0], users: LocalUser[]) {
  const agent = pick(users, 'agent');
  const stamp = Date.now().toString().slice(-6);
  const res = await rpc<{ case_id: string }>(request, agent, 'create_enquiry', {
    p: {
      caller_name: 'Review Caller', caller_relation: 'self', caller_mobile: `+91982${stamp}1`, consent: true,
      patient: { full_name: `Review Patient ${stamp}`, age: 70, gender: 'F', mobile: `+91982${stamp}1`, address: '5 Test Lane', pincode: '400016' },
      services_requested: 'Nursing care at home', service_location: 'home',
    },
  });
  const caseId = res.case_id;
  const [row] = await select<{ coordinator_id: string | null }>(request, agent, 'cases', { id: caseId }, 'id,coordinator_id');
  let coordinator = row?.coordinator_id ? users.find((u) => u.id === row.coordinator_id) : undefined;
  if (!coordinator) {
    coordinator = pick(users, 'coordinator');
    await rpc(request, coordinator, 'claim_case_coordinator', { p_case: caseId });
  }
  return { caseId, agent, coordinator, stamp };
}

async function stubRephrase(page: Page) {
  await page.route('**/api/v1/ai/cases/*/rephrase', (route) => route.fulfill({ json: { text: REPHRASED } }));
}

test('coordinator review form: AI diagnosis boxes, no notes, history above Save, blank form, complete review', async ({ page, request }) => {
  test.setTimeout(300_000);
  await assertLocalTest(request);
  const live = await blockLive(page);
  await stubRephrase(page);
  const users = await localUsers(request);
  const { caseId, agent, coordinator } = await newReviewCase(request, users);

  // An earlier bedside assessment on the case: it must show in the history only, not pre-fill the form
  await rpc(request, coordinator, 'save_patient_assessment', {
    p_case: caseId,
    p: { diagnosis: { primary: 'Earlier sample diagnosis', secondary: ['Earlier secondary finding'] }, exam: { bp_sys: 134, bp_dia: 86, pulse: 88 } },
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await openAs(page, coordinator, `/cases/${caseId}`);
  const form = page.locator('.pa-root');
  await expect(form).toBeVisible({ timeout: 30_000 });

  await test.step('diagnosis boxes: Assessment Addons + AI rephrased, blank', async () => {
    const primary = form.getByPlaceholder('Primary condition');
    await expect(primary).toHaveValue('');
    await expect(form.getByPlaceholder('Secondary condition 1')).toHaveValue('');
    await expect(form.getByText('Assessment Addons', { exact: true })).toHaveCount(2);
    await expect(form.getByText('AI rephrased').first()).toBeVisible();
    // the default label and hint stay on the other rephrase boxes (exam notes only here), not on the diagnosis boxes
    await expect(form.getByText('Your original entry')).toHaveCount(1);
    await expect(form.getByText(/^Manual \(original\)/)).toHaveCount(1);
    await expect(form.getByPlaceholder('e.g. 120')).toHaveValue(''); // BP systolic: exam not pre-filled
    await expect(form.getByPlaceholder('20-250')).toHaveValue('');
    await expect(primary).toHaveAttribute('maxlength', '500');
  });

  await test.step('no Observations section, no review notes', async () => {
    const panel = page.locator('.cd-anchor').filter({ has: form });
    for (const gone of ['Observations', 'Review completion', 'Add observation note']) {
      await expect(panel.getByText(gone, { exact: true })).toHaveCount(0);
    }
    await expect(panel.getByText(/Clinical review note/)).toHaveCount(0);
    await expect(panel.getByText(/Assessment & diagnosis/)).toHaveCount(0);
    await expect(panel.getByText(/Missing: Assessment/)).toHaveCount(0);
    // the review outcome and its buttons are at the bottom of the page, below the review panel and the services
    await expect(panel.getByText(/^Review outcome/)).toHaveCount(0);
    const outcome = page.getByText(/^Review outcome/).first();
    await expect(outcome).toBeVisible();
    const [pBox, oBox, sBox] = await Promise.all([panel.boundingBox(), outcome.boundingBox(), page.getByText('Services & quote').first().boundingBox()]);
    expect(oBox!.y).toBeGreaterThan(pBox!.y + pBox!.height);
    expect(oBox!.y).toBeGreaterThan(sBox!.y);
  });

  await test.step('history is in the form, above Save, and not shown twice', async () => {
    await expect(page.getByText('Assessment history', { exact: true })).toHaveCount(1);
    const historyEntry = form.getByText('Earlier sample diagnosis', { exact: true });
    await expect(historyEntry).toBeVisible();
    await expect(form.getByText('Assessment addon: Earlier secondary finding')).toBeVisible();
    const save = form.getByRole('button', { name: 'Save assessment' });
    const exam = form.getByText('General examination', { exact: true });
    const [hBox, sBox, eBox] = await Promise.all([historyEntry.boundingBox(), save.boundingBox(), exam.boundingBox()]);
    expect(hBox!.y).toBeGreaterThan(eBox!.y); // last section, after the examination
    expect(hBox!.y + hBox!.height).toBeLessThanOrEqual(sBox!.y); // above Save
  });

  await test.step('Rephrase fills the AI box; the manual text is what gets saved', async () => {
    const primary = form.getByPlaceholder('Primary condition');
    await primary.fill('T2DM with neuropathy');
    // the first rephrase box in the form is the primary diagnosis
    await form.getByRole('button', { name: 'Rephrase', exact: true }).first().click();
    await expect(form.getByPlaceholder('Rephrased text appears here').first()).toHaveValue(REPHRASED);
    await expect(form.getByRole('button', { name: 'Undo', exact: true }).first()).toBeVisible();

    await form.getByPlaceholder('Secondary condition 1').fill('Hypertension');
    // a secondary add-on shows under the primary Assessment Addons too
    await expect(form.locator('.pa-addons')).toContainText('Hypertension');
    await form.getByRole('button', { name: 'Add secondary' }).click();
    await form.getByPlaceholder('Secondary condition 2').fill('Old stroke');
    await expect(form.getByText('Assessment Addons', { exact: true })).toHaveCount(3);
    // remove the first secondary: the second keeps its own text
    await form.getByRole('button', { name: 'Remove' }).first().click();
    await expect(form.getByPlaceholder('Secondary condition 1')).toHaveValue('Old stroke');
    await form.getByRole('button', { name: 'Add secondary' }).click();
    await form.getByPlaceholder('Secondary condition 2').fill('Hypertension');

    await form.getByPlaceholder('e.g. 120').fill('128');
    await form.getByPlaceholder('e.g. 80').fill('82');
    await form.getByRole('button', { name: 'Save assessment' }).click();
    await expect(form.getByText('Assessment addon: Old stroke')).toBeVisible({ timeout: 20_000 });

    const rows = await select<{ diagnosis: { primary: string; secondary: string[] }; exam: Record<string, unknown> }>(
      request, coordinator, 'patient_assessments', { case_id: caseId }, 'diagnosis,exam,created_at');
    const latest = rows.find((r) => r.diagnosis?.primary === 'T2DM with neuropathy');
    expect(latest, 'the manual text is saved, not the AI text').toBeTruthy();
    expect(latest!.diagnosis.secondary).toEqual(['Old stroke', 'Hypertension']);
    expect(latest!.exam).toMatchObject({ bp_sys: 128, bp_dia: 82 });
    expect(rows.some((r) => r.diagnosis?.primary === REPHRASED)).toBe(false);
  });

  await test.step('"Service start date" labels the rate-card date input', async () => {
    await page.getByLabel('Rate card service category', { exact: true }).selectOption('manpower');
    const rateCard = page.getByLabel('Rate card service', { exact: true });
    await expect(rateCard).toBeVisible();
    const nursing = await rateCard.locator('option', { hasText: /nurs/i }).first().getAttribute('value');
    await rateCard.selectOption(nursing!);
    const date = page.getByLabel('Start date', { exact: true });
    await expect(date).toBeVisible();
    const label = page.getByText('Service start date', { exact: true });
    await expect(label).toBeVisible();
    // label sits directly above its input, in the same column
    const [lBox, dBox] = await Promise.all([label.boundingBox(), date.boundingBox()]);
    expect(lBox!.y + lBox!.height).toBeLessThanOrEqual(dBox!.y + 1);
    expect(Math.abs(lBox!.x - dBox!.x)).toBeLessThan(4);
    // still together on a narrow screen
    await page.setViewportSize({ width: 390, height: 844 });
    const [l2, d2] = await Promise.all([label.boundingBox(), date.boundingBox()]);
    expect(l2!.y + l2!.height).toBeLessThanOrEqual(d2!.y + 1);
    expect(d2!.y - (l2!.y + l2!.height)).toBeLessThan(12);
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await test.step('Complete review with "Confirmed" works without any notes', async () => {
    const [before] = await select<{ review_note: string | null; assessment_diagnosis: string | null }>(
      request, coordinator, 'cases', { id: caseId }, 'review_note,assessment_diagnosis');
    const complete = page.getByRole('button', { name: /Complete review and send to Dispatcher/ });
    await expect(complete).toBeEnabled();
    await complete.click();
    await expect(page.getByText('Review completed · sent to the Dispatcher to allocate partners').first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('Requirements reviewed and sent to the Dispatcher to allocate partners')).toBeVisible();
    const [after] = await select<{ review_note: string | null; assessment_diagnosis: string | null; review_outcome: string }>(
      request, coordinator, 'cases', { id: caseId }, 'review_note,assessment_diagnosis,review_outcome');
    expect(after.review_outcome).toBe('confirm_service');
    expect(after.review_note).toBe(before.review_note);
    expect(after.assessment_diagnosis).toBe(before.assessment_diagnosis);
    // form gone: the standalone history panel takes over, once
    await expect(page.locator('.pa-root')).toHaveCount(0);
    await expect(page.getByText('Assessment history', { exact: true })).toHaveCount(1);
    await expect(page.getByText('T2DM with neuropathy', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('Assessment addon: Old stroke')).toBeVisible();
  });

  await test.step('the agent still sees the assessment history', async () => {
    await openAs(page, agent, `/cases/${caseId}`);
    await expect(page.getByText('Assessment history', { exact: true })).toHaveCount(1, { timeout: 30_000 });
    await expect(page.getByText('Earlier sample diagnosis', { exact: true })).toBeVisible();
    await expect(page.getByText('Assessment addon: Earlier secondary finding')).toBeVisible();
    await expect(page.locator('.pa-root')).toHaveCount(0);
  });

  expect(live).toEqual([]);
});

test('coordinator review form on mobile: history sits above the fixed Save bar', async ({ page, request }) => {
  test.setTimeout(180_000);
  await assertLocalTest(request);
  const live = await blockLive(page);
  const users = await localUsers(request);
  const { caseId, coordinator } = await newReviewCase(request, users);
  await rpc(request, coordinator, 'save_patient_assessment', { p_case: caseId, p: { diagnosis: { primary: 'Mobile sample diagnosis' } } });

  await page.setViewportSize({ width: 390, height: 844 });
  await openAs(page, coordinator, `/cases/${caseId}`);
  const form = page.locator('.pa-root');
  await expect(form).toBeVisible({ timeout: 30_000 });
  await expect(form.getByRole('button', { name: /Observations/ })).toHaveCount(0);
  const toggle = form.getByRole('button', { name: /Assessment history/ });
  await expect(toggle).toContainText('1');
  await toggle.click();
  const entry = form.getByText('Mobile sample diagnosis', { exact: true });
  await expect(entry).toBeVisible();
  // the form's last section, scrolled to the end of the form, is not under the fixed Save bar
  await form.evaluate((el) => el.scrollIntoView({ block: 'end' }));
  const bar = page.locator('.pa-save-bar');
  const [eBox, barBox] = await Promise.all([entry.boundingBox(), bar.boundingBox()]);
  expect(eBox!.y + eBox!.height).toBeLessThanOrEqual(barBox!.y);
  // Diagnosis opens blank on mobile too
  await form.getByRole('button', { name: /^Diagnosis/ }).click();
  await expect(form.getByPlaceholder('Primary condition')).toHaveValue('');
  expect(live).toEqual([]);
});
