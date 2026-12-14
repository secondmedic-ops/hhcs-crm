import { createContext, useContext, useEffect, useRef, useState, useCallback } from 'react';
import { db, supabase, demoSession, q, rpc } from './db.js';
import { useMode } from './ModeContext.jsx';
import { setQueryCacheIdentity } from './hooks.js';
import { DEMO_USERS } from '../demo/seed.js';
import { api, getStaffSession, setStaffSession as saveStaffSession } from '../api.ts';
import { stopPush } from './push.js';
import { goAwayOnSignOut, goAvailableOnSignIn, markFreshSignIn } from './sign-out-away.js';

const AuthCtx = createContext(null);
export const useAuth = () => useContext(AuthCtx);

// What each role can open. Mirrors the RLS role matrix (slide 20).
export const NAV = [
  { to: '/feedback-list', label: 'Customer feedback', icon: 'chat', roles: ['agent', 'telecaller', 'coordinator', 'supervisor', 'medical_desk', 'client_manager', 'client_clinical'] },
  // The SecondMedic Dispatcher's workspace (partner leads, jobs, products, field team). Replaced the BMM workspace on
  // 8 Dec 2026: Book My Medicare is only a partner now.
  { to: '/dispatch', label: 'Dispatcher workspace', icon: 'board', roles: ['dispatcher', 'supervisor', 'coordinator', 'client_manager'] },
  { to: '/partners', label: 'Partners', icon: 'store', roles: ['dispatcher', 'administrator', 'supervisor', 'coordinator', 'client_manager'] },
  { to: '/fulfilment', label: 'Provider fulfilment', icon: 'swap', roles: ['provider','field_staff','supervisor','coordinator','dispatcher','agent','client_manager','client_clinical','medical_desk'] },
  { to: '/', label: 'Live dashboard', icon: 'pulse', roles: ['supervisor', 'coordinator', 'client_manager', 'client_clinical', 'medical_desk'] },
  // Seniors only, and only when the admin switched it on for the login (profiles.business_dashboard); administrators always.
  { to: '/business', label: 'Business dashboard', icon: 'rupee', roles: ['supervisor', 'client_manager', 'client_clinical'], when: (p) => p.role === 'administrator' || !!p.business_dashboard },
  { to: '/activated-cases', label: 'Activated cases', icon: 'board', roles: ['coordinator', 'supervisor', 'administrator', 'client_manager', 'client_clinical'] },
  { to: '/console', label: 'Agent console', icon: 'headset', roles: ['agent', 'telecaller', 'supervisor', 'coordinator'] },
  { to: '/leads', label: 'Provider leads', icon: 'swap', roles: ['provider', 'supervisor', 'coordinator', 'client_manager', 'agent'] },
  { to: '/cases', label: 'Cases', icon: 'folder', roles: ['agent', 'telecaller', 'coordinator', 'dispatcher', 'supervisor', 'medical_desk', 'client_manager', 'client_clinical', 'provider', 'accounts', 'lab_staff', 'doctor'] },
  // Task boards — one screen per task stage, same UI, RLS restricts cases by task + role.
  { to: '/callbacks', label: 'Callback queue', icon: 'return', roles: ['agent', 'telecaller', 'coordinator', 'supervisor', 'client_manager'] },
  { to: '/calls', label: 'Calls & recordings', icon: 'phone', roles: ['agent', 'telecaller', 'coordinator', 'supervisor', 'medical_desk', 'client_manager', 'client_clinical'] },
  { to: '/whatsapp', label: 'WhatsApp chats', icon: 'chat', roles: ['agent', 'coordinator', 'supervisor', 'medical_desk', 'client_manager', 'client_clinical'], badge: 'whatsapp' },
  { to: '/email', label: 'Email', icon: 'mail', roles: ['agent', 'coordinator', 'supervisor', 'medical_desk', 'client_manager', 'client_clinical'], badge: 'email' },
  { to: '/patients', label: 'Patients', icon: 'person', roles: ['agent', 'telecaller', 'coordinator', 'supervisor', 'medical_desk', 'client_manager', 'client_clinical'] },
  { to: '/field', label: 'Dispatch board', icon: 'pin', roles: ['coordinator', 'dispatcher', 'supervisor', 'client_manager'] },
  { to: '/my-visits', label: 'My visits', icon: 'pin', roles: ['field_staff', 'phlebotomist', 'nurse', 'physiotherapist', 'icu_nurse', 'eldercare_attendant', 'delivery_executive', 'doctor'] },
  { to: '/checklist', label: 'Assessment checklist', icon: 'list', roles: ['coordinator', 'field_staff', 'nurse', 'physiotherapist', 'icu_nurse', 'doctor', 'supervisor', 'medical_desk', 'client_manager', 'client_clinical'] },
  { to: '/knowledge', label: 'Product knowledge', icon: 'note', roles: ['agent', 'coordinator', 'supervisor', 'medical_desk', 'client_manager', 'client_clinical', 'admin', 'provider', 'field_staff'] },
  { to: '/approvals', label: 'Approvals', icon: 'stamp', roles: ['client_manager', 'supervisor', 'coordinator', 'admin'], badge: 'approvals' },
  { to: '/escalations', label: 'Escalations', icon: 'flag', roles: ['coordinator', 'supervisor', 'medical_desk', 'client_manager', 'client_clinical'], badge: 'escalations' },
  { to: '/complaints', label: 'Complaints', icon: 'alert', roles: ['agent', 'coordinator', 'supervisor', 'client_manager', 'client_clinical', 'medical_desk'] },
  { to: '/mis', label: 'MIS reports', icon: 'report', roles: ['supervisor', 'coordinator', 'client_manager', 'client_clinical'] },
  { to: '/audit', label: 'Audit trail', icon: 'shield', roles: ['supervisor', 'client_manager'] },
  { to: '/settings', label: 'Settings', icon: 'gear', roles: ['admin', 'supervisor', 'client_manager', 'coordinator', 'dispatcher', 'agent', 'medical_desk', 'client_clinical', 'field_staff', 'provider'] },
];

