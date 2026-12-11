// MyOperator users (Users API): Settings > Telephony linking, dial-time auto-link and the call's "Rang first" line.
// Kept apart from admin.ts so the auto-dialer does not load the admin module graph.
import { ApiError } from '../domain/errors';
import { normMobile } from '../db';
import type { Env } from '../env';

type J = Record<string, any>;

export interface MoUser { id: string; name: string; email: string | null; phone: string | null; extension: string | null }

/** Users on the MyOperator account (Users API, token parameter). */
export async function fetchMoUsers(env: Env): Promise<MoUser[]> {
  if (!env.MYOPERATOR_API_TOKEN) throw new ApiError(400, 'Enter the MyOperator API token first');
  const base = (env.MYOPERATOR_API_URL || 'https://developers.myoperator.co').replace(/\/$/, '');
  let last = '';
  for (const path of ['/user', '/users']) {
    const u = new URL(base + path);
    u.searchParams.set('token', env.MYOPERATOR_API_TOKEN);
    let res: Response;
    try { res = await fetch(u.toString(), { headers: { Accept: 'application/json' } }); } catch (e) { throw new ApiError(502, 'MyOperator could not be reached: ' + (e as Error).message); }
    const text = await res.text();
    last = `${res.status} ${text.slice(0, 200)}`;
    if (res.status === 404) continue;
    let j: J;
    try { j = JSON.parse(text); } catch { throw new ApiError(502, 'MyOperator answered in an unexpected format: ' + text.slice(0, 160)); }
    if (!res.ok || /error|fail/i.test(String(j.status || '')) || j.code >= 400) {
      throw new ApiError(res.status === 401 || res.status === 403 || j.code === 401 ? 400 : 502, 'MyOperator refused the API token: ' + (j.message || j.details || text.slice(0, 160)));
    }
    const list: J[] = Array.isArray(j) ? j : Array.isArray(j.data) ? j.data : Array.isArray(j.data?.users) ? j.data.users : Array.isArray(j.users) ? j.users : Array.isArray(j.data?.data) ? j.data.data : [];
    return list.map((x) => ({
      id: String(x.uuid ?? x.id ?? x.user_id ?? x.user_uuid ?? ''),
      name: String(x.name ?? [x.first_name, x.last_name].filter(Boolean).join(' ') ?? ''),
      email: x.email ? String(x.email) : null,
      phone: normMobile(x.contact_number ?? x.mobile ?? x.phone ?? x.contact ?? x.number ?? null),
      extension: x.extension != null ? String(x.extension) : null,
    })).filter((x) => x.id);
  }
  throw new ApiError(502, 'MyOperator users API not found: ' + last);
}

/** The MyOperator user every outgoing call rings first, when Settings > Telephony > "One phone for all outgoing calls"
 *  is saved: the user whose mobile is that number (a MyOperator user id is accepted too). Null when nothing is saved,
 *  then each CRM login dials through its own linked agent. The users list is shared with rangFirst (5 minutes);
 *  if MyOperator cannot be reached, the last list read is used. */
export async function outboundUser(env: Env): Promise<string | null> {
  const want = env.MYOPERATOR_OUTBOUND_NUMBER?.trim();
  if (!want) return null;
  if (!moUsersCache || Date.now() - moUsersCache.at > 300_000) {
    try { moUsersCache = { at: Date.now(), users: await fetchMoUsers(env) }; } catch (e) { if (!moUsersCache) throw e; }
  }
  const phone = normMobile(want);
  const hit = moUsersCache.users.find((u) => phone && u.phone === phone) || moUsersCache.users.find((u) => u.id === want);
  if (!hit) {
    throw new ApiError(409, `No MyOperator user has the mobile ${want}. Add a MyOperator user with that number, or change Settings > Telephony > One phone for all outgoing calls.`);
  }
  return hit.id;
}

/** Who MyOperator rings first on an agent-first dial: the MyOperator user's name and the last 4 digits of its phone,
 *  saved on the call (calls.raw.rang_first) so the call drawer can say whose phone it was. The users list is kept
 *  5 minutes per Worker instance and never waited on for more than 2.5 s; null fields when MyOperator does not say. */
let moUsersCache: { at: number; users: MoUser[] } | null = null;
export async function rangFirst(env: Env, moUserId: string): Promise<{ mo_user_id: string; name: string | null; phone_last4: string | null }> {
  if (!moUsersCache || Date.now() - moUsersCache.at > 300_000) {
    const users = await Promise.race([
      fetchMoUsers(env).catch(() => null),
      new Promise<null>((r) => setTimeout(() => r(null), 2500)),
    ]);
    if (users) moUsersCache = { at: Date.now(), users };
  }
  const u = moUsersCache?.users.find((x) => x.id === moUserId);
  return { mo_user_id: moUserId, name: u?.name || null, phone_last4: u?.phone ? u.phone.slice(-4) : null };
}
