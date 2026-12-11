import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { db, q } from '../lib/db.js';
import { useMode } from '../lib/ModeContext.jsx';
import { homeFor, useAuth } from '../lib/auth.jsx';
import { ROLE_LABEL, DEPARTMENTS } from '../lib/fmt.js';
import { DEMO_USERS } from '../demo/seed.js';
import { Button, Field, Input, ErrorNote, Badge } from '../components/ui.jsx';

export default function Login({ next }) {
  const { signIn, signInDemo, mfa, noProfile, verifyMfa, signOut, retry } = useAuth();
  const { isDemo, isLocal } = useMode();
  const [code, setCode] = useState('');
  const idle = (() => { try { const v = sessionStorage.getItem('caredesk.idle'); sessionStorage.removeItem('caredesk.idle'); return v; } catch { return null; } })();
  const [idleNote] = useState(idle);
  const nav = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  const [authMode, setAuthMode] = useState(() => (isDemo || isLocal ? 'dept' : 'password'));
  useEffect(() => { setAuthMode(isDemo || isLocal ? 'dept' : 'password'); }, [isDemo, isLocal]);
  const [dept, setDept] = useState('agent');
  const [find, setFind] = useState('');
  const [staffList, setStaffList] = useState(DEMO_USERS);

  // Attempt to load live profiles if available, blending with DEMO_USERS for complete metadata
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        if (db && (isDemo || isLocal)) {
          const res = await q(
            db.from('profiles')
              .select('id,full_name,email,phone,role,agent_code,myoperator_user_id,myoperator_extension,zone_id,skills,provider_id,active')
              .order('full_name')
          );
          if (mounted && Array.isArray(res) && res.length > 0) {
            // Blend DB profiles with DEMO_USERS so extra fields (skills, codes) are preserved
            const blended = res.map((u) => {
              const demo = DEMO_USERS.find((d) => d.id === u.id || d.email === u.email);
              return demo ? { ...demo, ...u } : u;
            });
            // Also append any DEMO_USERS not in DB so all departments remain fully testable
            const ids = new Set(blended.map((x) => x.id));
            const all = [...blended, ...DEMO_USERS.filter((d) => !ids.has(d.id))];
            setStaffList(all);
          }
        }
      } catch {
        // Fallback to DEMO_USERS
      }
    })();
    return () => { mounted = false; };
  }, []);

  // Deep links (a case, a lead) are kept after login; general pages use role home
  const after = (role) => (next && /^\/((cases|patients|leads|approvals|escalations|complaints|callbacks)\/.|find\?)/.test(next) ? next : homeFor(role));

  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try { await signIn(email, password); nav(after('supervisor'), { replace: true }); }
    catch (e2) { setErr(e2.message); } finally { setBusy(false); }
  };

  const submitCode = async (e) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try { await verifyMfa(code); nav(after('supervisor'), { replace: true }); }
    catch (e2) { setErr(e2.message); setCode(''); } finally { setBusy(false); }
  };

  const loginAs = async (u) => {
    setBusy(true); setErr(null);
    try {
      await signInDemo(u.id);
      nav(after(u.role), { replace: true });
    } catch (e2) {
      setErr(e2.message || String(e2));
    } finally {
      setBusy(false);
    }
  };



  // Staff filtering
  const needle = find.trim().toLowerCase();
  const filteredStaff = staffList.filter((x) => {
    if (needle) {
      return [x.full_name, x.email, x.phone, x.agent_code, x.provider, ...(x.skills || [])]
        .some((v) => String(v || '').toLowerCase().includes(needle));
    }
    return x.role === dept;
  });

  const countDept = (r) => staffList.filter((x) => x.role === r && x.active !== false).length;
  const currentDeptInfo = DEPARTMENTS.find(([k]) => k === dept) || [dept, ROLE_LABEL[dept] || dept, ''];

  return (
    <div className="login">
      <div className="login-side">
        <div className="login-hosp">
          <HospitalMark />
          <div>
            <strong>P. D. Hinduja Hospital</strong>
            <span>&amp; Medical Research Centre</span>
          </div>
        </div>
        <div>
          <div className="login-copy">
            <div className="login-eyebrow">Home Health Care Services</div>
            <h1 style={{ fontSize: 28, lineHeight: 1.2, color: '#fff', maxWidth: 460, marginTop: 10 }}>Hospital care, continued at home.</h1>
            <p style={{ color: 'var(--side-muted)', maxWidth: 440, marginTop: 12 }}>
              The hospital's Care@Home desk for discharge planning, ward doctor requests, nursing, ICU at home and medical equipment. Every patient enquiry is tracked from the ward to the last home visit.
            </p>
          </div>
          <HospitalPhotos />
          <ul className="login-services">
            {['Ward and discharge requests', 'Nursing and attendants at home', 'ICU and ventilator care at home', 'Physiotherapy and doctor visits', 'Medical equipment and beds', 'Lab sample collection'].map((s) => <li key={s}>{s}</li>)}
          </ul>
        </div>
        <div className="tiny" style={{ color: 'var(--side-muted)', lineHeight: 1.6 }}>
          Veer Savarkar Marg, Mahim, Mumbai 400016<br />
          Hinduja Hospital is the Data Fiduciary of all patient records. SecondMedic operates CareDesk as Data Processor.<br />
          Data hosted in India · Encrypted in transit and at rest · <a href="/privacy" style={{ color: 'inherit' }}>Privacy</a> · <a href="/terms" style={{ color: 'inherit' }}>Terms</a>
        </div>
      </div>
      <div className="login-main">
        <div className="login-card wide">
          {noProfile ? (
            <div className="col gap-12">
              <h1>No access yet</h1>
              {noProfile === true
                ? <p className="muted">You are signed in, but this login has no CareDesk profile. Ask the platform administrator to add you in Settings, Users, with your role.</p>
                : <><p className="muted">You are signed in, but your CareDesk profile could not be loaded. The server said:</p>
                  <div className="badge danger" style={{ height: 'auto', padding: 10, whiteSpace: 'normal' }}>{String(noProfile)}</div></>}
              <Button kind="primary" onClick={retry}>Try again</Button>
              <Button onClick={signOut}>Sign out</Button>
            </div>
          ) : mfa ? (
            <form onSubmit={submitCode} className="col gap-12">
              <h1>Two-factor check</h1>
              <p className="muted">Enter the 6-digit code from your authenticator app.</p>
              <Field label="Code"><Input className="mono" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} autoFocus required /></Field>
              <ErrorNote error={err} />
              <Button kind="primary" size="lg" type="submit" disabled={busy || code.length !== 6}>{busy ? 'Checking…' : 'Verify'}</Button>
              <button type="button" className="linklike small" onClick={signOut}>Use a different account</button>
            </form>
          ) : (
            <>
              {idleNote && <div className="badge info mb-12" style={{ height: 'auto', padding: '6px 10px', whiteSpace: 'normal' }}>You were signed out after a period of inactivity.</div>}
              <div className="row between mb-8 wrap">
                <div>
                  <div className="login-eyebrow dark">Hinduja Hospital · Home Health Care</div>
                  <h1 style={{ fontSize: 22, margin: '6px 0 0' }}>Hospital staff sign-in</h1>
                  <p className="muted small mt-4">{isDemo || isLocal ? 'Select a test login.' : 'CareDesk for the Care@Home desk, ward doctors, coordinators, field staff and care partners.'}</p>
                </div>
                {(isDemo || isLocal) && (
                  <div className="btn-group">
                    <button type="button" className={`btn sm${authMode === 'dept' ? ' on' : ''}`} onClick={() => setAuthMode('dept')}>Department & Staff</button>
                    <button type="button" className={`btn sm${authMode === 'password' ? ' on' : ''}`} onClick={() => setAuthMode('password')}>Email & Password</button>
                  </div>
                )}
              </div>

              {authMode === 'password' ? (
                <form onSubmit={submit} className="col gap-12 mt-12">
                  <p className="muted">Use the hospital work email and password issued by your administrator.</p>
                  <Field label="Hospital work email"><Input type="email" autoComplete="username" placeholder="name@hindujahospital.com" value={email} onChange={(e) => setEmail(e.target.value)} required /></Field>
                  <Field label="Password"><Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></Field>
                  <ErrorNote error={err} />
                  <Button kind="primary" size="lg" type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</Button>
                </form>
              ) : (
                <div className="col gap-12 mt-8">
                  <Input
                    placeholder="Search staff by name, email, code, skills (e.g. Rohit, A-08, xray, BMM)..."
                    value={find}
                    onChange={(e) => setFind(e.target.value)}
                    autoFocus
                  />

                  {!needle && (
                    <div className="login-dept-pills" role="tablist" aria-label="Departments">
                      {DEPARTMENTS.map(([k, label]) => {
                        const n = countDept(k);
                        return (
                          <button
                            key={k}
                            type="button"
                            role="tab"
                            aria-selected={k === dept}
                            className={`login-dept-pill${k === dept ? ' on' : ''}`}
                            onClick={() => setDept(k)}
                          >
                            <span>{label}</span>
                            <span className="badge">{n}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {!needle && currentDeptInfo && (
                    <div className="small muted mb-4" style={{ borderLeft: '2px solid var(--accent)', paddingLeft: 8 }}>
                      <strong>{currentDeptInfo[1]}</strong> · {currentDeptInfo[2]}
                    </div>
                  )}

                  <ErrorNote error={err} />

                  <div className="login-staff-list">
                    {filteredStaff.length === 0 ? (
                      <div className="panel-body center muted small py-16">
                        No staff found {needle ? `matching "${needle}"` : `in ${currentDeptInfo[1]}`}.
                      </div>
                    ) : (
                      filteredStaff.map((u) => {
                        const skills = u.skills?.length ? u.skills.join(', ') : null;
                        const partner = u.provider || (u.provider_id ? 'Partner' : null);
                        return (
                          <div key={u.id} className="login-staff-card">
                            <div className="grow">
                              <div className="row gap-6">
                                <strong style={{ fontSize: 13.5 }}>{u.full_name}</strong>
                                {u.agent_code && <Badge kind="outline" className="mono">{u.agent_code}</Badge>}
                                {needle && <Badge kind="solid">{ROLE_LABEL[u.role] || u.role}</Badge>}
                                {partner && <Badge kind="plum">{partner}</Badge>}
                              </div>
                              <div className="tiny muted mt-4 row wrap gap-6">
                                {u.email && <span>{u.email}</span>}
                                {u.phone && <span>· {u.phone}</span>}
                                {skills && <span>· Skills: <strong style={{ color: 'var(--ink)' }}>{skills}</strong></span>}
                                {u.myoperator_user_id && <span>· MyOperator: {u.myoperator_user_id}</span>}
                              </div>
                            </div>
                            <Button
                              kind="primary"
                              size="sm"
                              disabled={busy}
                              onClick={() => loginAs(u)}
                            >
                              Sign in
                            </Button>
                          </div>
                        );
                      })
                    )}
                  </div>

                  <p className="tiny faint mt-8">
                    {isDemo
                      ? 'Demo mode: In-browser database. Supervisors can select any department and sign in as any staff member.'
                      : isLocal
                      ? 'Local mode: Local Worker test database. Supervisors can select any department and sign in as any staff member.'
                      : 'Supervisors can select any department and sign in as specific staff, or use the Password tab to sign in with your work email.'}
                  </p>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// Hospital mark: a plain cross in a square, drawn inline (no icon set)
function HospitalMark() {
  return (
    <svg width="34" height="34" viewBox="0 0 34 34" aria-hidden="true">
      <rect x="0.75" y="0.75" width="32.5" height="32.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M13 7h8v6h6v8h-6v6h-8v-6H7v-8h6z" fill="currentColor" />
    </svg>
  );
}

// Official home-care and Mahim photos, bundled locally; sources are in docs/LOGIN-PHOTOS.md.
function HospitalPhotos() {
  return (
    <div className="login-photos">
      <figure>
        <img className="login-photo-home" src="/images/hinduja-care-at-home.jpg" width="2880" height="526" alt="P. D. Hinduja Hospital's Care@Home team at a home's doorway" fetchPriority="high" />
        <figcaption>Care@Home · Home health team</figcaption>
      </figure>
      <figure>
        <img className="login-photo-ipd" src="/images/hinduja-mahim-ipd.png" width="719" height="333" alt="P. D. Hinduja Hospital's inpatient building beside the Mahim waterfront at dusk" />
        <figcaption>Hinduja Hospital · Mahim</figcaption>
      </figure>
      <a className="login-photo-credit" href="https://www.hindujahospital.com/care-home/" target="_blank" rel="noopener noreferrer">Photos: P. D. Hinduja Hospital</a>
    </div>
  );
}
