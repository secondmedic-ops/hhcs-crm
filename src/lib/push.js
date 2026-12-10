// Push while CareDesk is closed, on two kinds of device (cloudflare/src/services/push.ts sends them):
//   - Android app: after sign-in the phone asks Firebase for its token and gives it to CareDesk (register_push_device,
//     platform 'android'). Only in an app built with android/app/google-services.json (__FCM_ENABLED__); without it the
//     push plugin would crash the app.
//   - iPhone (CareDesk added to the Home Screen, iOS 16.4+) and desktop / Android browsers: standard Web Push. The user
//     taps "Turn on" (Apple allows the permission prompt only after a tap); the service worker public/sw.js shows the
//     push and opens its link. The subscription is saved as platform 'web'.
// Sign-out removes this device first, so a shared phone never shows the previous user's notices. The demo and the
// local test skip all of it (Shell.jsx).
import { rpc } from './db.js';
import { api } from '../api.ts';

/* global __FCM_ENABLED__ */
const KEY = 'cd_push_token';
const WEB_KEY = 'cd_web_push';
const fcmBuilt = () => { try { return typeof __FCM_ENABLED__ !== 'undefined' && __FCM_ENABLED__ === true; } catch { return false; } };
const isNative = () => { try { return !!window.Capacitor?.isNativePlatform?.(); } catch { return false; } };
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* storage blocked */ } } };
export const pushAvailable = () => isNative() && fcmBuilt();

// ---------------------------------------------------------------- device facts

export const isIos = () => { try { return /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); } catch { return false; } };
export const isStandalone = () => { try { return navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches; } catch { return false; } };
const webPushSupported = () => {
  try { return !isNative() && window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window; } catch { return false; }
};

let serverKey; // undefined = not asked yet, null = Web Push not set up on the Worker
async function webPushKey() {
  if (serverKey !== undefined) return serverKey;
  try { serverKey = (await api.pushConfig()).webPushKey || null; } catch { return null; } // ask again next time
  return serverKey;
}

/** For the bell panel: 'native' (Android app handles it) | 'install' (iPhone Safari: add to Home Screen first) |
 *  'unsupported' | 'unavailable' (Worker has no Web Push key) | 'blocked' (permission refused) | 'off' | 'on'. */
export async function webPushState() {
  if (isNative()) return 'native';
  if (isIos() && !isStandalone()) return 'install';
  if (!webPushSupported()) return 'unsupported';
  if (!(await webPushKey())) return 'unavailable';
  if (Notification.permission === 'denied') return 'blocked';
  if (Notification.permission !== 'granted') return 'off';
  const reg = await navigator.serviceWorker.getRegistration('/');
  const sub = await reg?.pushManager.getSubscription().catch(() => null);
  return sub && store.get(WEB_KEY) ? 'on' : 'off';
}

const b64urlToBytes = (s) => {
  const t = s.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(t + '='.repeat((4 - (t.length % 4)) % 4)), (c) => c.charCodeAt(0));
};
/** Stable text for the subscription (key order fixed), so one device is one push_devices row. */
const subToken = (sub) => {
  const j = sub.toJSON();
  return JSON.stringify({ endpoint: j.endpoint, keys: { p256dh: j.keys?.p256dh, auth: j.keys?.auth } });
};

async function saveWebSubscription(sub) {
  const token = subToken(sub);
  const old = store.get(WEB_KEY);
  if (old && old !== token) await rpc('unregister_push_device', { p_token: old }).catch(() => {});
  await rpc('register_push_device', { p_token: token, p_platform: 'web' });
  store.set(WEB_KEY, token);
}

async function subscribe(key) {
  const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  // a subscription made with another server key cannot receive our pushes: replace it
  const current = sub?.options?.applicationServerKey;
  if (sub && current) {
    const a = new Uint8Array(current), b = b64urlToBytes(key);
    if (a.length !== b.length || a.some((x, i) => x !== b[i])) { await sub.unsubscribe().catch(() => {}); sub = null; }
  }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(key) });
  await saveWebSubscription(sub);
}

/** Call from a tap ("Turn on" in the bell panel). Returns the new state. */
export async function enableWebPush() {
  const key = await webPushKey();
  if (!key) return 'unavailable';
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') return perm === 'denied' ? 'blocked' : 'off';
  await subscribe(key);
  return 'on';
}

// ---------------------------------------------------------------- start / stop

let started = false;
let openLink = null;

function listenForTaps() {
  try {
    navigator.serviceWorker?.addEventListener('message', (e) => {
      const link = e.data?.type === 'caredesk-open' ? e.data.link : null;
      if (typeof link === 'string' && link.startsWith('/')) openLink?.(link);
    });
  } catch { /* no service worker */ }
}

/** Call once a real (not demo) login is loaded. onOpen(link) is called when the user taps a push. */
export async function startPush(onOpen) {
  openLink = onOpen;
  if (started) return;
  if (pushAvailable()) { started = true; return startNativePush(onOpen); }
  if (!webPushSupported()) return;
  started = true;
  listenForTaps();
  // already allowed on this device: refresh the subscription for whoever is signed in now (it may have changed)
  try {
    if (Notification.permission !== 'granted') return;
    const key = await webPushKey();
    if (key) await subscribe(key);
  } catch (e) { console.warn('web push not started', e?.message); }
}

async function startNativePush(onOpen) {
  try {
    const { PushNotifications } = await import('@capacitor/push-notifications');
    // Android 8+: the channel the Worker's pushes use (high importance = sound + heads-up banner)
    await PushNotifications.createChannel({ id: 'caredesk', name: 'CareDesk notifications', description: 'Cases and calls for you', importance: 5, visibility: 0, vibration: true }).catch(() => {});
    await PushNotifications.addListener('registration', async ({ value }) => {
      try {
        await rpc('register_push_device', { p_token: value, p_platform: 'android' });
        store.set(KEY, value);
      } catch (e) { console.warn('push registration not saved', e?.message); }
    });
    await PushNotifications.addListener('registrationError', (e) => console.warn('push registration failed', e?.error));
    await PushNotifications.addListener('pushNotificationActionPerformed', ({ notification }) => {
      const link = notification?.data?.link;
      if (link && typeof link === 'string' && link.startsWith('/')) onOpen?.(link);
    });
    let perm = await PushNotifications.checkPermissions();
    if (perm.receive === 'prompt' || perm.receive === 'prompt-with-rationale') perm = await PushNotifications.requestPermissions();
    if (perm.receive !== 'granted') return;
    await PushNotifications.register();
  } catch (e) {
    console.warn('push not started', e?.message);
  }
}

/** Before sign-out (still logged in): this device stops receiving this user's notices. */
export async function stopPush() {
  const token = store.get(KEY);
  if (token && pushAvailable()) {
    try { await rpc('unregister_push_device', { p_token: token }); } catch { /* signed out already */ }
    store.set(KEY, null);
    try { const { PushNotifications } = await import('@capacitor/push-notifications'); await PushNotifications.removeAllListeners(); } catch { /* not native */ }
  }
  const web = store.get(WEB_KEY);
  if (web) {
    try { await rpc('unregister_push_device', { p_token: web }); } catch { /* signed out already */ }
    store.set(WEB_KEY, null);
    try { const reg = await navigator.serviceWorker?.getRegistration('/'); await (await reg?.pushManager.getSubscription())?.unsubscribe(); } catch { /* none */ }
  }
  started = false;
}
