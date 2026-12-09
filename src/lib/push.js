// Android app push (Firebase Cloud Messaging): after sign-in the phone asks Firebase for its token and gives it to
// CareDesk (register_push_device), so the Worker can push every notification for this user while the app is closed
// (cloudflare/src/services/push.ts). Tapping a push opens its case. Sign-out removes the token first, so a shared phone
// never shows the previous user's notices. A browser, the demo, and an app built without android/app/google-services.json
// (Firebase not set up: registering would crash the app) skip all of it.
import { rpc } from './db.js';

/* global __FCM_ENABLED__ */
const KEY = 'cd_push_token';
const fcmBuilt = () => { try { return typeof __FCM_ENABLED__ !== 'undefined' && __FCM_ENABLED__ === true; } catch { return false; } };
const isNative = () => { try { return !!window.Capacitor?.isNativePlatform?.(); } catch { return false; } };
export const pushAvailable = () => isNative() && fcmBuilt();

let started = false;

/** Call once a real (not demo) login is loaded. onOpen(link) is called when the user taps a push. */
export async function startPush(onOpen) {
  if (started || !pushAvailable()) return;
  started = true;
  try {
    const { PushNotifications } = await import('@capacitor/push-notifications');
    // Android 8+: the channel the Worker's pushes use (high importance = sound + heads-up banner)
    await PushNotifications.createChannel({ id: 'caredesk', name: 'CareDesk notifications', description: 'Cases and calls for you', importance: 5, visibility: 0, vibration: true }).catch(() => {});
    await PushNotifications.addListener('registration', async ({ value }) => {
      try {
        await rpc('register_push_device', { p_token: value, p_platform: 'android' });
        localStorage.setItem(KEY, value);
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

/** Before sign-out (still logged in): this phone stops receiving this user's notices. */
export async function stopPush() {
  let token = null;
  try { token = localStorage.getItem(KEY); } catch { /* storage blocked */ }
  if (!token || !pushAvailable()) return;
  try { await rpc('unregister_push_device', { p_token: token }); } catch { /* signed out already */ }
  try { localStorage.removeItem(KEY); } catch { /* storage blocked */ }
  try { const { PushNotifications } = await import('@capacitor/push-notifications'); await PushNotifications.removeAllListeners(); } catch { /* not native */ }
  started = false;
}
