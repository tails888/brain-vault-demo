import crypto from 'node:crypto';
import path from 'node:path';
import { IS_PROD, SYSTEM_DIR } from './config.js';
import { JsonFile, bad, randomId } from './util.js';
import * as vault from './vault.js';
import { around, momentOf, validZone } from './when.js';

export { momentOf };

/**
 * Reminders: a task with "⏰ 2026-12-10 09:00" on it sends a notification to
 * the user's devices at that time (Web Push, the same thing browsers and
 * installed web apps use). The reminder itself lives in the note; this file
 * only keeps which devices to notify and which reminders already went out.
 */

const store = new JsonFile(path.join(SYSTEM_DIR, 'reminders.json'), { vapid: null, timezone: null, origin: null, devices: [], sent: {} });

const CHECK_EVERY_MS = 30_000;
const LATE_LIMIT_MS = 24 * 60 * 60 * 1000; // a reminder missed by more than a day is not sent
const KEEP_SENT_MS = 45 * 24 * 60 * 60 * 1000;
const AWAKE_WINDOW_MS = 36 * 60 * 60 * 1000;
const PING_EVERY_MS = 4 * 60 * 1000;

const PUSH_HOSTS = [/(^|\.)googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];

let webpush = null;
async function lib() {
  if (!webpush) {
    const mod = await import('web-push');
    webpush = mod.generateVAPIDKeys ? mod : mod.default; // newer releases export by name, older ones as one object
  }
  return webpush;
}

async function vapid() {
  const current = store.read().vapid;
  if (current?.publicKey && current?.privateKey) return current;
  const keys = (await lib()).generateVAPIDKeys();
  await store.update((state) => {
    state.vapid ||= { publicKey: keys.publicKey, privateKey: keys.privateKey };
  });
  return store.read().vapid;
}

/* ---------- time ---------- */

export async function setTimezone(zone) {
  if (!validZone(zone) || store.read().timezone === zone) return;
  await store.update((state) => {
    state.timezone = zone;
  });
}

/* ---------- devices ---------- */

function deviceName(agent) {
  const ua = String(agent || '');
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? 'Android phone' : 'Android tablet';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Windows computer';
  if (/Linux/i.test(ua)) return 'Linux computer';
  return 'A device';
}

function checkSubscription(sub) {
  const endpoint = String(sub?.endpoint || '');
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw bad('This browser did not give a usable notification address.');
  }
  const local = !IS_PROD && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (!local && (url.protocol !== 'https:' || !PUSH_HOSTS.some((host) => host.test(url.hostname)))) throw bad('This browser uses a notification service that is not supported.');
  const p256dh = String(sub?.keys?.p256dh || '');
  const auth = String(sub?.keys?.auth || '');
  if (!/^[\w+/=-]{80,100}$/.test(p256dh) || !/^[\w+/=-]{16,32}$/.test(auth) || endpoint.length > 1000) throw bad('This browser did not give a usable notification address.');
  return { endpoint, keys: { p256dh, auth } };
}

export async function addDevice(subscription, { agent, zone, origin } = {}) {
  const clean = checkSubscription(subscription);
  await vapid();
  await store.update((state) => {
    state.devices ||= [];
    const existing = state.devices.find((d) => d.endpoint === clean.endpoint);
    if (existing) Object.assign(existing, { keys: clean.keys, fails: 0 });
    else state.devices.push({ id: randomId(6), ...clean, label: deviceName(agent), created: Date.now(), lastOk: null, fails: 0 });
    state.devices = state.devices.slice(-12);
    if (validZone(zone)) state.timezone = zone;
    if (typeof origin === 'string' && /^https?:\/\/[^/]+$/.test(origin)) state.origin = origin;
  });
  return status();
}

export async function removeDevice({ endpoint, id }) {
  await store.update((state) => {
    state.devices = (state.devices || []).filter((d) => d.endpoint !== endpoint && d.id !== id);
  });
  return status();
}

/* ---------- sending ---------- */

async function sendTo(device, payload) {
  const keys = await vapid();
  const origin = store.read().origin;
  const details = (await lib()).generateRequestDetails({ endpoint: device.endpoint, keys: device.keys }, JSON.stringify(payload), {
    TTL: 12 * 60 * 60,
    urgency: 'high',
    vapidDetails: { subject: origin && origin.startsWith('https://') ? origin : 'https://brain-vault.invalid', publicKey: keys.publicKey, privateKey: keys.privateKey },
  });
  const res = await fetch(details.endpoint, { method: details.method, headers: details.headers, body: details.body, signal: AbortSignal.timeout(15_000) });
  return res.status;
}

