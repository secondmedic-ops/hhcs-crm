import { Component, lazy, Suspense, useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { initDb, isDemo } from './lib/db.js';
import { ModeProvider } from './lib/ModeContext.jsx';
import { AuthProvider, hiddenPanels, homeOf, NAV, roleAllows, useAuth } from './lib/auth.jsx';
import { ToastProvider, Skeleton } from './components/ui.jsx';
import { CallProvider } from './components/CallCenter.jsx';
import Shell from './components/Shell.jsx';
import Effects from './components/Effects.jsx';
import Login from './pages/Login.jsx';
import { Terms, Privacy } from './pages/Legal.jsx';

// After a deploy the old page files are gone: a screen opened from a tab loaded before the deploy asks for a file that no
// longer exists, gets the app's HTML back and the import fails, so the tab never opened. Reload once to pick up the new
// build (the guard stops a reload loop when the failure is something else, such as no network).
const RELOAD_KEY = 'caredesk.chunk-reload';
function reloadForNewBuild() {
  let last = 0;
  try { last = Number(sessionStorage.getItem(RELOAD_KEY)) || 0; } catch { /* storage unavailable */ }
  if (Date.now() - last < 30000) return false;
  try { sessionStorage.setItem(RELOAD_KEY, String(Date.now())); } catch { /* storage unavailable */ }
  window.location.reload();
  return true;
}
const isChunkError = (e) => /dynamically imported module|Importing a module script failed|error loading dynamically|Failed to fetch|MIME type|ChunkLoadError/i.test(String(e?.message || e));
const page = (load) => () => load().catch((e) => {
  if (isChunkError(e) && reloadForNewBuild()) return new Promise(() => {});   // the page reloads; keep the skeleton up
  throw e;
});

export const routeLoaders = {
  '/': () => import('./pages/Dashboard.jsx'),
  '/console': () => import('./pages/Console.jsx'),
  '/cases': () => import('./pages/Cases.jsx'),
  'cases-detail': () => import('./pages/CaseDetail.jsx'),
  '/fulfilment': () => import('./pages/ProviderFulfilment.jsx'),
  '/leads': () => import('./pages/Leads.jsx'),
  '/callbacks': () => import('./pages/Callbacks.jsx'),
  '/calls': () => import('./pages/Calls.jsx'),
  '/whatsapp': () => import('./pages/Whatsapp.jsx'),
  '/email': () => import('./pages/Email.jsx'),
  '/feedback-list': () => import('./pages/Feedback.jsx'),
  '/patients': () => import('./pages/Patients.jsx'),
  'patients-detail': () => import('./pages/PatientDetail.jsx'),
  '/field': () => import('./pages/Field.jsx'),
  '/my-visits': () => import('./pages/MyVisits.jsx'),
  '/approvals': () => import('./pages/Approvals.jsx'),
  '/escalations': () => import('./pages/Escalations.jsx'),
  '/complaints': () => import('./pages/Complaints.jsx'),
  '/mis': () => import('./pages/Mis.jsx'),
  '/audit': () => import('./pages/Audit.jsx'),
  '/settings': () => import('./pages/Settings.jsx'),
  '/find': () => import('./pages/Find.jsx'),
  '/checklist': () => import('./pages/Checklist.jsx'),
  '/knowledge': () => import('./pages/Knowledge.jsx'),
  '/invoice': () => import('./pages/Invoice.jsx'),
  '/dispatch': () => import('./pages/DispatcherWorkspace.jsx'),
  '/partners': () => import('./pages/Partners.jsx'),

  '/activated-cases': () => import('./pages/ActivatedCasesDashboard.jsx'),
  '/business': () => import('./pages/BusinessDashboard.jsx'),
};

export function preloadRoute(path) {
  if (!path) return;
  const p = path.split('?')[0].split('#')[0];
  const loader = routeLoaders[p]
    || (p.startsWith('/cases/') ? routeLoaders['cases-detail'] : null)
    || (p.startsWith('/patients/') ? routeLoaders['patients-detail'] : null)
    || (p.startsWith('/invoice/') ? routeLoaders['/invoice'] : null);
  if (loader) loader().catch(() => {});   // a hover preload never reloads the page; opening the screen does
}

// Fetch this screen's file now, next to the sign-in check, instead of after it (one network trip sooner). At "/" it is
// the home screen of the last login on this device.
const HOME_KEY = 'caredesk.home';
try {
  const at = window.location.pathname;
  preloadRoute(at === '/' ? localStorage.getItem(HOME_KEY) : at);
} catch { /* storage unavailable */ }

const Dashboard = lazy(page(routeLoaders['/']));
const Console = lazy(page(routeLoaders['/console']));
const Cases = lazy(page(routeLoaders['/cases']));
const ProviderFulfilment = lazy(page(routeLoaders['/fulfilment']));
const Leads = lazy(page(routeLoaders['/leads']));
const CaseDetail = lazy(page(routeLoaders['cases-detail']));
const Callbacks = lazy(page(routeLoaders['/callbacks']));
const Calls = lazy(page(routeLoaders['/calls']));
const Whatsapp = lazy(page(routeLoaders['/whatsapp']));
const Patients = lazy(page(routeLoaders['/patients']));
const PatientDetail = lazy(page(routeLoaders['patients-detail']));
const Field = lazy(page(routeLoaders['/field']));
const MyVisits = lazy(page(routeLoaders['/my-visits']));
const Approvals = lazy(page(routeLoaders['/approvals']));
const Escalations = lazy(page(routeLoaders['/escalations']));
const Complaints = lazy(page(routeLoaders['/complaints']));
const Mis = lazy(page(routeLoaders['/mis']));
const Audit = lazy(page(routeLoaders['/audit']));
const Settings = lazy(page(routeLoaders['/settings']));
const Find = lazy(page(routeLoaders['/find']));
const Checklist = lazy(page(routeLoaders['/checklist']));
const Invoice = lazy(page(routeLoaders['/invoice']));
const Knowledge = lazy(page(routeLoaders['/knowledge']));
const DispatcherWorkspace = lazy(page(routeLoaders['/dispatch']));
const Partners = lazy(page(routeLoaders['/partners']));
const Email = lazy(page(routeLoaders['/email']));
const Feedback = lazy(page(routeLoaders['/feedback-list']));
const ActivatedCasesDashboard = lazy(page(routeLoaders['/activated-cases']));
const BusinessDashboard = lazy(page(routeLoaders['/business']));
const TaskPage = lazy(page(routeLoaders['/task']));
const PublicFeedback = lazy(page(() => import('./pages/PublicFeedback.jsx')));
const PublicQuoteResponse = lazy(page(() => import('./pages/PublicQuoteResponse.jsx')));

function Boot({ children }) {
  const [ready, setReady] = useState(false);
  const [step, setStep] = useState(isDemo ? 'Starting demo database' : 'Connecting');
  const [err, setErr] = useState(null);
  useEffect(() => { initDb(setStep).then(() => setReady(true)).catch((e) => setErr(e.message)); }, []);
  if (ready) return <ModeProvider>{children}</ModeProvider>;
  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 24 }}>
      <div style={{ width: 360 }}>
        <div className="row mb-12"><div className="brand-mark" style={{ borderColor: 'var(--ink)' }}>HC</div><strong>CareDesk</strong></div>
        {err ? <div className="badge danger" style={{ height: 'auto', padding: 10, whiteSpace: 'normal' }}>{err}</div> : <>
          <Skeleton lines={3} />
          <div className="small muted mt-8">{step}…</div>
        </>}
      </div>
    </div>
  );
}

