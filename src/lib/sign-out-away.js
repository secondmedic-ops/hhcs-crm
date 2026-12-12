// Signing out (the Sign out button or the idle auto-logout) switches the user to Away first, so the auto-dialer never
// rings someone who has left: no automatic callback or follow-up reaches a signed-out agent (user's decision of
// 12 Dec 2026). The dialer only rings Available users (autodial_claim).
// Signing in (typing the password) switches an agent back to Available, so a signed-in agent gets the callbacks
// without pressing anything (same day: agents were signed in but left Away, and no callback reached them). Opening the
// app with a saved session does not: an agent who chose Away stays Away after a reload.
// Called for every role that has the Available switch, whatever the screen last showed: the idle timer keeps an old
// copy of the profile, so "available" there may be out of date. A role without the switch is refused and ignored.
export const AWAY_ROLES = ['agent', 'telecaller', 'coordinator', 'supervisor', 'administrator'];

/** call = rpc(fn, args). Never throws and never holds sign-out up longer than waitMs. */
export async function goAwayOnSignOut(profile, call, waitMs = 4000) {
  if (!profile || !AWAY_ROLES.includes(profile.role)) return false;
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(call('set_my_availability', { p_available: false })).then(() => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), waitMs); }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Roles made Available by a sign-in: agents only (supervisors, coordinators and administrators choose for themselves). */
export const SIGN_IN_AVAILABLE_ROLES = ['agent'];
const FRESH = 'caredesk.fresh_signin';

/** Call just before signing in with a password: the next profile load is a real sign-in. */
export function markFreshSignIn(store = globalThis.sessionStorage) {
  try { store?.setItem(FRESH, '1'); } catch { /* storage blocked */ }
}

/** On a profile load: when it follows a password sign-in, an active agent who is Away becomes Available.
 *  Returns the profile to show (with available = true when switched). The mark is used once. Never throws. */
export async function goAvailableOnSignIn(profile, call, store = globalThis.sessionStorage) {
  let fresh = false;
  try { fresh = store?.getItem(FRESH) === '1'; if (fresh) store.removeItem(FRESH); } catch { /* storage blocked */ }
  if (!fresh || !profile?.active || profile.available || !SIGN_IN_AVAILABLE_ROLES.includes(profile.role)) return profile;
  try {
    const r = await call('set_my_availability', { p_available: true });
    return r?.available ? { ...profile, available: true, available_since: r.available_since ?? new Date().toISOString() } : profile;
  } catch {
    return profile;
  }
}
