import { useCallback, useEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { db, q, rpc, resetDemo, subscribe } from '../lib/db.js';
import { useMode } from '../lib/ModeContext.jsx';
import { homeFor, navFor, NAV_GROUPS as GROUPS, roleAllows, useAuth } from '../lib/auth.jsx';
import { useKey, useLoad } from '../lib/hooks.js';
import { ago, dayLong, dayStr, istDateStr, PRODUCT_CATEGORIES, ROLE_LABEL } from '../lib/fmt.js';
import Icon from './icons.jsx';
import CommandBar from './CommandBar.jsx';
import { preloadRoute } from '../App.jsx';
import { Avatar, Button, Badge, Skeleton, useToast } from './ui.jsx';
import { DEMO_USERS } from '../demo/seed.js';
import { alertNotification, prepareCallAlerts } from '../lib/call-alerts.js';
import { enableWebPush, isIos, startPush, webPushState } from '../lib/push.js';

export default function Shell() {
  const { profile, workspace, signOut, staffSession } = useAuth();
  const { isDemo, isLocal } = useMode();
  const [cmd, setCmd] = useState(false);
  const [menu, setMenu] = useState(false);
  const loc = useLocation();
  useKey('mod+k', useCallback(() => setCmd(true), []));
  useKey('escape', useCallback(() => setMenu(false), []));
  useEffect(() => setMenu(false), [loc.pathname]);
  const goTo = useNavigate();
  // Android app / iPhone home-screen app / browser with alerts turned on: this device gets a push for each of this
  // user's notifications, also while CareDesk is closed
  // (not in the demo, the local test or a supervisor's audited staff session)
  useEffect(() => {
    if (!profile?.id || isDemo || isLocal || staffSession) return;
    startPush((link) => goTo(link));
  }, [profile?.id, isDemo, isLocal, !!staffSession]); // eslint-disable-line react-hooks/exhaustive-deps

  const items = navFor(profile, workspace);
  const counts = useLoad(async () => {
    const sees = (to) => items.some((n) => n.to === to);   // only badges for panels this login sees
    const [a, e, w, m] = await Promise.all([
      sees('/approvals') ? q(db.from('approvals').select('id', { count: 'exact', head: true }).eq('status', 'pending')).catch(() => 0) : 0,
      sees('/escalations') ? q(db.from('escalations').select('id', { count: 'exact', head: true }).neq('status', 'resolved')).catch(() => 0) : 0,
      sees('/whatsapp') ? q(db.from('v_whatsapp_chats').select('id', { count: 'exact', head: true }).eq('needs_reply', true)).catch(() => 0) : 0,
      sees('/email') ? q(db.from('v_email_threads').select('id', { count: 'exact', head: true }).eq('needs_reply', true)).catch(() => 0) : 0,
    ]);
    return { approvals: a, escalations: e, whatsapp: w, email: m };
  }, [profile?.id, items.length], ['approvals', 'escalations', 'interactions', 'cases']);

  useEffect(() => {
    const t = setTimeout(() => {
      items.forEach((item) => preloadRoute(item.to));
      preloadRoute('cases-detail');
    }, 1200);
    return () => clearTimeout(t);
  }, [profile?.role, items.length]);
  return (
    <div className="shell">
      {menu && <div className="side-scrim" onClick={() => setMenu(false)} />}
      <aside className={`side ${menu ? 'open' : ''}`}>
        <div className="brand">
          <div className="brand-mark">HC</div>
          <div className="col" style={{ gap: 0 }}>
            <span className="brand-name">{workspace?.brand_name || 'CareDesk'}</span>
            <span className="brand-sub">CareDesk · operated by SecondMedic</span>
          </div>
          <button className="btn ghost sm menu-close-btn" onClick={() => setMenu(false)} aria-label="Close navigation" style={{ color: 'var(--side-ink)', marginLeft: 'auto' }}><Icon name="x" /></button>
        </div>
        <nav className="nav" aria-label="Main" onClick={() => setMenu(false)}>
          {GROUPS.map(([g, paths]) => {
            const list = items.filter((i) => paths.includes(i.to));
            if (!list.length) return null;
            return (
              <div key={g}>
                <div className="nav-group">{g}</div>
                {list.map((n) => (
                  <NavLink key={n.to} to={n.to} end={n.to === '/'} onMouseEnter={() => preloadRoute(n.to)} onFocus={() => preloadRoute(n.to)} onTouchStart={() => preloadRoute(n.to)}>
                    <Icon name={n.icon} />{n.label}
                    {n.badge && counts.data?.[n.badge] > 0 && <span className="count">{counts.data[n.badge]}</span>}
                  </NavLink>
                ))}
              </div>
            );
          })}
        </nav>
        <div className="side-foot">
          <div className="who">
            <Avatar name={profile.full_name} dark />
            <div className="grow col" style={{ gap: 0 }}>
              <span className="truncate" style={{ color: '#fff' }}>{profile.full_name}</span>
              <span className="tiny" style={{ color: 'var(--side-muted)' }}>{ROLE_LABEL[profile.role]}{profile.agent_code ? ` · ${profile.agent_code}` : ''}</span>
            </div>
            <button className="btn ghost sm" style={{ color: 'var(--side-ink)' }} onClick={() => signOut()} title="Sign out" aria-label="Sign out"><Icon name="out" /></button>
          </div>
          <div className="tiny mt-8" style={{ color: 'var(--side-muted)' }}>
            <a href="/terms" style={{ color: 'inherit' }}>Terms</a> · <a href="/privacy" style={{ color: 'inherit' }}>Privacy</a> · DPDP Act 2023
          </div>
        </div>
      </aside>
      <div className="main">
        {staffSession && <StaffSessionBanner />}
        {(isDemo || isLocal) && <DemoBar />}
        <header className="topbar">
          <button className="btn ghost sm menu-btn" onClick={() => setMenu((m) => !m)} aria-label="Menu"><Icon name="menu" /></button>
          <button className="cmd-trigger" onClick={() => setCmd(true)}>
            <Icon name="search" /> <span>Search or ask anything…</span>
            <span className="kbd" style={{ marginLeft: 'auto' }}>Ctrl K</span>
          </button>
          <div className="grow" />
          <Availability />
          <Notifications />
        </header>
        <main className="page"><Outlet /></main>
      </div>
      <nav className="mobile-bottom-nav" aria-label="Mobile Navigation">
        {items.slice(0, 4).map((n) => (
          <NavLink key={n.to} to={n.to} end={n.to === '/'}>
            <Icon name={n.icon} size={18} />
            <span className="truncate">{n.label.split(' ')[0]}</span>
          </NavLink>
        ))}
        <button type="button" onClick={() => setMenu(true)}>
          <Icon name="menu" size={18} />
          <span>More</span>
        </button>
      </nav>
      {cmd && <CommandBar onClose={() => setCmd(false)} />}
    </div>
  );
}

function StaffSessionBanner() {
  const { staffSession, returnToSupervisor } = useAuth();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => { returnToSupervisor(); }, Math.max(0, new Date(staffSession.expiresAt).getTime() - Date.now()));
    return () => clearTimeout(t);
  }, [staffSession.id]);
  return <div className="panel-body row wrap gap-12" role="status" style={{ borderBottom: '1px solid var(--line)' }}>
    <div className="grow"><strong>{staffSession.staffName} - Supervisor ({staffSession.supervisorName})</strong><div className="tiny muted">Working with this staff member's permissions. Every action keeps your supervisor identity in the audit trail.</div></div>
    <Button disabled={busy} onClick={() => { setBusy(true); returnToSupervisor(); }}>Return to supervisor</Button>
  </div>;
}

