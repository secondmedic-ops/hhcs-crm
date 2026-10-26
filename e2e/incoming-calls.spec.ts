import { test, expect, type Page } from '@playwright/test';

const agentId = 'a0000000-0000-4000-8000-000000000001';
const otherId = 'a0000000-0000-4000-8000-000000000002';
const workspaceId = 'b0000000-0000-4000-8000-000000000001';
const callRow = (id: string, extra = {}) => ({ id, agent_id: agentId, direction: 'inbound', status: 'ringing',
  started_at: new Date().toISOString(), ended_at: null, patient_id: null, case_id: null, ...extra });

// Exercise the real app and query builder with a synthetic transport. Never contact production or place a call.
async function setup(page: Page, initial: any[] = []) {
  let calls = initial;
  let role = 'agent';
  const queries: any[] = [];
  await page.addInitScript(({ agentId }) => {
    sessionStorage.setItem('caredesk-session-user', agentId);
    const state = window as any;
    state.__hidden = false;
    Object.defineProperty(document, 'visibilityState', { get: () => state.__hidden ? 'hidden' : 'visible' });
    state.__notifications = [];
    state.Notification = class {
      static permission = 'granted';
      closed = false;
      constructor(public title: string, public options: any) { state.__notifications.push(this); }
      close() { this.closed = true; }
    };
    state.WebSocket = class {
      onopen: any; onmessage: any; onclose: any;
      constructor() { state.__live = this; setTimeout(() => this.onopen?.(), 0); }
      send() {}
      close() { this.onclose?.(); }
    };
  }, { agentId });
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    let body: any = {};
    if (path.endsWith('/health')) body = { database: 'UP', auth: 'off' };
    else if (path.endsWith('/me')) body = { userId: agentId, role, workspaceId };
    else if (path.endsWith('/batch')) {
      const ops = route.request().postDataJSON().ops;
      body = { results: ops.map((op: any) => {
        if (op.kind === 'rpc') {
          if (op.fn !== 'my_live_calls') return { data: null, error: null };
          queries.push({ rpc: op.fn });
          const rows = calls.filter((r) => !r.ended_at && ['ringing', 'answered'].includes(r.status) &&
            (r.agent_id === agentId || (!r.agent_id && r.direction === 'inbound' && r.status === 'ringing')));
          return { data: rows.map((r) => role === 'admin' ? { id: r.id, agent_id: r.agent_id, direction: r.direction,
            status: r.status, started_at: r.started_at, ended_at: r.ended_at, restricted: true } : r), error: null };
        }
        const spec = op.spec;
        queries.push(spec);
        let rows: any[] = spec.table === 'profiles' ? [{ id: agentId, role, active: true, workspace_id: workspaceId }]
          : spec.table === 'workspaces' ? [{ id: workspaceId, name: 'Test workspace', settings: {} }]
          : spec.table === 'v_calls' ? [...calls] : [];
        for (const f of spec.filters || []) rows = rows.filter((r) => f.op === 'eq' ? r[f.col] === f.val
          : f.op === 'is' ? r[f.col] == f.val : f.op === 'in' ? f.val.includes(r[f.col])
          : f.op === 'gte' ? r[f.col] >= f.val : true);
        if (spec.limit) rows = rows.slice(0, spec.limit);
        return { data: spec.mode === 'maybe' || spec.mode === 'single' ? rows[0] || null : rows, error: null, count: null };
      }) };
    } else if (path.includes('/rpc/')) body = { data: null, error: null };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  return { queries, setCalls: (rows: any[]) => { calls = rows; }, setRole: (value: string) => { role = value; } };
}

async function live(page: Page, tables = ['calls']) {
  await page.evaluate((tables) => (window as any).__live.onmessage({ data: JSON.stringify({ tables }) }), tables);
}

test('incoming popup works in a hidden tab and clears on call end', async ({ page }) => {
  const mock = await setup(page);
  await page.goto('/calls');
  await expect(page.getByRole('heading', { name: 'Calls & recordings' })).toBeVisible();
  await page.evaluate(() => { (window as any).__hidden = true; });
  mock.setCalls([callRow('incoming-1')]);
  await live(page);
  await expect(page.getByRole('alertdialog', { name: 'Incoming call' })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__notifications.length)).toBe(1);
  await live(page);
  await expect.poll(() => page.evaluate(() => (window as any).__notifications.length)).toBe(1);
  mock.setCalls([]);
  await live(page);
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__notifications[0].closed)).toBe(true);
});