// One screen that fails (a page file missing after a deploy, or a bug in one screen) shows a note with Reload here,
// instead of blanking the whole app with the sidebar. Opening another screen clears it.
class ScreenBoundary extends Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error) {
    if (isChunkError(error)) reloadForNewBuild();
    console.error('Screen failed', error);
  }
  componentDidUpdate(prev) { if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null }); }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="panel" style={{ maxWidth: 560 }}>
        <div className="panel-body col gap-12">
          <strong>This screen could not open</strong>
          <div className="small muted">{isChunkError(this.state.error) ? 'CareDesk was updated. Reload to get the new version.' : String(this.state.error?.message || this.state.error)}</div>
          <div className="row gap-12">
            <button className="btn primary sm" onClick={() => window.location.reload()}>Reload</button>
            <button className="btn sm" onClick={() => this.setState({ error: null })}>Try again</button>
          </div>
        </div>
      </div>
    );
  }
}

function Guard({ path, children }) {
  const { profile, workspace } = useAuth();
  const loc = useLocation();
  const item = NAV.find((n) => n.to === path);
  const home = homeOf(profile, workspace);
  const providerPatient = profile.role === 'provider' && path === '/patients' && loc.pathname.startsWith('/patients/');
  if (item && ((!providerPatient && !roleAllows(item.roles, profile.role)) || (item.when && !item.when(profile)))) return <Navigate to={home} replace />;
  // a panel the admin hid: its list page goes home; detail pages opened from other screens still open
  if (item && loc.pathname === path && path !== home && hiddenPanels(profile, workspace).includes(path)) return <Navigate to={home} replace />;
  return children;
}

