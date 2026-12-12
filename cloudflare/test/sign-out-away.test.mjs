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