test('own call survives a busy queue; a fast answer still opens the popup', async ({ page }) => {
  const others = Array.from({ length: 15 }, (_, i) => callRow(`other-${i}`, { agent_id: otherId }));
  const mock = await setup(page, [...others, callRow('own-answered', { status: 'answered' })]);
  mock.setRole('supervisor');
  await page.goto('/calls');
  const popup = page.getByRole('alertdialog', { name: 'Incoming call' });
  await expect(popup).toBeVisible();
  await expect(popup.getByText('Connected on your registered phone.')).toBeVisible();
  expect(mock.queries.some((s) => s.rpc === 'my_live_calls')).toBe(true);
  await popup.getByRole('button', { name: 'Dismiss' }).click();
  await live(page);
  await expect(popup).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__notifications.length)).toBe(1);
});

test('unassigned inbound calls alert, outbound and other agents calls do not', async ({ page }) => {
  const mock = await setup(page, [callRow('other', { agent_id: otherId }), callRow('outgoing', { direction: 'outbound' })]);
  await page.goto('/calls');
  await expect(page.getByRole('heading', { name: 'Calls & recordings' })).toBeVisible();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  mock.setCalls([callRow('queue', { agent_id: null })]);
  await live(page);
  await expect(page.getByRole('alertdialog', { name: 'Incoming call' })).toBeVisible();
});

test('reconnect recovers a missed inbound call while hidden, with private notification text', async ({ page }) => {
  const mock = await setup(page);
  await page.goto('/calls');
  await expect(page.getByRole('heading', { name: 'Calls & recordings' })).toBeVisible();
  mock.setCalls([callRow('reconnected')]);
  await page.evaluate(() => { (window as any).__hidden = true; (window as any).__live.onopen(); });
  await expect(page.getByRole('alertdialog', { name: 'Incoming call' })).toBeVisible();
  const notification = await page.evaluate(() => (window as any).__notifications[0].options);
  expect(notification.body).toBe('Open CareDesk to view the call. Answer on your registered phone.');
});

test('stale calls never show incoming alerts', async ({ page }) => {
  await setup(page, [callRow('stale', { started_at: new Date(Date.now() - 11 * 60000).toISOString() })]);
  await page.goto('/calls');
  await expect(page.getByRole('heading', { name: 'Calls & recordings' })).toBeVisible();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
});

test('roles without call handling never request the popup feed', async ({ page }) => {
  const mock = await setup(page, [callRow('private-call')]);
  mock.setRole('provider');
  await page.goto('/bmm');
  await expect(page.getByText('Book My Medicare is not set up', { exact: true })).toBeVisible();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  expect(mock.queries.filter((s) => s.table === 'v_calls')).toHaveLength(0);
  expect(mock.queries.filter((s) => s.rpc === 'my_live_calls')).toHaveLength(0);
  expect(await page.evaluate(() => (window as any).__notifications.length)).toBe(0);
});

test('focus recovers a missed call even when desktop notifications are denied', async ({ page }) => {
  const mock = await setup(page);
  await page.goto('/calls');
  await expect(page.getByRole('heading', { name: 'Calls & recordings' })).toBeVisible();
  await page.evaluate(() => { (window as any).Notification.permission = 'denied'; });
  mock.setCalls([callRow('focus-recovery')]);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('alertdialog', { name: 'Incoming call' })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__notifications.length)).toBe(0);
});

test('dismissing one call shows the next incoming call without repeating its notification', async ({ page }) => {
  await setup(page, [callRow('first'), callRow('second')]);
  await page.goto('/calls');
  const popup = page.getByRole('alertdialog', { name: 'Incoming call' });
  await expect(popup).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__notifications.length)).toBe(2);
  await popup.getByRole('button', { name: 'Dismiss' }).click();
  await expect(popup).toBeVisible();
  expect(await page.evaluate(() => (window as any).__notifications[0].closed)).toBe(true);
  await popup.getByRole('button', { name: 'Dismiss' }).click();
  await expect(popup).toHaveCount(0);
  await live(page);
  await expect(popup).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__notifications.length)).toBe(2);
});

for (const [role, path] of [['telecaller', '/calls'], ['coordinator', '/calls'], ['supervisor', '/calls'], ['admin', '/settings']]) {
  test(`${role} receives an incoming popup with the appropriate privacy`, async ({ page }) => {
    const mock = await setup(page, [callRow(`role-${role}`)]);
    mock.setRole(role);
    await page.goto(path);
    const popup = page.getByRole('alertdialog', { name: 'Incoming call' });
    await expect(popup).toBeVisible();
    if (role === 'admin') {
      await expect(popup.getByText('An incoming call is on the helpline. Caller details are available to care staff.')).toBeVisible();
      await expect(popup.getByRole('button', { name: 'Answer', exact: true })).toHaveCount(0);
    }
  });
}
