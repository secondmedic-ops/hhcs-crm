// Signing out (the Sign out button or the idle auto-logout) switches the user to Away first, so the auto-dialer never
// rings someone who has left: no automatic callback or follow-up reaches a signed-out agent (user's decision of
// 12 Dec 2026). The dialer only rings Available users (autodial_claim). Signing in again does not switch them back:
// they press Available when their next shift starts.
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
