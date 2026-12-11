// AI care advisor on the Agent console, on the local test (TEST database, never live data). The Worker's AI answer is
// stubbed here in the Worker's shape (the local test has no AI key; the Worker side is checked in cloudflare/test:
// care-advice.test.ts, advisor-playbook.test.ts and the rehearsal); everything else is the real screen: what it sends,
// the call type with its CareDesk steps, ranked products with prices, Add, a service call, and the emergency path.
import { test, expect } from '@playwright/test';
import { assertLocalTest, blockLive, localUsers, openAs, pick, select } from './local';
import { CALL_TYPE } from '../cloudflare/src/services/advisor-playbook';

interface Svc { id: string; code: string; name: string; category: string; unit: string | null; price: string | number | null }
const callOf = (id: string) => { const t = CALL_TYPE.get(id)!; return { id: t.id, label: t.label, group: t.group, products: t.products, script: t.script || null, steps: t.steps }; };

test('care advisor: call type and CareDesk steps, rate-card products with prices, a service call, an emergency', async ({ page, request }) => {
  test.setTimeout(180_000);
  await assertLocalTest(request);
  const liveHits = await blockLive(page);
  const agent = pick(await localUsers(request), 'agent', 'Priya Nair');
  const [physio] = await select<Svc>(request, agent, 'services', { code: 'PHYSIO-NEURO' }, 'id,code,name,category,unit,price');
  const [bed] = await select<Svc>(request, agent, 'services', { code: 'BED-MOTOR-3FN' }, 'id,code,name,category,unit,price');
  expect(physio && bed, 'the local rate card has PHYSIO-NEURO and BED-MOTOR-3FN').toBeTruthy();
  const [someCase] = await select<{ id: string; case_no: string; stage: string }>(request, agent, 'v_cases', {}, 'id,case_no,stage');
  expect(someCase, 'the local test has at least one case').toBeTruthy();

  const sent: any[] = [];
  const rec = (s: Svc, priority: string, reason: string) => ({ service_id: s.id, code: s.code, name: s.name, category: s.category, unit: s.unit, price: s.price,
    priority, reason, quantity_note: null, summary: null });
  const base = { secondary: [], language: 'English', red_flags: [], recommendations: [], ask_next: [], talking_points: [], objections: [], area: null, cases: [] };
  await page.route('**/api/v1/ai/care-advice', async (route) => {
    sent.push(route.request().postDataJSON());
    const answer = [
      { ...base, call_type: 'discharge_care', call: callOf('discharge_care'), secondary: [{ id: 'physiotherapy', label: 'Physiotherapy at home' }], language: 'Hindi',
        understanding: 'Father, 72, bedridden after a stroke.', situation: 'Post-stroke, bedridden', urgency: 'routine',
        area: { pincode: '400052', zone: 'Bandra–Khar', status: 'zone' },
        recommendations: [rec(physio, 'essential', 'Rehabilitation after a stroke'), rec(bed, 'essential', 'He cannot walk')],
        ask_next: ['When is the discharge?'], talking_points: ['Our physiotherapists visit at home.'],
        objections: [{ concern: 'It is too costly', reply: 'We can start with the essentials first.' }] },
      { ...base, call_type: 'complaint', call: callOf('complaint'), understanding: 'The caller complains that the nurse was rude.', urgency: 'routine',
        cases: [someCase], ask_next: ['When did this happen?'] },
      { ...base, call_type: 'emergency', call: callOf('emergency'), understanding: 'The caller says the patient has chest pain right now.', urgency: 'emergency',
        red_flags: ['Chest pain right now'], secondary: [{ id: 'equipment', label: 'Equipment or bed on rent' }] },
      { ...base, call_type: 'complaint', call: callOf('complaint'), understanding: 'The caller complains about the nurse again.', urgency: 'routine', cases: [someCase] },
    ][Math.min(sent.length - 1, 3)];
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer) });
  });

  await openAs(page, agent, '/console');
  const advisor = page.getByLabel('AI care advisor');
  await expect(advisor).toBeVisible({ timeout: 60_000 });
  const form = page.locator('.panel', { has: page.getByRole('heading', { name: 'New enquiry' }) });
  await form.getByRole('textbox', { name: /^Age/ }).fill('72');
  await form.getByRole('textbox', { name: /^Pincode/ }).fill('400052');
  const need = advisor.getByLabel("Describe the caller's need");
  await need.fill('Father had a stroke, discharged tomorrow, cannot walk');
  await advisor.getByRole('button', { name: 'Guide this call' }).click();

  // new care: call type, CareDesk steps and script, ranked products with rate-card prices
  const guide = page.getByLabel('Call guidance');
  await expect(guide.getByText('Father, 72, bedridden after a stroke.')).toBeVisible();
  expect(sent[0]).toMatchObject({ text: 'Father had a stroke, discharged tomorrow, cannot walk', patient: { age: 72 }, pincode: '400052', selected: [] });
  expect(sent[0].hints).toContain('PHYSIO-NEURO'); // the condition list's products for "stroke" go to the AI as hints
  const badges = guide.getByLabel('Call type');
  await expect(badges.getByText('Care@Home after hospital discharge', { exact: true })).toBeVisible();
  await expect(badges.getByText('also: Physiotherapy at home')).toBeVisible();
  await expect(badges.getByText('Caller speaks Hindi')).toBeVisible();
  await expect(badges.getByText('400052 · Bandra–Khar')).toBeVisible();
  const steps = guide.getByLabel('CareDesk steps');
  await expect(steps.getByText(CALL_TYPE.get('discharge_care')!.steps[0])).toBeVisible();
  await expect(steps.getByRole('button', { name: 'Open script S-04' })).toBeVisible();
  await expect(guide.getByText('Essential', { exact: true })).toBeVisible();
  const physioRow = guide.locator('.list-row', { hasText: physio.name });
  await expect(physioRow.getByText('Rehabilitation after a stroke')).toBeVisible();
  if (Number(physio.price) > 0) await expect(physioRow.getByText(new RegExp(`₹${Number(physio.price).toLocaleString('en-IN')}`))).toBeVisible();
  await expect(guide.getByText('We can start with the essentials first.')).toBeVisible();
  await guide.getByRole('button', { name: 'Add essentials (2)' }).click();
  const chosen = page.getByLabel('Selected rate-card products');
  await expect(chosen.getByText(physio.name, { exact: true })).toBeVisible();
  await expect(chosen.getByText(bed.name, { exact: true })).toBeVisible();
  await expect(physioRow.getByText('Added', { exact: true })).toBeVisible();

  // a service call: the complaint steps and the caller's case, no products
  await need.fill('The nurse was rude to my mother');
  await advisor.getByRole('button', { name: 'Guide this call' }).click();
  await expect(guide.getByText('The caller complains that the nurse was rude.')).toBeVisible();
  await expect(badges.getByText('Complaint', { exact: true })).toBeVisible();
  await expect(steps.getByText('Tell the caller: acknowledged within 15 minutes, resolved within 48 hours')).toBeVisible();
  await expect(guide.getByText('Essential', { exact: true })).toHaveCount(0);
  await expect(guide.getByText(/No rate-card product fits/)).toHaveCount(0);
  expect(sent[1].selected).toEqual(expect.arrayContaining(['PHYSIO-NEURO', 'BED-MOTOR-3FN'])); // the AI is told what is already chosen
  await expect(steps.getByRole('button', { name: `Open ${someCase.case_no} · ${someCase.stage}` })).toBeVisible();

  // a possible emergency: no products, the S-09 escalation
  await need.fill('He has chest pain right now');
  await advisor.getByRole('button', { name: 'Guide this call' }).click();
  await expect(guide.getByText('Possible emergency', { exact: true })).toBeVisible();
  await expect(guide.getByText('Chest pain right now', { exact: true })).toBeVisible();
  await expect(guide.getByRole('button', { name: 'Raise emergency escalation' })).toBeVisible();
  await expect(steps.getByText(CALL_TYPE.get('emergency')!.steps[0])).toBeVisible();

  // a service call opens the caller's case
  await need.fill('The nurse was rude again');
  await advisor.getByRole('button', { name: 'Guide this call' }).click();
  await expect(guide.getByText('The caller complains about the nurse again.')).toBeVisible();
  await steps.getByRole('button', { name: `Open ${someCase.case_no} · ${someCase.stage}` }).click();
  await expect(page).toHaveURL(new RegExp(`/cases/${someCase.id}$`));
  expect(liveHits).toEqual([]);
});

