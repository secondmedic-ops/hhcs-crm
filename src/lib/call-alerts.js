// Incoming-call alert: a short two-tone ring on the speakers, the phone's vibrate motor and a system notification, so
// an agent working in another tab (or another app) is told about a ringing helpline call. Nothing is fetched: the tone
// is generated in the browser, and the permission is asked for the first time an alert is actually shown.
let audio = null;
let permAsked = false;
function tone() {
  try {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return;
    audio = audio || new Ctor();
    if (audio.state === 'suspended') audio.resume().catch(() => {});
    const t0 = audio.currentTime;
    for (let i = 0; i < 2; i++) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      const at = t0 + i * 0.55;
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, at);
      osc.frequency.setValueAtTime(660, at + 0.18);
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.35, at + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.45);
      osc.connect(gain); gain.connect(audio.destination);
      osc.start(at); osc.stop(at + 0.5);
    }
  } catch { /* no speakers or the browser blocks audio: the pop-up still shows */ }
}
/** The Android app (Capacitor) shows device notifications through its plugin; a browser uses the Notification API, so
 *  clicking one opens the call and it closes when the call ends. The plugin also loads in a browser, so ask explicitly. */
const isNative = () => { try { return !!window.Capacitor?.isNativePlatform?.(); } catch { return false; } };
/** Android needs a 32-bit number per notification: a stable hash of the CareDesk id, so two calls never share one. */
function nativeId(key) {
  let h = 0;
  for (const ch of String(key)) h = (Math.imul(h, 31) + ch.charCodeAt(0)) | 0;
  return (h & 0x7fffffff) || 1;
}
function nativeNotice(key, title, body) {
  const id = nativeId(key);
  const shown = import('@capacitor/local-notifications')
    .then(({ LocalNotifications }) => LocalNotifications.schedule({ notifications: [{ title, body, id }] }).then(() => LocalNotifications))
    .catch(() => null);
  return () => { shown.then((L) => L?.cancel({ notifications: [{ id }] }).catch(() => {})); };
}

/** Ask for the notification permission (once a browser is signed in), so an alert can reach a background tab. */
export function prepareCallAlerts() {
  try {
    if (permAsked) return;
    permAsked = true;
    if (isNative()) {
      import('@capacitor/local-notifications').then(({ LocalNotifications }) => LocalNotifications.requestPermissions()).catch(() => {});
    } else if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
  } catch { /* unsupported */ }
}
export function alertIncomingCall(call, onOpen) {
  tone();
  try { navigator.vibrate?.([300, 150, 300]); } catch { /* no motor */ }
  // Notifications can appear on a locked or shared screen. Keep patient details inside the CRM.
  const title = 'Incoming call on the helpline', body = 'Open CareDesk to view the call. Answer on your registered phone.';
  try {
    if (isNative()) return nativeNotice(`call-${call.id}`, title, body);
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return () => {};
    const n = new Notification(title, { body, tag: `call-${call.id}`, renotify: true });
    n.onclick = () => { window.focus(); onOpen?.(); n.close(); };
    return () => n.close();
  } catch { /* notifications blocked */ }
  return () => {};
}

/** A notification addressed to this user (a case or visit assigned to them): vibrate and show it on the device too. */
export function alertNotification(n, onOpen) {
  try { navigator.vibrate?.([200, 100, 200]); } catch { /* no motor */ }
  try {
    if (isNative()) { nativeNotice(`note-${n.id}`, n.title, n.body || ''); return; }
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    const sys = new Notification(n.title, { body: n.body || '', tag: `note-${n.id}` });
    sys.onclick = () => { window.focus(); onOpen?.(); sys.close(); };
  } catch { /* notifications blocked */ }
}

/** A click anywhere (or a finger tap on the phone) unlocks the ring tone after the browser's autoplay rule. */
export function unlockCallAudio() {
  try {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return;
    audio = audio || new Ctor();
    if (audio.state === 'suspended') audio.resume().catch(() => {});
  } catch { /* no audio */ }
}
