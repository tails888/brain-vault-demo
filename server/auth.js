import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { AGENT_PATHS } from './agents.js';
import { DEMO_MODE, IS_PROD, SESSION_COOKIE, SESSION_DAYS, SYSTEM_DIR } from './config.js';
import { HttpError, JsonFile, bad, randomId, sha256 } from './util.js';

const scrypt = promisify(crypto.scrypt);

/** Password hash, capture tokens and backup settings. Never leaves the server. */
export const configFile = new JsonFile(path.join(SYSTEM_DIR, 'config.json'), { password: null, tokens: [], backup: {} });
const sessionsFile = new JsonFile(path.join(SYSTEM_DIR, 'sessions.json'), {});

const SESSION_MS = SESSION_DAYS * 24 * 60 * 60 * 1000;
const MIN_PASSWORD = 8;
const SEEN_EVERY_MS = 15 * 60 * 1000;

async function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const key = await scrypt(password.normalize('NFKC'), salt, 64, { N: 16384, r: 8, p: 1 });
  return { salt, hash: key.toString('hex') };
}

async function verifyPassword(password, stored) {
  if (!stored?.salt || !stored?.hash) return false;
  const { hash } = await hashPassword(password, stored.salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(stored.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function isSetUp() {
  if (DEMO_MODE) return true;
  return Boolean(configFile.read().password);
}

function checkNewPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
    throw bad(`Please choose a password with at least ${MIN_PASSWORD} characters.`);
  }
  if (password.length > 200) throw bad('That password is too long.');
}

/** Compare the one-time setup code without leaking timing. */
function setupCodeMatches(code) {
  const expected = process.env.BV_SETUP_CODE;
  if (!expected) return true; // local development: no code needed
  const a = Buffer.from(sha256(String(code ?? '')));
  const b = Buffer.from(sha256(expected));
  return crypto.timingSafeEqual(a, b);
}

export function setupNeedsCode() {
  return Boolean(process.env.BV_SETUP_CODE);
}

export async function setUp(password, code) {
  if (isSetUp()) throw new HttpError(409, 'This vault already has a password.');
  if (!setupCodeMatches(code)) throw new HttpError(403, 'That setup link is not valid. Please use the setup link you were given.');
  checkNewPassword(password);
  const hashed = await hashPassword(password);
  await configFile.update((cfg) => {
    cfg.password = hashed;
  });
}

export async function changePassword(current, next) {
  const cfg = configFile.read();
  if (!(await verifyPassword(String(current ?? ''), cfg.password))) throw new HttpError(403, 'The current password is not right.');
  checkNewPassword(next);
  const hashed = await hashPassword(next);
  await configFile.update((c) => {
    c.password = hashed;
  });
  // Sign out every other device.
  await sessionsFile.write({});
}

/**
 * What removed features left on the server, taken away at start. Answers what was there, never a key itself.
 * - Versions 0.14.0 to 0.14.4 kept a Gemini API key in config.json (the feature went in 0.15.0).
 * - The browser extension (0.5.0 to 0.21.0) connected with its own capture keys, kind "extension". Without
 *   them an extension still installed somewhere can no longer save. Its waiting connections and its list of
 *   recent saves (for undo) go too.
 */
export async function dropRemovedSettings() {
  const cfg = configFile.read();
  const gemini = cfg.gemini;
  const browsers = (cfg.tokens || []).filter((t) => t.kind === 'extension').length;
  if (gemini !== undefined || browsers > 0) {
    await configFile.update((c) => {
      delete c.gemini;
      c.tokens = (c.tokens || []).filter((t) => t.kind !== 'extension');
    });
  }
  for (const name of ['pairings.json', 'captures.json']) await fsp.rm(path.join(SYSTEM_DIR, name), { force: true });
  if (gemini === undefined && browsers === 0) return null;
  return { gemini: gemini === undefined ? null : { hadKey: typeof gemini?.apiKey === 'string' && gemini.apiKey.trim() !== '' }, browsers };
}

/* ---------- login throttling ---------- */

const attempts = new Map();

/** Failed tries from anywhere, so switching address does not help a guesser. */
let recentFails = [];

function throttleCheck(ip) {
  recentFails = recentFails.filter((t) => Date.now() - t < 10 * 60 * 1000);
  if (recentFails.length >= 25) throw new HttpError(429, 'Too many tries. Please wait a few minutes and try again.');
  const entry = attempts.get(ip);
  if (entry && entry.until > Date.now()) {
    const seconds = Math.ceil((entry.until - Date.now()) / 1000);
    throw new HttpError(429, `Too many tries. Please wait ${seconds} seconds and try again.`);
  }
}

function throttleFail(ip) {
  recentFails.push(Date.now());
  const entry = attempts.get(ip) || { count: 0, until: 0 };
  entry.count += 1;
  if (entry.count >= 5) entry.until = Date.now() + Math.min(15 * 60, 30 * 2 ** (entry.count - 5)) * 1000;
  attempts.set(ip, entry);
  if (attempts.size > 5000) attempts.clear();
}

/** The same limits on guessing, for the other ways in (a passkey). */
export const tries = { check: throttleCheck, failed: throttleFail, good: (ip) => attempts.delete(ip) };

/** Is this the vault's password? Wrong answers count as failed tries. For things a signed-in person must confirm. */
export async function confirmPassword(password, ip) {
  throttleCheck(ip);
  if (await verifyPassword(String(password ?? ''), configFile.read().password)) return;
  throttleFail(ip);
  throw new HttpError(403, 'That password is not right.');
}

export async function logIn(password, ip) {
  throttleCheck(ip);
  const ok = await verifyPassword(String(password ?? ''), configFile.read().password);
  if (!ok) {
    throttleFail(ip);
    await new Promise((r) => setTimeout(r, 400));
    throw new HttpError(401, 'That password is not right.');
  }
  attempts.delete(ip);
}

/* ---------- sessions ---------- */

/** `how` is the way the person got in: 'password' or 'passkey'. */
export async function createSession(res, req, how = 'password') {
  const token = randomId(32);
  const now = Date.now();
  await sessionsFile.update((sessions) => {
    for (const [key, s] of Object.entries(sessions)) if (s.expires < now) delete sessions[key];
    sessions[sha256(token)] = { created: now, seen: now, how, expires: now + SESSION_MS, agent: String(req.get('user-agent') || '').slice(0, 200) };
  });
  setCookie(res, req, token, SESSION_MS);
}

/* ---------- the devices that are signed in ---------- */

function browserName(ua) {
  if (/Edg\//.test(ua)) return 'Edge';
  if (/OPR\/|Opera/.test(ua)) return 'Opera';
  if (/Firefox\/|FxiOS/.test(ua)) return 'Firefox';
  if (/Chrome\/|CriOS/.test(ua)) return /Brave/i.test(ua) ? 'Brave' : 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return '';
}

function deviceLabel(agent) {
  const ua = String(agent || '');
  let device = 'A device';
  if (/iPhone/i.test(ua)) device = 'iPhone';
  else if (/iPad/i.test(ua)) device = 'iPad';
  else if (/Android/i.test(ua)) device = /Mobile/i.test(ua) ? 'Android phone' : 'Android tablet';
  else if (/Macintosh|Mac OS X/i.test(ua)) device = 'Mac';
  else if (/Windows/i.test(ua)) device = 'Windows computer';
  else if (/Linux/i.test(ua)) device = 'Linux computer';
  const browser = browserName(ua);
  return browser ? `${device}, ${browser}` : device;
}

/** Every device that is signed in, the one asking first. The id is safe to show: it opens nothing. */
export function listSessions(req) {
  const mine = readCookie(req);
  const mineKey = mine ? sha256(mine) : '';
  const now = Date.now();
  return Object.entries(sessionsFile.read())
    .filter(([, s]) => s.expires > now)
    .map(([key, s]) => ({ id: sha256(key).slice(0, 16), device: deviceLabel(s.agent), how: s.how || 'password', created: s.created, seen: s.seen || s.created, current: key === mineKey }))
    .sort((a, b) => Number(b.current) - Number(a.current) || b.seen - a.seen);
}

/** Sign one device out. */
export async function endSession(id) {
  await sessionsFile.update((sessions) => {
    for (const key of Object.keys(sessions)) if (sha256(key).slice(0, 16) === id) delete sessions[key];
  });
}

export async function destroySession(req, res) {
  const token = readCookie(req);
  if (token) {
    await sessionsFile.update((sessions) => {
      delete sessions[sha256(token)];
    });
  }
  setCookie(res, req, '', 0);
}

function setCookie(res, req, value, maxAgeMs) {
  const parts = [`${SESSION_COOKIE}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${Math.floor(maxAgeMs / 1000)}`];
  if (IS_PROD || req.secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function readCookie(req) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === SESSION_COOKIE) return part.slice(i + 1).trim();
  }
  return null;
}

function sessionValid(req, res) {
  const token = readCookie(req);
  if (!token) return false;
  const key = sha256(token);
  const session = sessionsFile.read()[key];
  if (!session || session.expires < Date.now()) return false;
  // Sliding expiry: staying active keeps you signed in.
  if (session.expires - Date.now() < SESSION_MS / 2) {
    sessionsFile
      .update((sessions) => {
        if (sessions[key]) Object.assign(sessions[key], { expires: Date.now() + SESSION_MS, seen: Date.now() });
      })
      .catch(() => {});
    if (res) setCookie(res, req, token, SESSION_MS);
  } else if (res && Date.now() - (session.seen || 0) > SEEN_EVERY_MS) {
    // When this device was last here, for the list of signed-in devices (noted at most every few minutes).
    session.seen = Date.now();
    sessionsFile
      .update((sessions) => {
        if (sessions[key]) sessions[key].seen = Date.now();
      })
      .catch(() => {});
  }
  return true;
}

export function isSignedIn(req) {
  if (DEMO_MODE) return true;
  return sessionValid(req, null);
}

/* ---------- capture tokens (for the phone Share shortcut) ---------- */

export function listTokens() {
  return configFile.read().tokens.map(({ id, label, created, lastUsed }) => ({ id, label, created, lastUsed: lastUsed || null }));
}

export async function createToken(label) {
  const secret = `bv_${randomId(24)}`;
  const entry = { id: randomId(6), label: String(label || 'Phone').slice(0, 40), hash: sha256(secret), created: Date.now(), lastUsed: null };
  await configFile.update((cfg) => {
    cfg.tokens.push(entry);
  });
  return { id: entry.id, label: entry.label, token: secret };
}

export async function deleteToken(id) {
  await configFile.update((cfg) => {
    cfg.tokens = cfg.tokens.filter((t) => t.id !== id);
  });
}

function tokenValid(req) {
  const header = req.get('authorization') || '';
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return false;
  const hash = sha256(match[1]);
  const cfg = configFile.read();
  const entry = cfg.tokens.find((t) => t.hash === hash);
  if (!entry) return false;
  req.tokenId = entry.id;
  if (!entry.lastUsed || Date.now() - entry.lastUsed > 60 * 60 * 1000) {
    configFile
      .update((c) => {
        const t = c.tokens.find((x) => x.id === entry.id);
        if (t) t.lastUsed = Date.now();
      })
      .catch(() => {});
  }
  return true;
}

/* ---------- middleware ---------- */

/** The only addresses a capture key works on. */
export const KEY_PATHS = /^\/api\/(capture|attachments|uploads)(\/|$)/;

/** Refuse state-changing requests that come from another website. */
export function sameOriginOnly(req, res, next) {
  // A request that brings a capture key (the old phone shortcut) is judged by that key
  // alone: the sign-in cookie is dropped here, so nothing but the key can let it in. Such a request cannot
  // be forged from another web page, because a page cannot attach the key.
  if (KEY_PATHS.test(req.path) && /^Bearer\s/i.test(req.get('authorization') || '')) {
    delete req.headers.cookie;
    return next();
  }
  // AI agents: a key or a one-time code is all that counts there, and the cookie has already been dropped.
  if (AGENT_PATHS.test(req.path)) {
    delete req.headers.cookie;
    return next();
  }
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const origin = req.get('origin');
  if (origin) {
    let host = '';
    try {
      host = new URL(origin).host;
    } catch {
      host = '';
    }
    // Behind the host's proxy the public name may arrive as X-Forwarded-Host.
    const forwarded = (req.get('x-forwarded-host') || '').split(',')[0].trim();
    if (host !== req.get('host') && host !== forwarded) return next(new HttpError(403, 'Request blocked.'));
  }
  next();
}

/** Signed-in browser session required. */
export function requireSession(req, res, next) {
  if (DEMO_MODE || sessionValid(req, res)) return next();
  next(new HttpError(401, 'Please sign in.'));
}

/** Browser session OR a capture token (tokens can only add things, never read). */
export function requireSessionOrToken(req, res, next) {
  if (DEMO_MODE || sessionValid(req, res)) return next();
  if (tokenValid(req)) {
    req.viaToken = true;
    return next();
  }
  // A request that brought a capture key gets an answer the phone shortcut can show.
  const viaKey = /^Bearer\s/i.test(req.get('authorization') || '');
  next(new HttpError(401, viaKey ? 'Brain Vault did not accept the capture key. Create a new one in Settings and set up sharing again.' : 'Please sign in.'));
}
