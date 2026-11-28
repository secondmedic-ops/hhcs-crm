// One case end to end in the browser, on the local test (TEST database, never live data):
// created by an agent in the Agent console, moved stage by stage through the case page's stage gate
// (Enquiry > Pricing > Booking > Deployment > Completion > Payment > Closure) and closed by its owner.
// Steps a person does on the case page go through the UI. Steps done on another screen or device (Hinduja approval,
// field staff check-in by GPS, gateway reconciliation) go through the same /api/v1/rpc actions those screens call.
import { test, expect, type Page } from '@playwright/test';
import { assertLocalTest, blockLive, localUsers, openAs, pick, rpc, select, type LocalUser } from './local';

const STAGES = ['Enquiry', 'Pricing', 'Booking', 'Deployment', 'Completion', 'Payment', 'Closure'] as const;

/** Value for a datetime-local input (the screens show IST, the browser's local time). */
const localInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

const gate = (page: Page) => page.locator('.panel', { has: page.getByRole('heading', { name: /^Stage gate · / }) });

async function expectStage(page: Page, stage: string) {
  await expect(page.getByRole('heading', { name: `Stage gate · ${stage}` })).toBeVisible();
}

/** Gate shows Ready, the advance button is enabled; click it and wait for the next stage. */
async function advance(page: Page, from: string, to: string) {
  await expectStage(page, from);
  await expect(gate(page).getByText('Ready', { exact: true })).toBeVisible();
  await gate(page).getByRole('button', { name: `Advance to ${to}` }).click();
  await expectStage(page, to);
}

/** Gate is not ready: the advance button stays disabled while these checks are pending. */
async function expectBlocked(page: Page, to: string, pending: string[]) {
  await expect(gate(page).getByText(/\d+ pending/)).toBeVisible();
  await expect(gate(page).getByRole('button', { name: to === 'Closed' ? 'Close case' : `Advance to ${to}` })).toBeDisabled();
  for (const label of pending) {
    await expect(gate(page).locator('li', { hasText: label }).getByText('Pending', { exact: true })).toBeVisible();
  }
}