// Available / Away for auto-dialled callbacks: the dialer rings only agents who are Available, linked to MyOperator
// and not on a call. Shown to the roles that take callbacks.
function Availability() {
  const { profile, reload } = useAuth();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  if (!profile.active || !roleAllows(['agent', 'coordinator', 'supervisor'], profile.role)) return null;
  const on = !!profile.available;
  const toggle = async () => {
    setBusy(true);
    try {
      const r = await rpc('set_my_availability', { p_available: !on });
      await reload();
      if (r?.available && !r.linked) toast.error('You are Available, but your login is not linked to MyOperator yet, so no calls can be routed to you.');
      else toast(r?.available ? 'Available in CRM: eligible for automatic callbacks when linked, free and auto-dial is on' : 'Away: no auto-dialled callbacks');
    } catch (e) { toast.error(e.message); } finally { setBusy(false); }
  };
  return (
    <Button size="sm" kind={on ? 'primary' : undefined} disabled={busy} onClick={toggle} aria-pressed={on}
      title={on ? 'Available in CRM. Automatic callbacks require an active eligible role, MyOperator link, no active call and auto-dial on. Signing out sets you Away; agents are set Available when they sign in. Partner availability is separate. Click to go Away.' : 'Click to receive auto-dialled callbacks'}>
      <span className="dot" style={{ color: on ? 'var(--ok)' : 'var(--faint)' }} />{on ? 'Available' : 'Away'}
    </Button>
  );
}

