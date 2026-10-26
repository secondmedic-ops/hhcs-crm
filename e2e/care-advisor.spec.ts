// AI care advisor on the Agent console, on the local test (TEST database, never live data). The Worker's AI answer is
// stubbed here (the local test has no AI key; the Worker side is checked in cloudflare/test: care-advice.test.ts and the
// rehearsal); everything else is the real screen: what it sends, how it ranks and prices, Add, and the emergency path.
import { test, expect } from '@playwright/test';
import { assertLocalTest, blockLive, localUsers, openAs, pick, select } from './local';

interface Svc { id: string; code: string; name: string; category: string; unit: string | null; price: string | number | null }

test('care advisor: rate-card suggestions ranked with prices, added to the enquiry, emergency flagged', async ({ page, request }) => {
  test.setTimeout(180_000);
  await assertLocalTest(request);
  const liveHits = await blockLive(page);
  const agent = pick(await localUsers(request), 'agent', 'Priya Nair');
  const [physio] = await select<Svc>(request, agent, 'services', { code: 'PHYSIO-NEURO' }, 'id,code,name,category,unit,price');
  const [bed] = await select<Svc>(request, agent, 'services', { code: 'BED-MOTOR-3FN' }, 'id,code,name,category,unit,price');
  expect(physio && bed, 'the local rate card has PHYSIO-NEURO and BED-MOTOR-3FN').toBeTruthy();

  const sent: any[] = [];
  const rec = (s: Svc, priority: string, reason: string) => ({ service_id: s.id, code: s.code, name: s.name, category: s.category, unit: s.unit, price: s.price,
    priority, reason, quantity_note: null, summary: null });
  await page.route('**/api/v1/ai/care-advice', async (route) => {
    sent.push(route.request().postDataJSON());
    const emergency = sent.length > 1;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      understanding: emergency ? 'The caller says the patient has chest pain right now.' : 'Father, 72, bedridden after a stroke.',
      situation: emergency ? 'Chest pain now' : 'Post-stroke, bedridden', urgency: emergency ? 'emergency' : 'routine',
      red_flags: emergency ? ['Chest pain right now'] : [],
      recommendations: emergency ? [] : [rec(physio, 'essential', 'Rehabilitation after a stroke'), rec(bed, 'essential', 'He cannot walk')],
      ask_next: ['When is the discharge?'], talking_points: ['Our physiotherapists visit at home.'],
      objections: [{ concern: 'It is too costly', reply: 'We can start with the essentials first.' }],
    }) });
  });

  await openAs(page, agent, '/console');
  const advisor = page.getByLabel('AI care advisor');
  await expect(advisor).toBeVisible({ timeout: 60_000 });
  const form = page.locator('.panel', { has: page.getByRole('heading', { name: 'New enquiry' }) });
  await form.getByRole('textbox', { name: /^Age/ }).fill('72');
  await advisor.getByLabel("Describe the patient's situation").fill('Father had a stroke, discharged tomorrow, cannot walk');
  await advisor.getByRole('button', { name: 'Suggest care plan' }).click();

  const plan = page.getByLabel('Care plan suggestion');
  await expect(plan.getByText('Father, 72, bedridden after a stroke.')).toBeVisible();
  expect(sent[0]).toMatchObject({ text: 'Father had a stroke, discharged tomorrow, cannot walk', patient: { age: 72 }, selected: [] });
  expect(sent[0].hints).toContain('PHYSIO-NEURO'); // the condition list's products for "stroke" go to the AI as hints
  await expect(plan.getByText('Essential', { exact: true })).toBeVisible();
  const physioRow = plan.locator('.list-row', { hasText: physio.name });
  await expect(physioRow.getByText('Rehabilitation after a stroke')).toBeVisible();
  if (Number(physio.price) > 0) await expect(physioRow.getByText(new RegExp(`₹${Number(physio.price).toLocaleString('en-IN')}`))).toBeVisible();
  await expect(plan.getByText('When is the discharge?')).toBeVisible();
  await expect(plan.getByText('We can start with the essentials first.')).toBeVisible();

  await plan.getByRole('button', { name: 'Add essentials (2)' }).click();
  const chosen = page.getByLabel('Selected rate-card products');
  await expect(chosen.getByText(physio.name, { exact: true })).toBeVisible();
  await expect(chosen.getByText(bed.name, { exact: true })).toBeVisible();
  await expect(physioRow.getByText('Added', { exact: true })).toBeVisible();
  await expect(plan.getByRole('button', { name: /Add essentials/ })).toHaveCount(0);

  // a possible emergency: no products, the S-09 escalation instead
  await advisor.getByLabel("Describe the patient's situation").fill('He has chest pain right now');
  await advisor.getByRole('button', { name: 'Suggest care plan' }).click();
  await expect(plan.getByText('Possible emergency', { exact: true })).toBeVisible();
  await expect(plan.getByText('Chest pain right now', { exact: true })).toBeVisible();
  await expect(plan.getByRole('button', { name: 'Raise emergency escalation' })).toBeVisible();
  expect(sent[1].selected).toEqual(expect.arrayContaining(['PHYSIO-NEURO', 'BED-MOTOR-3FN'])); // the AI is told what is already chosen
  expect(liveHits).toEqual([]);
});