/** Notify every device. Returns how many accepted it. Devices that are gone for good are forgotten. */
async function pushAll(payload) {
  const devices = store.read().devices || [];
  const outcome = new Map();
  for (const device of devices) {
    let status = 0;
    for (let attempt = 0; attempt < 2 && !(status >= 200 && status < 300); attempt++) {
      status = await sendTo(device, payload).catch(() => 0);
      if (status === 404 || status === 410) break;
    }
    outcome.set(device.endpoint, status);
  }
  if (outcome.size) {
    await store.update((state) => {
      state.devices = (state.devices || []).filter((d) => {
        if (!outcome.has(d.endpoint)) return true;
        const status = outcome.get(d.endpoint);
        if (status === 404 || status === 410) return false; // the browser dropped this subscription
        if (status >= 200 && status < 300) Object.assign(d, { lastOk: Date.now(), fails: 0 });
        else d.fails = (d.fails || 0) + 1;
        return d.fails < 20;
      });
    });
  }
  return [...outcome.values()].filter((s) => s >= 200 && s < 300).length;
}

export async function sendTest() {
  if (!(store.read().devices || []).length) throw bad('No device has notifications turned on yet.');
  const delivered = await pushAll({ title: 'Brain Vault', body: 'This is what a reminder looks like.', url: '/tasks', tag: 'bv-test' });
  if (delivered === 0) throw bad('The notification could not be sent. Turn notifications off and on again on this device.');
  return { delivered };
}

/* ---------- the clock ---------- */

const keyOf = (r) => crypto.createHash('sha1').update(`${r.path}\n${r.text}\n${r.remind}`).digest('hex').slice(0, 24);
const noteUrl = (rel) => `/n/${rel.split('/').map(encodeURIComponent).join('/')}`;

let checking = false;
let lastPing = 0;

export async function check() {
  if (checking) return;
  checking = true;
  try {
    const state = store.read();
    if (!(state.devices || []).length) return;
    const now = Date.now();
    const due = [];
    let soon = false;
    for (const reminder of await vault.listReminders()) {
      // A repeating reminder is due at its latest time that has come, and comes up again at the one after.
      const { last, next } = around(reminder.remind, reminder.repeat, state.timezone, now);
      if (next && momentOf(next, state.timezone) - now < AWAKE_WINDOW_MS) soon = true;
      if (!last || now - momentOf(last, state.timezone) > LATE_LIMIT_MS) continue;
      const key = keyOf({ ...reminder, remind: last });
      if (!state.sent?.[key]) due.push({ ...reminder, key });
    }

    if (due.length) {
      // Mark first, send second: a reminder is never sent twice, even if two checks overlap.
      await store.update((next) => {
        next.sent ||= {};
        for (const item of due) next.sent[item.key] = now;
        for (const [key, at] of Object.entries(next.sent)) if (now - at > KEEP_SENT_MS) delete next.sent[key];
      });
      for (const item of due) {
        await pushAll({ title: item.text.slice(0, 120) || 'Reminder', body: `Reminder from “${item.title}”`, url: noteUrl(item.path), tag: item.key }).catch(() => 0);
      }
    }

    // Some hosts put an app to sleep when nobody visits. While a reminder is coming up, visit ourselves.
    if (soon && IS_PROD && state.origin?.startsWith('https://') && now - lastPing > PING_EVERY_MS) {
      lastPing = now;
      fetch(`${state.origin}/api/health`, { signal: AbortSignal.timeout(8000) }).catch(() => {});
    }
  } catch (err) {
    console.error('reminder check failed:', err.message);
  } finally {
    checking = false;
  }
}

export function start() {
  const timer = setInterval(() => check(), CHECK_EVERY_MS);
  timer.unref?.();
  setTimeout(() => check(), 5000).unref?.();
}

/** The owner's time zone, as their device last told it (null until a device has). */
export const timezone = () => store.read().timezone || null;

/** For a repeating reminder: the next time it is due after now, on the owner's clock. */
export function nextTime(when, repeat) {
  return around(when, repeat, store.read().timezone).next;
}

export async function status() {
  const state = store.read();
  const now = Date.now();
  const upcoming = (await vault.listReminders()).filter((r) => around(r.remind, r.repeat, state.timezone, now).next).length;
  return {
    key: (await vapid()).publicKey,
    timezone: state.timezone,
    upcoming,
    devices: (state.devices || []).map((d) => ({ id: d.id, label: d.label, created: d.created, lastOk: d.lastOk, endpoint: d.endpoint })),
  };
}
