import path from 'node:path';
import { configFile } from './auth.js';
import { IS_PROD, SYSTEM_DIR } from './config.js';
import { HttpError, JsonFile, bad, randomId, sha256 } from './util.js';

/**
 * Signing in with Face ID, Touch ID, a fingerprint or the screen lock ("passkeys"). The device keeps a
 * secret key and proves it holds it; the server keeps only the matching public key, which opens nothing
 * by itself. The password stays as the way in on a new device, and for adding a passkey.
 */

const lib = () => import('@simplewebauthn/server');
const tickets = new JsonFile(path.join(SYSTEM_DIR, 'passkey-tickets.json'), { waiting: {} });
const TICKET_MS = 5 * 60 * 1000;
const MAX_PASSKEYS = 20;

const stored = () => configFile.read().passkeys || [];
export const any = () => stored().length > 0;

/** Where the request's page lives: { origin, rpId }. A passkey belongs to one website name. */
function placeOf(req) {
  let url;
  try {
    url = new URL(String(req.get('origin') || ''));
  } catch {
    throw bad('This browser did not say which site it is on.');
  }
  const local = ['localhost', '127.0.0.1'].includes(url.hostname) || url.hostname.endsWith('.localhost');
  if (url.protocol !== 'https:' && !(local && !IS_PROD)) throw bad('Passkeys need a secure (https) address.');
  return { origin: url.origin, rpId: url.hostname };
}

async function remember(kind, challenge, place) {
  const ticket = randomId(18);
  const now = Date.now();
  await tickets.update((state) => {
    state.waiting ||= {};
    for (const [key, item] of Object.entries(state.waiting)) if (item.expires < now) delete state.waiting[key];
    state.waiting[sha256(ticket)] = { kind, challenge, ...place, expires: now + TICKET_MS };
  });
  return ticket;
}

/** A ticket is good once, for five minutes, for the thing it was given for. */
async function redeem(kind, ticket) {
  const key = sha256(String(ticket ?? ''));
  const item = await tickets.update((state) => {
    const found = state.waiting?.[key] || null;
    if (state.waiting) delete state.waiting[key];
    return found;
  });
  if (!item || item.kind !== kind || item.expires < Date.now()) throw bad('That took too long. Please try again.');
  return item;
}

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

/* ---------- adding a passkey (signed in, password checked by the caller) ---------- */

export async function startAdding(req) {
  const place = placeOf(req);
  if (stored().length >= MAX_PASSKEYS) throw bad('Remove a device you no longer use first.');
  let userId = configFile.read().passkeyUser;
  if (!userId) {
    userId = randomId(16);
    await configFile.update((cfg) => {
      cfg.passkeyUser ||= userId;
    });
    userId = configFile.read().passkeyUser;
  }
  const { generateRegistrationOptions } = await lib();
  const options = await generateRegistrationOptions({
    rpName: 'Brain Vault',
    rpID: place.rpId,
    userID: new TextEncoder().encode(userId),
    userName: 'Brain Vault',
    userDisplayName: 'Brain Vault',
    attestationType: 'none',
    excludeCredentials: stored().filter((p) => p.rpId === place.rpId).map((p) => ({ id: p.id, transports: p.transports })),
    // Kept on the device itself and found without typing a name; the device checks the face, finger or PIN.
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  return { ticket: await remember('add', options.challenge, place), options };
}

export async function finishAdding(req, ticket, response) {
  const item = await redeem('add', ticket);
  const { verifyRegistrationResponse } = await lib();
  let result;
  try {
    result = await verifyRegistrationResponse({ response, expectedChallenge: item.challenge, expectedOrigin: item.origin, expectedRPID: item.rpId, requireUserVerification: true });
  } catch {
    throw bad('This device could not be added. Please try again.');
  }
  if (!result.verified) throw bad('This device could not be added. Please try again.');
  const { credential, credentialBackedUp } = result.registrationInfo;
  const entry = {
    id: credential.id,
    publicKey: Buffer.from(credential.publicKey).toString('base64url'),
    counter: credential.counter,
    transports: Array.isArray(response?.response?.transports) ? response.response.transports.filter((t) => typeof t === 'string').slice(0, 8) : [],
    label: deviceName(req.get('user-agent')),
    synced: Boolean(credentialBackedUp), // kept in the owner's iCloud or Google account, so their other devices have it too
    rpId: item.rpId,
    origin: item.origin,
    created: Date.now(),
    lastUsed: null,
  };
  await configFile.update((cfg) => {
    cfg.passkeys = (cfg.passkeys || []).filter((p) => p.id !== entry.id);
    cfg.passkeys.push(entry);
  });
  return list();
}

/* ---------- signing in (not signed in yet) ---------- */

export async function startSignIn(req) {
  const place = placeOf(req);
  if (!stored().some((p) => p.rpId === place.rpId)) throw new HttpError(404, 'No device has been added for this address yet. Sign in with the password.');
  const { generateAuthenticationOptions } = await lib();
  const options = await generateAuthenticationOptions({ rpID: place.rpId, userVerification: 'required' });
  return { ticket: await remember('signin', options.challenge, place), options };
}

/** True when the answer comes from a device that was added. Throws nothing a guesser could learn from. */
export async function finishSignIn(ticket, response) {
  const item = await redeem('signin', ticket);
  const passkey = stored().find((p) => p.id === response?.id && p.rpId === item.rpId);
  if (!passkey) return false;
  const { verifyAuthenticationResponse } = await lib();
  let result;
  try {
    result = await verifyAuthenticationResponse({
      response,
      expectedChallenge: item.challenge,
      expectedOrigin: passkey.origin,
      expectedRPID: passkey.rpId,
      requireUserVerification: true,
      credential: { id: passkey.id, publicKey: new Uint8Array(Buffer.from(passkey.publicKey, 'base64url')), counter: passkey.counter || 0, transports: passkey.transports },
    });
  } catch {
    return false;
  }
  if (!result.verified) return false;
  await configFile.update((cfg) => {
    const p = (cfg.passkeys || []).find((x) => x.id === passkey.id);
    if (p) Object.assign(p, { counter: result.authenticationInfo.newCounter, lastUsed: Date.now() });
  });
  return true;
}

/* ---------- the list in Settings ---------- */

export function list() {
  return stored().map((p) => ({ id: sha256(p.id).slice(0, 16), label: p.label, synced: Boolean(p.synced), created: p.created, lastUsed: p.lastUsed || null }));
}

export async function remove(id) {
  await configFile.update((cfg) => {
    cfg.passkeys = (cfg.passkeys || []).filter((p) => sha256(p.id).slice(0, 16) !== id);
  });
  return list();
}