test('case lifecycle: enquiry to closed through every stage gate', async ({ page, request }) => {
  test.setTimeout(300_000);
  await assertLocalTest(request);
  const liveHits = await blockLive(page);

  const users = await localUsers(request);
  const agent = pick(users, 'agent', 'Priya Nair');
  const coordinator = pick(users, 'coordinator');
  const supervisor = pick(users, 'supervisor');
  const hinduja = pick(users, 'client_manager');
  const field = pick(users, 'field_staff');

  const stamp = Date.now().toString().slice(-6);
  const patient = `E2E Patient ${stamp}`;
  const mobile = `98${stamp}${Math.floor(10 + Math.random() * 89)}`;
  // A slot on its own day: field staff double-booking (assign_staff) looks 45 minutes either side of the booked slot,
  // so repeated runs on one test database must not book the same staff member at the same time.
  const slot = new Date(Date.now() + (2 + Math.floor(Math.random() * 700)) * 86_400_000);
  slot.setHours(8 + Math.floor(Math.random() * 10), 0, 0, 0);
  let caseId = '';
  const reloadAs = async (u: LocalUser) => openAs(page, u, `/cases/${caseId}`);

  await test.step('Agent creates the enquiry in the Agent console', async () => {
    await openAs(page, agent, '/console');
    await expect(page.getByRole('heading', { name: 'New enquiry' })).toBeVisible({ timeout: 60_000 });
    const form = page.locator('.panel', { has: page.getByRole('heading', { name: 'New enquiry' }) });
    const box = (label: string) => form.getByRole('textbox', { name: new RegExp(`^${label}`) });
    await box('Patient name').fill(patient);
    await box('Age').fill('67');
    await box('Patient mobile').fill(mobile);
    await box('Address').fill('12 Link Road, Flat 4B');
    await box('Locality').fill('Khar West');
    await box('Pincode').fill('400052');
    await box('Request note').fill('ECG at home');
    const branch = form.locator('label.f', { hasText: 'Hinduja branch' }).getByRole('button').first();
    if (await branch.isVisible()) await branch.click();
    await form.locator('.consent-box input[type=checkbox]').check();
    await expect(form.getByText('Ready to create the case')).toBeVisible();
    await form.getByRole('button', { name: 'Create enquiry', exact: true }).click();

    await page.waitForURL(/\/cases\/[0-9a-f-]{36}$/);
    caseId = page.url().split('/cases/')[1];
    await expect(page.getByText(patient).first()).toBeVisible();
  });

  await test.step('Enquiry gate passes: advance to Pricing', async () => {
    await advance(page, 'Enquiry', 'Pricing');
  });

  await test.step('Pricing: add a rate-card service, discount above band waits for Hinduja approval', async () => {
    await expectBlocked(page, 'Booking', ['At least one rate-card service', 'Quote sent on approved template']);

    const service = page.getByLabel('Rate card service');
    const ecg = service.locator('option', { hasText: /ECG/ }).filter({ hasNotText: 'not priced' }).first();
    await service.selectOption(await ecg.getAttribute('value'));
    await page.getByRole('button', { name: 'Add service' }).click();
    await expect(page.locator('.cd-totals .grand')).not.toContainText('₹0');

    await page.getByLabel('Discount %').fill('15');
    await page.getByLabel('Reason').fill('Senior citizen');
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(page.locator('.cd-banner', { hasText: 'Waiting for Hinduja approver' })).toBeVisible();
    await expect(page.getByRole('button', { name: /Send quote/ })).toBeDisabled();

    // Hinduja management approves in Approvals (same action as that screen)
    const [approval] = await select<{ id: string }>(request, hinduja, 'approvals', { case_id: caseId, status: 'pending' }, 'id');
    expect(approval, 'a pending discount approval for this case').toBeTruthy();
    await rpc(request, hinduja, 'decide_approval', { p_id: approval.id, p_approve: true, p_note: 'E2E approved' });

    await reloadAs(agent);
    await expect(page.locator('.cd-banner', { hasText: 'Waiting for Hinduja approver' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Send quote', exact: true }).click();
    await expect(gate(page).locator('li', { hasText: 'Quote sent on approved template' }).getByText('Met')).toBeVisible();
    await page.getByRole('button', { name: 'Yes, accepted', exact: true }).click();
    await expectStage(page, 'Booking');
  });

  await test.step('Booking: coordinator confirms slot and sends confirmation', async () => {
    await reloadAs(coordinator);
    await expectBlocked(page, 'Deployment', ['Slot booked', 'Confirmation sent to patient']);
    const booking = page.locator('.panel', { has: page.getByRole('heading', { name: 'Booking' }) });
    await booking.locator('input[type=datetime-local]').fill(localInput(slot));
    await booking.getByLabel('Coordinator').selectOption(coordinator.id);
    await booking.getByRole('button', { name: 'Confirm booking' }).click();
    await expect(booking.getByText('Confirmed', { exact: true })).toBeVisible();
    await advance(page, 'Booking', 'Deployment');
  });

  await test.step('Deployment: field staff assigned and geo-tagged check-in', async () => {
    await expectBlocked(page, 'Completion', ['Field resource assigned', 'Geo-tagged check-in at address']);
    const assignment = await rpc<string>(request, coordinator, 'assign_staff', {
      p_case: caseId, p_staff: field.id, p_task: 'visit', p_eta: slot.toISOString(),
    });
    // Field staff app (My visits): check-in sends the phone's GPS position
    await rpc(request, field, 'field_update', { p_assignment: assignment, p_action: 'checkin', p: { lat: 19.0718, lng: 72.8362 } });
    await reloadAs(coordinator);
    await advance(page, 'Deployment', 'Completion');

    await expectBlocked(page, 'Payment', ['All visits completed with patient sign-off']);

    // Change A server gate: completion blocked while payment is pending
    await expect(rpc(request, field, 'field_update', {
      p_assignment: assignment, p_action: 'complete',
      p: { signoff: true, checklist: { consent: true, id_check: true, procedure: true } },
    })).rejects.toThrow(/Payment pending/);

    // Collect full payment so amount due is 0
    const [cDue] = await select<{ total: string }>(request, coordinator, 'v_cases', { id: caseId }, 'id,total');
    expect(Number(cDue.total)).toBeGreaterThan(0);
    await rpc(request, coordinator, 'record_payment', { p_case: caseId, p_amount: Number(cDue.total), p_mode: 'upi', p_txn: `E2E-UPI-${stamp}` });

    // Visit completion succeeds after payment
    await rpc(request, field, 'field_update', {
      p_assignment: assignment, p_action: 'complete',
      p: { signoff: true, checklist: { consent: true, id_check: true, procedure: true } },
    });
  });

  await test.step('Completion: visit completed with patient sign-off', async () => {
    await reloadAs(coordinator);
    await advance(page, 'Completion', 'Payment');
  });

  await test.step('Payment: full amount collected and reconciled', async () => {
    await expectBlocked(page, 'Closure', ['Reconciled against gateway / bank']);
    const [payment] = await select<{ id: string }>(request, supervisor, 'payments', { case_id: caseId }, 'id');
    await rpc(request, supervisor, 'reconcile_payment', { p_payment: payment.id, p_ok: true, p_exception: null });
    await reloadAs(coordinator);
    await advance(page, 'Payment', 'Closure');
  });

  await test.step('Closure: report delivered, feedback captured, owner closes the case', async () => {
    await expectBlocked(page, 'Closed', ['Feedback captured']);
    await rpc(request, agent, 'capture_feedback', { p_case: caseId, p_rating: 5, p_text: 'E2E: very professional' });
    await rpc(request, coordinator, 'set_report_status', { p_case: caseId, p_status: 'delivered' });

    await reloadAs(agent);
    await expectStage(page, 'Closure');
    await expect(gate(page).getByText('Ready', { exact: true })).toBeVisible();
    await gate(page).getByRole('button', { name: 'Close case' }).click();
    await expect(page.getByRole('heading', { name: /^Stage gate · / })).toHaveCount(0);
  });

  await test.step('Case is closed with one history entry per stage move', async () => {
    const [c] = await select<{ stage: string; closed_at: string | null }>(request, supervisor, 'v_cases', { id: caseId }, 'id,stage,closed_at');
    expect(c.stage).toBe('closed');
    expect(c.closed_at).toBeTruthy();
    const history = await select(request, supervisor, 'case_stage_history', { case_id: caseId }, 'from_stage,to_stage');
    const order = [null, ...STAGES.map((x) => x.toLowerCase()), 'closed'];
    const moves = order.slice(1).map((to, i) => ({ from_stage: order[i], to_stage: to }));
    expect(history).toHaveLength(moves.length); // created + 7 gate moves
    expect(history).toEqual(expect.arrayContaining(moves));
    expect(liveHits, 'requests to live hosts').toEqual([]);
  });
});