// Sidebar groups, in order (Shell, Settings > Side panels).
export const NAV_GROUPS = [
  ['Dispatch', ['/dispatch', '/partners']],
  ['Operate', ['/', '/business', '/activated-cases', '/fulfilment', '/leads', '/console', '/cases', '/callbacks', '/calls', '/whatsapp', '/email', '/patients', '/field', '/my-visits', '/checklist', '/knowledge']],
  ['Govern', ['/approvals', '/escalations', '/complaints', '/feedback-list', '/mis', '/audit']],
  ['Configure', ['/settings']],
];

/** Same rule as the server (allows() in cloudflare/src/api/auth.ts): the administrator (SecondMedic administrator) has
 *  every access, so it passes every role list. The platform admin ('admin') does not: it sees no patient data (DPDP). */
export const roleAllows = (roles, role) => !!role && (roles.includes(role) || role === 'administrator');

const FIELD_ROLES = ['field_staff', 'phlebotomist', 'nurse', 'physiotherapist', 'icu_nurse', 'eldercare_attendant', 'delivery_executive', 'doctor'];
export const homeFor = (role, providerId) => (role === 'field_staff' && providerId ? '/fulfilment' : FIELD_ROLES.includes(role) ? '/my-visits' : ({ agent: '/console', telecaller: '/console', admin: '/settings', provider: '/leads', accounts: '/cases', lab_staff: '/cases', dispatcher: '/dispatch' }[role] || '/'));

// Side panels (Settings > Side panels, admin only; 20261126170000_side_panel_access). The role decides what a login may
// open; the admin can hide some of those panels: the login's own list (profiles.nav_hidden), else the role preset
// (workspace settings nav_hidden_by_role). Settings always stays (Profile & security). Hiding a panel removes it from
// the menu and its list page; links from other screens (a case opened from the Agent console) still open.
export const NAV_LOCKED = ['/settings'];
export const roleNav = (p) => (p ? NAV.filter((n) => roleAllows(n.roles, p.role) && (!n.when || n.when(p))) : []);
export const presetHidden = (role, ws) => ws?.settings?.nav_hidden_by_role?.[role] || [];
export const hiddenPanels = (p, ws) => (p?.nav_hidden ?? presetHidden(p?.role, ws)).filter((t) => !NAV_LOCKED.includes(t));
export const navFor = (p, ws) => { const h = hiddenPanels(p, ws); return roleNav(p).filter((n) => !h.includes(n.to)); };
/** The role's home page, or the first panel this login still sees when the admin hid it. */
export const homeOf = (p, ws) => {
  const home = homeFor(p.role, p.provider_id);
  if (!hiddenPanels(p, ws).includes(home)) return home;
  return navFor(p, ws)[0]?.to || home;
};

// Supabase announces SIGNED_IN again each time the tab is shown; the profile is re-read for that at most this often.
const PROFILE_FRESH_MS = 10 * 60e3;