function Notifications() {
  const { profile } = useAuth();
  const [open, setOpen] = useState(false);
  const nav = useNavigate();
  const toast = useToast();
  const { data, reload } = useLoad(() => q(db.from('notifications').select('*').order('created_at', { ascending: false }).limit(50)), [], ['notifications']);
  const unread = (data || []).filter((n) => !n.read_at).length;
  useEffect(() => { prepareCallAlerts(); return subscribe(['notifications'], () => {}); }, []);
  // Every notice that arrives while CareDesk is open is announced once (toast + device alert), also when the tab was in
  // the background; at sign-in only one written in the last 8 seconds. Several for the same case are announced as one.
  const lastSeen = useRef(null);
  useEffect(() => {
    if (!data) return;
    const since = lastSeen.current ?? Date.now() - 8000;
    lastSeen.current = Math.max(lastSeen.current ?? 0, ...data.map((n) => Date.parse(n.created_at)));
    const links = new Set();
    data.filter((n) => !n.read_at && Date.parse(n.created_at) > since)
      .sort((a, b) => (b.kind === 'case_handoff') - (a.kind === 'case_handoff'))
      .filter((n) => !n.link || (!links.has(n.link) && links.add(n.link)))
      .slice(0, 3)
      .forEach((n) => {
        toast(n.title, n.kind === 'danger' ? 'error' : 'info');
        if (n.user_id) alertNotification(n, () => { if (n.link) nav(n.link); });
      });
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps
  const markAll = async () => { await db.from('notifications').update({ read_at: new Date().toISOString() }).is('read_at', null); reload(); };
  // a call from the call log (no webhooks), told once it has ended ("Answered call" / "Missed call"): its card stays
  // until opened or dismissed, for 30 minutes at most
  const call = (data || []).find((n) => n.kind === 'incoming_call' && !n.read_at && Date.now() - new Date(n.created_at) < 30 * 60e3);
  const closeCall = async (go) => {
    await db.from('notifications').update({ read_at: new Date().toISOString() }).eq('id', call.id);
    reload();
    if (go && call.link) nav(call.link);
  };
  // a service on one of this user's cases is about to end (cron service_end_scan): its card stays until opened or
  // dismissed, for 24 hours at most; a call card always comes first
  const ending = !call && (data || []).find((n) => n.kind === 'service_ending' && !n.read_at && Date.now() - new Date(n.created_at) < 24 * 3600e3);
  const closeEnding = async (go) => {
    await db.from('notifications').update({ read_at: new Date().toISOString() }).eq('id', ending.id);
    reload();
    if (go && ending.link) nav(ending.link);
  };
  // the customer answered the quote and terms online (quote_terms_respond): a card for the case owner until opened or
  // dismissed (no time limit, so an answer that came in while they were away is shown at their next sign-in)
  const answer = !call && (data || []).find((n) => n.kind === 'quote_response' && !n.read_at);
  const closeAnswer = async (go) => {
    await db.from('notifications').update({ read_at: new Date().toISOString() }).eq('id', answer.id);
    reload();
    if (go && answer.link) nav(answer.link);
  };
  // a case was passed to this agent (trg_case_pending_agent_notify) or coordinator (trg_case_pending_coordinator_notify,
  // or the forward-for-review / assignment notice that stands in for it when written in the same moment): a card until
  // opened or dismissed, for 24 hours at most
  const passKinds = roleAllows(['agent', 'telecaller'], profile.role) ? ['case_handoff']
    : profile.role === 'coordinator' ? ['case_handoff', 'case_assignment'] : [];
  const passed = !call && !answer && passKinds.length > 0
    && (data || []).find((n) => passKinds.includes(n.kind) && n.user_id && !n.read_at && Date.now() - new Date(n.created_at) < 24 * 3600e3);
  const closePassed = async (go) => {
    let mark = db.from('notifications').update({ read_at: new Date().toISOString() }).is('read_at', null).in('kind', passKinds);
    mark = passed.link ? mark.eq('link', passed.link) : mark.eq('id', passed.id);
    await mark;
    reload();
    if (go && passed.link) nav(passed.link);
  };
  // a case was sent to the Dispatcher to find a partner (ask_dispatcher_for_partner, role notice): a card until opened or
  // dismissed, no time limit, so a request made while the Dispatcher was away is shown at their next sign-in
  const partnerAsk = !call && !answer && !passed && (data || []).find((n) => n.kind === 'partner_needed' && !n.read_at);
  const closePartnerAsk = async (go) => {
    let mark = db.from('notifications').update({ read_at: new Date().toISOString() }).is('read_at', null).eq('kind', 'partner_needed');
    mark = partnerAsk.link ? mark.eq('link', partnerAsk.link) : mark.eq('id', partnerAsk.id);
    await mark;
    reload();
    if (go && partnerAsk.link) nav(partnerAsk.link);
  };
  return (
    <div style={{ position: 'relative' }}>
      {partnerAsk && (
        <div className="screenpop" role="alertdialog" aria-label="Allocate partners" style={{ borderTop: '4px solid var(--warn)' }}>
          <div className="screenpop-head"><strong>{partnerAsk.title}</strong><span className="tiny faint" style={{ marginLeft: 'auto' }}>{ago(partnerAsk.created_at)}</span></div>
          <div className="panel-body">
            {partnerAsk.body && <div className="small">{partnerAsk.body}</div>}
            <div className="tiny muted mt-8">Open the case, choose one partner for each service in Partner selection (Select partner adds a partner and its price), then press Submit to agent at the bottom.</div>
            <div className="row mt-16">
              {partnerAsk.link && <Button kind="primary" icon="folder" onClick={() => closePartnerAsk(true)}>Open case</Button>}
              <Button onClick={() => closePartnerAsk(false)}>Dismiss</Button>
            </div>
          </div>
        </div>
      )}
      {answer && (
        <div className="screenpop" role="alertdialog" aria-label="Customer answered the quote" style={{ borderTop: `4px solid ${/REJECTED/.test(answer.title) ? 'var(--danger)' : 'var(--ok)'}` }}>
          <div className="screenpop-head"><strong>{answer.title}</strong><span className="tiny faint" style={{ marginLeft: 'auto' }}>{ago(answer.created_at)}</span></div>
          <div className="panel-body">
            {answer.body && <div className="small">{answer.body}</div>}
            <div className="row mt-16">
              {answer.link && <Button kind="primary" icon="folder" onClick={() => closeAnswer(true)}>Open case</Button>}
              <Button onClick={() => closeAnswer(false)}>Dismiss</Button>
            </div>
          </div>
        </div>
      )}
      {passed && (
        <div className="screenpop" role="alertdialog" aria-label="Case passed to you" style={{ borderTop: '4px solid var(--accent)' }}>
          <div className="screenpop-head"><strong>{passed.title}</strong><span className="tiny faint" style={{ marginLeft: 'auto' }}>{ago(passed.created_at)}</span></div>
          <div className="panel-body">
            {passed.body && <div className="small">{passed.body}</div>}
            <div className="row mt-16">
              {passed.link && <Button kind="primary" icon="folder" onClick={() => closePassed(true)}>Open case</Button>}
              <Button onClick={() => closePassed(false)}>Dismiss</Button>
            </div>
          </div>
        </div>
      )}
      {!answer && !passed && !partnerAsk && ending && <ServiceEndingPop note={ending} onClose={closeEnding} />}
      {call && (
        <div className="screenpop" role="alertdialog" aria-label="Recent call">
          <div className="screenpop-head"><span className="live-dot" /> <strong>{call.title}</strong><span className="tiny faint" style={{ marginLeft: 'auto' }}>{ago(call.created_at)}</span></div>
          <div className="panel-body">
            {call.body && <div className="small">{call.body}</div>}
            <div className="row mt-16">
              {call.link && <Button kind="call" icon="phone" onClick={() => closeCall(true)}>{call.link.startsWith('/console') ? 'New enquiry' : 'Open'}</Button>}
              <Button onClick={() => closeCall(false)}>Dismiss</Button>
            </div>
          </div>
        </div>
      )}
      <Button kind="ghost" onClick={() => setOpen((o) => !o)} aria-label="Notifications">
        <Icon name="bell" />{unread > 0 && <Badge kind="danger">{unread}</Badge>}
      </Button>
      {open && (
        <div className="panel" style={{ position: 'absolute', right: 0, top: 38, width: 360, zIndex: 50 }}>
          <div className="panel-head"><h3>Notifications</h3><Button size="xs" kind="ghost" onClick={markAll}>Mark all read</Button></div>
          <PhoneAlerts />
          <div style={{ maxHeight: 380, overflowY: 'auto' }}>
            {(data || []).length === 0 && <div className="empty small">You're all caught up</div>}
            {(data || []).map((n) => (
              <div key={n.id} className="list-row click" onClick={() => { setOpen(false); if (n.link) nav(n.link); }}>
                <span className="dot" style={{ color: n.read_at ? 'transparent' : n.kind === 'danger' ? 'var(--danger)' : n.kind === 'warn' ? 'var(--warn)' : 'var(--accent)' }} />
                <div className="grow">
                  <div className="strong small">{n.title}</div>
                  {n.body && <div className="small muted truncate">{n.body}</div>}
                </div>
                <span className="tiny faint nowrap">{ago(n.created_at)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** Alerts while CareDesk is closed, on an iPhone (home-screen app) or in a browser: Apple shows the permission prompt
 *  only after a tap, so it is a button here. The Android app asks by itself after sign-in (lib/push.js). */
function PhoneAlerts() {
  const { staffSession } = useAuth();
  const { isDemo, isLocal } = useMode();
  const toast = useToast();
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  const skip = isDemo || isLocal || !!staffSession;
  useEffect(() => { if (!skip) webPushState().then(setState).catch(() => setState('unsupported')); }, [skip]);
  if (skip || !state || ['native', 'unsupported', 'unavailable', 'on'].includes(state)) return null;
  const turnOn = async () => {
    setBusy(true);
    try {
      const r = await enableWebPush();
      setState(r);
      if (r === 'on') toast('Alerts are on for this device');
      else if (r === 'blocked') toast.error('Notifications are blocked for CareDesk. Allow them in this device’s settings, then try again.');
    } catch (e) { toast.error(e.message); } finally { setBusy(false); }
  };
  return (
    <div className="panel-body small" style={{ borderBottom: '1px solid var(--line)' }}>
      {state === 'install' && <>
        <strong>Alerts on this iPhone</strong>
        <div className="muted mt-4">Tap Share <span aria-hidden>⎋</span> then <b>Add to Home Screen</b>, open CareDesk from the new icon, sign in and turn alerts on here (iOS 16.4 or later).</div>
      </>}
      {state === 'off' && <div className="row gap-12">
        <span className="grow">Get alerts on this {isIos() ? 'iPhone' : 'device'} while CareDesk is closed.</span>
        <Button size="xs" kind="primary" disabled={busy} onClick={turnOn}>Turn on</Button>
      </div>}
      {state === 'blocked' && <div className="muted">Alerts are blocked for CareDesk on this device. Allow notifications for it in {isIos() ? 'Settings > Notifications > CareDesk' : 'the browser’s site settings'}.</div>}
    </div>
  );
}

/** The case's services ending soon, named inside the CRM only (the notification itself carries no service or patient
 *  name, as it also shows on the device). */
function ServiceEndingPop({ note, onClose }) {
  const caseId = (note.link || '').match(/^\/cases\/([0-9a-f-]{36})$/i)?.[1];
  const lines = useLoad(() => (caseId
    ? q(db.from('case_items').select('id,service_name,service_end_on,category,excluded').eq('case_id', caseId).not('service_end_on', 'is', null).order('service_end_on'))
    : []), [caseId], ['case_items']);
  const soon = (lines.data || []).filter((r) => !r.excluded && !PRODUCT_CATEGORIES.includes(r.category) && dayStr(r.service_end_on) >= istDateStr());
  return (
    <div className="screenpop" role="alertdialog" aria-label="Service ending">
      <div className="screenpop-head"><strong>{note.title}</strong><span className="tiny faint" style={{ marginLeft: 'auto' }}>{ago(note.created_at)}</span></div>
      <div className="panel-body">
        {note.body && <div className="small">{note.body}</div>}
        {lines.loading ? <div className="mt-12"><Skeleton lines={2} /></div> : soon.length > 0 && (
          <div className="col gap-4 mt-12">
            {soon.map((r) => <div key={r.id} className="small">{r.service_name} · ends {dayLong(r.service_end_on)}</div>)}
          </div>
        )}
        <div className="row mt-16">
          {note.link && <Button kind="primary" onClick={() => onClose(true)}>Open case</Button>}
          <Button onClick={() => onClose(false)}>Dismiss</Button>
        </div>
      </div>
    </div>
  );
}

function DemoBar() {
  const { profile, signInDemo } = useAuth();
  const { isDemo, isLocal } = useMode();
  const nav = useNavigate();
  const toast = useToast();
  const switchTo = async (id) => {
    await signInDemo(id);
    const u = DEMO_USERS.find((x) => x.id === id);
    nav(homeFor(u.role, u.provider_id));
  };
  const inbound = async (scripted) => {
    if (!roleAllows(['agent', 'coordinator', 'supervisor'], profile.role)) { toast('Switch to an agent to receive calls'); return; }
    if (isLocal) {
      const { localInboundCall } = await import('../lib/localsim.js');
      try { await localInboundCall(); toast('Test call sent to the local Worker as a MyOperator webhook'); } catch (e) { toast.error(e.message); }
      return;
    }
    const { simulateInboundCall } = await import('../demo/sim.js');
    await simulateInboundCall(scripted ? 'demo' : null);
  };
  const inboundWhatsApp = async () => {
    if (!roleAllows(['agent', 'coordinator', 'supervisor', 'medical_desk'], profile.role)) { toast('Switch to an operations login to receive WhatsApp chats'); return; }
    if (isLocal) {
      const { localInboundWhatsApp } = await import('../lib/localsim.js');
      try { await localInboundWhatsApp(); toast('Inbound WhatsApp sent to local Worker'); nav('/whatsapp'); } catch (e) { toast.error(e.message); }
      return;
    }
    const { simulateInboundWhatsApp } = await import('../demo/sim.js');
    const r = await simulateInboundWhatsApp();
    toast(`WhatsApp message received from ${r.patient_name || 'Patient'}`);
    nav(`/whatsapp?patient=${r.patient_id}`);
  };
  return (
    <div className="demo-bar no-print">
      <strong>{isLocal ? 'LOCAL TEST' : 'DEMO'}</strong>
      <span>{isLocal ? 'Real API on this computer, throw-away test database. Live data is never touched.' : 'In-browser database with sample data. Nothing leaves this browser.'}</span>
      <span className="grow" />
      <label className="row gap-4">View as
        <select value={profile.id} onChange={(e) => switchTo(e.target.value)}>
          {DEMO_USERS.map((u) => <option key={u.id} value={u.id}>{u.full_name} · {ROLE_LABEL[u.role]}</option>)}
        </select>
      </label>
      <button onClick={() => inbound(true)}>Simulate test call</button>
      <button onClick={inboundWhatsApp}>Simulate WhatsApp</button>
      {isDemo && <button onClick={() => inbound(false)}>Random inbound call</button>}
      {isDemo && <button onClick={() => { if (confirm('Reset the demo data?')) resetDemo(); }}>Reset</button>}
    </div>
  );
}