test('care advisor check in Settings: test calls grouped, last results with the reason a call failed', async ({ page, request }) => {
  test.setTimeout(120_000);
  await assertLocalTest(request);
  await blockLive(page);
  const supervisor = pick(await localUsers(request), 'supervisor');
  await page.route('**/api/v1/admin/ai/advisor-check', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
    call_types: [{ id: 'complaint', label: 'Complaint', group: 'existing' }, { id: 'emergency', label: 'Medical emergency now', group: 'safety' }],
    cases: [{ id: 'complaint-rude', text: 'The nurse was very rude to my mother.', types: ['complaint'] }, { id: 'emergency-chest-pain', text: 'Severe chest pain now.', types: ['emergency'] }],
    results: {
      'complaint-rude': { id: 'complaint-rude', ok: true, checks: [], ran_at: new Date().toISOString(), advice: { call_type: 'complaint', urgency: 'routine', products: [] } },
      'emergency-chest-pain': { id: 'emergency-chest-pain', ok: false, ran_at: new Date().toISOString(), checks: [{ check: 'urgency', ok: false, detail: 'urgent (expected emergency)' }],
        advice: { call_type: 'emergency', urgency: 'urgent', products: [] } },
    },
    updated_at: new Date().toISOString(),
  }) }));
  await openAs(page, supervisor, '/settings?tab=telephony');
  const panel = page.locator('.panel', { has: page.getByRole('heading', { name: /^AI care advisor check/ }) });
  await expect(panel).toBeVisible({ timeout: 60_000 });
  await expect(panel.getByText('1 of 2 passed')).toBeVisible();
  await expect(panel.getByText('Existing customer', { exact: true })).toBeVisible();
  await expect(panel.getByText('Safety', { exact: true })).toBeVisible();
  await panel.getByText('Severe chest pain now.').click();
  await expect(panel.getByText('urgency: urgent (expected emergency)')).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Run failed again' })).toBeVisible();
});