export function AuthProvider({ children }) {
  const { isDemo, isLocal } = useMode();
  const [profile, setProfile] = useState(null);
  const [workspace, setWorkspace] = useState(null);
  const [loading, setLoading] = useState(true);
  const [mfa, setMfa] = useState(null); // { factorId, userId } while a second factor is owed
  const [noProfile, setNoProfile] = useState(false); // signed in to Supabase, but no CareDesk profile yet
  const [staffSession, setStaffSession] = useState(null);
  const loaded = useRef({ userId: null, at: 0 }); // whose profile is on screen, and when it was read

  const load = useCallback(async (userId) => {
    if (!userId) {
      setQueryCacheIdentity(null);
      saveStaffSession(null); setStaffSession(null); setProfile(null); setWorkspace(null); return;
    }
    let p = null, why = null, spaces = [];
    try {
      let early = null;
      if (!isDemo) {
        // Who am I, my profile and my workspace travel together: one network trip instead of three in a row. A staff
        // session acts as someone else (known only from the first answer), so it still reads the profile afterwards.
        const asked = userId;
        early = getStaffSession() ? null : Promise.all([
          q(db.from('profiles').select('*').eq('id', asked).maybeSingle()).catch(() => null),
          q(db.from('workspaces').select('*').limit(5)).catch(() => []),
        ]);
        const me = await api.me();
        userId = me.userId;
        if (userId === asked && early) [p, spaces] = await early;
        setQueryCacheIdentity(userId);
        setStaffSession(me.staffSession || null);
      } else {
        setQueryCacheIdentity(userId);
      }
      if (!p) p = await q(db.from('profiles').select('*').eq('id', userId).maybeSingle());
    }
    catch (e) { why = e.message || String(e); }
    if (!p && isDemo) {
      const demoU = DEMO_USERS.find((x) => x.id === userId);
      if (demoU) {
        p = {
          ...demoU,
          active: true,
          workspace_id: 'w0000000-0000-4000-8000-000000000001',
          created_at: new Date().toISOString(),
        };
        why = null;
      }
    }
    // a password sign-in makes an agent Available for automatic callbacks (not a reload, not a staff session)
    if (p && !isDemo && !getStaffSession()) p = await goAvailableOnSignIn(p, rpc);
    setProfile(p);
    // false = no problem; true = no profile row; text = the server's error (shown on the start screen)
    setNoProfile(!p && !isDemo && !isLocal ? (why || true) : false);
    if (p) {
      let ws = (spaces || []).find((x) => x.id === p.workspace_id) || null;
      try { if (!ws) ws = await q(db.from('workspaces').select('*').eq('id', p.workspace_id).maybeSingle()); } catch {}
      setWorkspace(ws || { id: p.workspace_id, name: 'Hinduja Hospital', settings: {} });
    }
    return p;
  }, [isDemo, isLocal]);

  useEffect(() => {
    (async () => {
      try {
        const picked = demoSession.restore();
        if (picked) {
          await load(picked);
        } else if (isDemo || isLocal) {
          await load(null);
        } else {
          const { data } = await supabase.auth.getSession();
          await gate(data.session?.user?.id);
          supabase.auth.onAuthStateChange((e, s) => {
            if (e === 'MFA_CHALLENGE_VERIFIED') return;
            // Not a new sign-in: the session just read above (INITIAL_SESSION), or the same user coming back to this tab
            // (SIGNED_IN). Reading everything again each time made the whole app reload and redraw on every tab switch.
            if ((e === 'INITIAL_SESSION' || e === 'SIGNED_IN') && s?.user?.id && s.user.id === loaded.current.userId
              && Date.now() - loaded.current.at < PROFILE_FRESH_MS) return;
            gate(s?.user?.id);
          });
        }
      } finally { setLoading(false); }
    })();
  }, [load, isDemo, isLocal]);

  // Slide 20: multi-factor login. A user with a verified authenticator must pass it before any data loads.
  async function gate(userId) {
    if (userId !== loaded.current.userId) loaded.current = { userId: null, at: 0 };
    if (!userId) { setQueryCacheIdentity(null); setMfa(null); return load(null); }
    setQueryCacheIdentity(userId);
    const { data } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    if (data?.nextLevel === 'aal2' && data?.currentLevel !== 'aal2') {
      const f = await supabase.auth.mfa.listFactors();
      const factor = (f.data?.totp || []).find((x) => x.status === 'verified');
      if (factor) { setProfile(null); setMfa({ factorId: factor.id, userId }); return undefined; }
    }
    setMfa(null);
    const p = await load(userId);
    loaded.current = p ? { userId, at: Date.now() } : { userId: null, at: 0 };
    return p;
  }
  const verifyMfa = async (code) => {
    const ch = await supabase.auth.mfa.challenge({ factorId: mfa.factorId });
    if (ch.error) throw ch.error;
    const v = await supabase.auth.mfa.verify({ factorId: mfa.factorId, challengeId: ch.data.id, code: code.trim() });
    if (v.error) throw v.error;
    const userId = mfa.userId;
    setMfa(null);
    await load(userId);
  };

  // Slide 20: auto-logout after inactivity (workspace setting, default 30 min; off in demo)
  useEffect(() => {
    if (isDemo || isLocal || !profile) return undefined;
    const mins = Number(workspace?.settings?.idle_logout_minutes ?? 30);
    if (!mins) return undefined;
    let last = Date.now();
    const bump = () => { last = Date.now(); };
    const evs = ['pointerdown', 'keydown', 'scroll', 'touchstart'];
    evs.forEach((e) => window.addEventListener(e, bump, { passive: true }));
    const t = setInterval(() => {
      if (Date.now() - last > mins * 60000) {
        sessionStorage.setItem('caredesk.idle', '1');
        signOut();
      }
    }, 20000);
    return () => { clearInterval(t); evs.forEach((e) => window.removeEventListener(e, bump)); };
  }, [profile?.id, workspace?.settings?.idle_logout_minutes]);

  const signIn = async (email, password) => {
    markFreshSignIn();
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
  };
  const signInDemo = async (userId) => {
    if (!isDemo && !isLocal) throw new Error('Sign in with your supervisor email and password first.');
    saveStaffSession(null);
    if (supabase) await supabase.auth.signOut().catch(() => {});
    demoSession.set(userId); await load(userId);
  };
  const switchUser = async (staffId) => {
    if (isDemo) throw new Error('Audited staff access is available on the live site and in the local Worker test.');
    const s = await api.startStaffSession(staffId);
    saveStaffSession(s.id);
    // Reload clears all prior-role data, call panels and in-flight loaders.
    window.location.assign('/');
  };
  const returnToSupervisor = async () => {
    try { await api.endStaffSession(); }
    finally { saveStaffSession(null); window.location.assign('/'); }
  };
  // after sign-out the address goes back to "/", so the next person who logs in lands on their own role's home page,
  // not on the page the previous user was on (e.g. Settings)
  const resetAddress = () => { try { window.history.replaceState(null, '', '/'); } catch { /* not a browser */ } };
  const signOut = async () => {
    try {
      // a chosen sign-out stops this phone's pushes; an idle sign-out keeps them, so the user is still told about new work
      if (!isDemo && !isLocal && !staffSession && sessionStorage.getItem('caredesk.idle') !== '1') await stopPush().catch(() => {});
      // any sign-out, chosen or idle, goes Away first so no automatic callback rings a user who has left
      // (not when a supervisor leaves a staff session: that agent is still signed in themselves)
      if (!isDemo && !staffSession) await goAwayOnSignOut(profile, rpc);
      if (staffSession && !isDemo) await api.endStaffSession().catch(() => {});
      if (isDemo || isLocal) {
        demoSession.set(null);
      } else if (supabase) {
        await supabase.auth.signOut().catch(() => {});
      }
    } catch {
      /* ignore sign out errors */
    } finally {
      try {
        demoSession.set(null);
        sessionStorage.clear();
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const k = localStorage.key(i);
          if (k && (k.startsWith('sb-') || k.includes('auth') || k.includes('token') || k.includes('caredesk'))) {
            localStorage.removeItem(k);
          }
        }
      } catch { /* storage blocked */ }
      setProfile(null);
      setMfa(null);
      setNoProfile(false);
      resetAddress();
      window.location.href = '/';
    }
  };
  const can = (...roles) => !!profile && roleAllows(roles, profile.role);
  const isClient = profile && ['client_manager', 'client_clinical'].includes(profile.role);
  const isOps = profile && roleAllows(['agent', 'telecaller', 'coordinator', 'dispatcher', 'supervisor', 'medical_desk'], profile.role);

  return (
    <AuthCtx.Provider value={{ profile, workspace, loading, mfa, noProfile, verifyMfa, signIn, signInDemo, switchUser, staffSession, returnToSupervisor, signOut, can, isClient, isOps, reload: () => load(profile?.id), retry: async () => { const { data } = await supabase.auth.getSession(); await load(data.session?.user?.id); } }}>
      {children}
    </AuthCtx.Provider>
  );
}
