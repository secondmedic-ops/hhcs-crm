// Signing out sets the user Away (src/lib/sign-out-away.js), so the auto-dialer, which rings only Available users,
// never calls an agent who has signed out (user's decision of 12 Dec 2026).
import { test, expect } from 'vitest';
import { goAwayOnSignOut, AWAY_ROLES } from '../../src/lib/sign-out-away.js';

const recorder = () => { const calls = []; const call = async (fn, args) => { calls.push([fn, args]); return { available: false }; }; return { calls, call }; };

test('every role the auto-dialer can ring goes Away on sign-out, even when the screen thought it was Away', async () => {
  for (const role of ['agent', 'coordinator', 'supervisor', 'administrator']) {
    expect(AWAY_ROLES).toContain(role);
    const r = recorder();
    expect(await goAwayOnSignOut({ id: 'u1', role, available: false }, r.call)).toBe(true);
    expect(r.calls).toEqual([['set_my_availability', { p_available: false }]]);
  }
});

test('roles without the Available switch, or no profile, make no call', async () => {
  for (const p of [null, { role: 'field_staff' }, { role: 'client_manager' }, { role: 'provider' }]) {
    const r = recorder();
    expect(await goAwayOnSignOut(p, r.call)).toBe(false);
    expect(r.calls).toEqual([]);
  }
});

test('a refused or slow request never stops the sign-out', async () => {
  expect(await goAwayOnSignOut({ role: 'agent' }, async () => { throw new Error('offline'); })).toBe(false);
  expect(await goAwayOnSignOut({ role: 'agent' }, () => { throw new Error('sync'); })).toBe(false);
  const t0 = Date.now();
  expect(await goAwayOnSignOut({ role: 'agent' }, () => new Promise(() => {}), 50)).toBe(false);
  expect(Date.now() - t0).toBeLessThan(1000);
});

// Signing in with the password makes an agent Available again, so a signed-in agent gets the automatic callbacks.
import { goAvailableOnSignIn, markFreshSignIn } from '../../src/lib/sign-out-away.js';
const memStore = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) }; };
const okCall = () => { const calls = []; const call = async (fn, args) => { calls.push([fn, args]); return { available: true, available_since: 'T' }; }; return { calls, call }; };

test('a password sign-in makes an Away agent Available, once', async () => {
  const store = memStore(); const r = okCall();
  markFreshSignIn(store);
  const p = await goAvailableOnSignIn({ id: 'a', role: 'agent', active: true, available: false }, r.call, store);
  expect(p.available).toBe(true);
  expect(r.calls).toEqual([['set_my_availability', { p_available: true }]]);
  // the next load (a reload, or the agent pressed Away and reopened the app) leaves them as they are
  const again = await goAvailableOnSignIn({ id: 'a', role: 'agent', active: true, available: false }, r.call, store);
  expect(again.available).toBe(false);
  expect(r.calls.length).toBe(1);
});

test('no sign-in, other roles, inactive or already Available: nothing changes', async () => {
  const r = okCall();
  expect((await goAvailableOnSignIn({ role: 'agent', active: true, available: false }, r.call, memStore())).available).toBe(false);
  for (const p of [{ role: 'supervisor', active: true }, { role: 'coordinator', active: true }, { role: 'agent', active: false },
    { role: 'agent', active: true, available: true }]) {
    const store = memStore(); markFreshSignIn(store);
    expect(await goAvailableOnSignIn(p, r.call, store)).toBe(p);
  }
  expect(r.calls).toEqual([]);
  const store = memStore(); markFreshSignIn(store);
  const p = { role: 'agent', active: true, available: false };
  expect(await goAvailableOnSignIn(p, async () => { throw new Error('offline'); }, store)).toBe(p);
});