function Routed() {
  const { profile, workspace, loading } = useAuth();
  const loc = useLocation();
  const home = profile ? homeOf(profile, workspace) : '/';
  const navigate = useNavigate();

  useEffect(() => {
    if (profile && workspace) try { localStorage.setItem(HOME_KEY, home); } catch { /* storage unavailable */ }
  }, [profile, workspace, home]);

  useEffect(() => {
    let listener;
    Promise.all([import('@capacitor/app'), import('@capacitor/dialog')]).then(([{ App: CapApp }, { Dialog }]) => {
      CapApp.addListener('backButton', async () => {
        if (loc.pathname === '/' || (profile && loc.pathname === home)) {
          const { value } = await Dialog.confirm({
            title: 'Exit',
            message: 'Are you sure you want to exit CareDesk?',
          });
          if (value) {
            CapApp.exitApp();
          }
        } else {
          navigate(-1);
        }
      }).then(l => { listener = l; });
    }).catch(() => {}); // Ignore if not running in Capacitor or missing
    return () => {
      if (listener) listener.remove();
    };
  }, [loc.pathname, navigate, profile, home]);

  if (loading) return <div className="page"><Skeleton lines={6} /></div>;
  if (!profile) return <Login next={loc.pathname + loc.search} />;
  const g = (path, el) => <Guard path={path}><ScreenBoundary resetKey={loc.pathname}><Suspense fallback={<Skeleton lines={8} />}>{el}</Suspense></ScreenBoundary></Guard>;
  return (
    <CallProvider>
      <Routes>
        <Route element={<Shell />}>
          <Route index element={home !== '/' ? <Navigate to={home} replace /> : g('/', <Dashboard />)} />
          <Route path="console" element={g('/console', <Console />)} />
          <Route path="dispatch" element={g('/dispatch', <DispatcherWorkspace />)} />
          <Route path="bmm" element={<Navigate to="/dispatch" replace />} />
          <Route path="partners" element={g('/partners', <Partners />)} />
          <Route path="vendors" element={<Navigate to="/partners" replace />} />
          <Route path="fulfilment" element={g('/fulfilment', <ProviderFulfilment />)} />
          <Route path="leads" element={g('/leads', <Leads />)} />
          <Route path="cases" element={g('/cases', <Cases />)} />
          <Route path="cases/:id" element={g('/cases', <CaseDetail />)} />
          <Route path="callbacks" element={g('/callbacks', <Callbacks />)} />
          <Route path="calls" element={g('/calls', <Calls />)} />
          <Route path="whatsapp" element={g('/whatsapp', <Whatsapp />)} />
          <Route path="email" element={g('/email', <Email />)} />
          <Route path="feedback-list" element={g('/feedback-list', <Feedback />)} />
          <Route path="patients" element={g('/patients', <Patients />)} />
          <Route path="patients/:id" element={g('/patients', <PatientDetail />)} />
          <Route path="field" element={g('/field', <Field />)} />
          <Route path="my-visits" element={g('/my-visits', <MyVisits />)} />
          <Route path="approvals" element={g('/approvals', <Approvals />)} />
          <Route path="escalations" element={g('/escalations', <Escalations />)} />
          <Route path="complaints" element={g('/complaints', <Complaints />)} />
          <Route path="mis" element={g('/mis', <Mis />)} />
          <Route path="audit" element={g('/audit', <Audit />)} />
          <Route path="settings" element={g('/settings', <Settings />)} />
          <Route path="find" element={g('/patients', <Find />)} />
          <Route path="checklist" element={g('/checklist', <Checklist />)} />
          <Route path="knowledge" element={g('/knowledge', <Knowledge />)} />
          <Route path="invoice" element={g('/cases', <Invoice />)} />
          <Route path="activated-cases" element={g('/activated-cases', <ActivatedCasesDashboard />)} />
          <Route path="business" element={g('/business', <BusinessDashboard />)} />
          <Route path="task" element={g('/task', <TaskPage />)} />
          <Route path="*" element={<Navigate to={home} replace />} />
        </Route>
      </Routes>
    </CallProvider>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <ToastProvider>
        <Effects />
        <Routes>
          <Route path="/terms" element={<Terms />} />
          <Route path="/privacy" element={<Privacy />} />
          <Route path="/feedback" element={<Suspense fallback={<Skeleton lines={5} />}><PublicFeedback /></Suspense>} />
          <Route path="/quote-response" element={<Suspense fallback={<Skeleton lines={5} />}><PublicQuoteResponse /></Suspense>} />
          <Route path="*" element={<Boot><AuthProvider><Routed /></AuthProvider></Boot>} />
        </Routes>
      </ToastProvider>
    </BrowserRouter>
  );
}
