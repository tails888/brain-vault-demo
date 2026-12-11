import { api, type ReminderStatus } from './api';

/**
 * Notifications for reminders. A device is "on" once the browser has given
 * the app a notification address and the server knows it.
 */

export type PushState = 'on' | 'off' | 'blocked' | 'needs-install' | 'unsupported';

const isApple = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const installed = () => window.matchMedia('(display-mode: standalone)').matches || (navigator as any).standalone === true;
const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

/** The app's background helper. Waits a few seconds at most: without it, notifications cannot work. */
function registration(): Promise<ServiceWorkerRegistration | undefined> {
  return Promise.race([navigator.serviceWorker.ready, new Promise<undefined>((resolve) => window.setTimeout(() => resolve(undefined), 4000))]);
}

export async function pushState(): Promise<PushState> {
  // An iPhone or iPad only offers notifications to an app on the Home Screen.
  if (!supported()) return isApple() && !installed() ? 'needs-install' : 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  if (Notification.permission !== 'granted') return 'off';
  try {
    const reg = await registration();
    return (await reg?.pushManager.getSubscription()) ? 'on' : 'off';
  } catch {
    return 'off';
  }
}

function keyBytes(key: string) {
  const base64 = key.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(key.length / 4) * 4, '=');
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

const sameKey = (sub: PushSubscription, key: string) => {
  const current = sub.options?.applicationServerKey;
  if (!current) return true; // the browser does not say: assume it matches
  const want = keyBytes(key);
  const have = new Uint8Array(current);
  return have.length === want.length && have.every((byte, i) => byte === want[i]);
};

async function subscribe(reg: ServiceWorkerRegistration, key: string) {
  const options = { userVisibleOnly: true, applicationServerKey: keyBytes(key) };
  try {
    return await reg.pushManager.subscribe(options);
  } catch {
    // An older address made for another server key is in the way: replace it.
    await (await reg.pushManager.getSubscription())?.unsubscribe();
    return reg.pushManager.subscribe(options);
  }
}

/** Ask for permission and register this device. The browser shows its own question the first time. */
export async function enablePush(): Promise<ReminderStatus> {
  if (!supported()) throw new Error('This browser cannot show notifications.');
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('Notifications were not allowed. You can allow them for this site in the browser’s settings.');
  const reg = await registration();
  if (!reg) throw new Error('The app is still getting ready. Close it, open it again and try once more.');
  const { key } = await api.reminders();
  const sub = await subscribe(reg, key);
  return api.addReminderDevice(sub.toJSON());
}

/** The notification address of this device, to tell it apart in the list of devices. */
export async function pushEndpoint(): Promise<string | null> {
  if (!supported()) return null;
  try {
    const reg = await registration();
    return (await reg?.pushManager.getSubscription())?.endpoint ?? null;
  } catch {
    return null;
  }
}

/** Stop notifications on this device. */
export async function disablePush(): Promise<void> {
  if (!supported()) return;
  const reg = await registration();
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  await api.removeReminderDevice({ endpoint: sub.endpoint }).catch(() => {});
  await sub.unsubscribe().catch(() => {});
}

/** Once per visit: tell the server this device is still listening, and what time zone it is in. */
export async function refreshPush(): Promise<void> {
  if (!supported() || Notification.permission !== 'granted' || !navigator.onLine) return;
  const reg = await registration();
  let sub = await reg?.pushManager.getSubscription();
  if (!reg || !sub) return;
  const status = await api.addReminderDevice(sub.toJSON());
  if (sameKey(sub, status.key)) return;
  // The server has new keys (its data was reset): this device needs a new address to match.
  await api.removeReminderDevice({ endpoint: sub.endpoint }).catch(() => {});
  sub = await subscribe(reg, status.key);
  await api.addReminderDevice(sub.toJSON());
}
