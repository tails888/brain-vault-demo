import crypto from 'node:crypto';
import path from 'node:path';
import { SYSTEM_DIR } from './config.js';
import { HttpError, JsonFile, randomId, sha256 } from './util.js';

/**
 * AI agents (Claude, ChatGPT, Claude Code, a script) that may read the vault, and if allowed also write
 * to it, through the MCP address /mcp. There are two ways in:
 *
 * - An agent key, made in Settings and pasted into a tool that takes one (Claude Code, Cursor, a script).
 * - "Add custom connector" in Claude or ChatGPT. The app signs in with OAuth: Brain Vault shows the
 *   signed-in owner which app is asking and where it goes back to, and only after "Allow" does the app
 *   get a key of its own.
 *
 * Keys are kept only as a fingerprint. Capture keys (the old phone shortcut) are another kind,
 * kept in config.json: they only add things and never work here, and agent keys never work there.
 */

const store = new JsonFile(path.join(SYSTEM_DIR, 'agents.json'), { agents: [], clients: {}, requests: {}, codes: {} });

// One change at a time, so two quick changes cannot undo each other.
let queue = Promise.resolve();
function change(mutator) {
  const run = queue.then(() => store.update(mutator));
  queue = run.catch(() => {});
  return run;
}

/** Addresses an agent talks to. They never use the browser's sign-in cookie, and any website may call them. */
export const AGENT_PATHS = /^\/(mcp|api\/agent|oauth\/(token|register|revoke)|\.well-known\/oauth-[a-z-]+)(\/|$)/;

export const SCOPES = ['notes:read', 'notes:write'];

const REQUEST_MS = 15 * 60 * 1000; // time to sign in and decide
const CODE_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A connector's key works for a day; the app then gets a new one with its refresh token, without asking the owner. */
const ACCESS_MS = DAY_MS;
/** A connector that has not come back for this long has to be connected again. */
const REFRESH_MS = 90 * DAY_MS;
/** A key made in Settings that has not been used for this long stops working. */
const KEY_IDLE_MS = 180 * DAY_MS;
const MAX_CLIENTS = 100;
const MAX_REQUESTS = 200;

const newKey = (prefix) => `${prefix}${randomId(32)}`;

function cleanLabel(label, fallback) {
  const text = String(label ?? '')
    .replace(/[\u0000-\u001f\u007f<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40)
    .trim();
  return text || fallback;
}

/* ---------- the list in Settings ---------- */

export function listAgents() {
  return (store.read().agents || []).map(({ id, label, via, write, back, created, lastUsed, refreshUntil }) => ({
    id,
    label,
    via,
    write: Boolean(write),
    back: back || null,
    created,
    lastUsed: lastUsed || null,
    // When it stops working unless it is used (a key) or comes back for a new key (a connector).
    expires: via === 'connector' ? refreshUntil || null : (lastUsed || created || 0) + KEY_IDLE_MS,
  }));
}

/**
 * Once, at start: connector keys given out before keys expired get a day left, then the app trades its
 * refresh token for a new one as it does anyway. Keys that stopped working long ago are cleared away.
 */
export async function tidyKeys() {
  const now = Date.now();
  const agents = store.read().agents || [];
  const needs = agents.some((a) => (a.via === 'connector' && (!a.accessUntil || !a.refreshUntil)) || (a.via === 'connector' ? a.refreshUntil && a.refreshUntil < now - DAY_MS : !stillGood(a, now - DAY_MS)));
  if (!needs) return 0;
  return change((state) => {
    const before = (state.agents || []).length;
    for (const a of state.agents || []) {
      if (a.via !== 'connector') continue;
      a.accessUntil ||= now + ACCESS_MS;
      a.refreshUntil ||= now + REFRESH_MS;
    }
    state.agents = (state.agents || []).filter((a) => (a.via === 'connector' ? a.refreshUntil >= now - DAY_MS : stillGood(a, now - DAY_MS)));
    return before - state.agents.length;
  });
}

export async function createKey(label, write) {
  const key = newKey('bva_');
  const entry = { id: randomId(6), label: cleanLabel(label, 'Agent key'), via: 'key', write: Boolean(write), hash: sha256(key), created: Date.now(), lastUsed: null };
  await change((state) => {
    state.agents ||= [];
    state.agents.push(entry);
  });
  return { id: entry.id, label: entry.label, write: entry.write, key };
}

export async function setWrite(id, write) {
  const found = await change((state) => {
    const agent = (state.agents || []).find((a) => a.id === id);
    if (agent) agent.write = Boolean(write);
    return Boolean(agent);
  });
  if (!found) throw new HttpError(404, 'That agent is no longer connected.');
  return listAgents().find((a) => a.id === id);
}

export async function removeAgent(id) {
  await change((state) => {
    state.agents = (state.agents || []).filter((a) => a.id !== id);
  });
}

/** Disconnect every AI agent at once: connectors, keys and the codes on their way. Answers how many there were. */
export async function removeAll() {
  return change((state) => {
    const count = (state.agents || []).length;
    state.agents = [];
    state.codes = {};
    state.requests = {};
    return count;
  });
}

/** When a key stops working by itself, or null if it is past that already. */
function expiresAt(agent) {
  if (agent.via === 'connector') return agent.accessUntil ?? null; // keys from before they expired get one at start
  return (agent.lastUsed || agent.created || 0) + KEY_IDLE_MS;
}
const stillGood = (agent, now = Date.now()) => {
  const until = expiresAt(agent);
  return until === null || until > now;
};

/** An agent that is still connected, or null (links it was given stop working once it is removed). */
export function agentById(id) {
  const agent = (store.read().agents || []).find((a) => a.id === id);
  return agent ? { id: agent.id, label: agent.label, write: Boolean(agent.write) } : null;
}

/* ---------- checking a key ---------- */

export function bearer(req) {
  return /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '')?.[1] || null;
}

/** The agent a request comes from, or null. */
export function agentFor(req) {
  const key = bearer(req);
  if (!key) return null;
  const hash = sha256(key);
  const agent = (store.read().agents || []).find((a) => a.hash === hash);
  if (!agent || !stillGood(agent)) return null; // an old connector key: the app asks for a new one with its refresh token
  if (!agent.lastUsed || Date.now() - agent.lastUsed > 10 * 60 * 1000) {
    change((state) => {
      const a = (state.agents || []).find((x) => x.id === agent.id);
      if (a) a.lastUsed = Date.now();
    }).catch(() => {});
  }
  return { id: agent.id, label: agent.label, write: Boolean(agent.write) };
}

/* ---------- OAuth, for "Add custom connector" in Claude and ChatGPT ---------- */

export class OAuthError extends Error {
  constructor(status, code, description) {
    super(description);
    this.status = status;
    this.code = code;
  }
}

export function resourceMetadata(origin) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'Brain Vault',
  };
}

export function serverMetadata(origin) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: SCOPES,
  };
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const BROWSER_SCHEMES = new Set(['javascript:', 'data:', 'file:', 'blob:', 'about:', 'vbscript:', 'filesystem:', 'ws:', 'wss:', 'ftp:', 'http:']);

/** Where an app may ask to be sent back to: https, a program on this computer, or an app's own scheme (cursor://). */
function redirectAllowed(uri) {
  if (typeof uri !== 'string' || uri.length > 500) return false;
  let url;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return LOOPBACK.has(url.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !BROWSER_SCHEMES.has(url.protocol);
}

/** What the owner is shown as the place the app goes back to. */
function placeOf(uri) {
  try {
    const url = new URL(uri);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.host;
    return `${url.protocol}//${url.host}`.replace(/\/+$/, '');
  } catch {
    return 'an unknown place';
  }
}

function withParams(uri, params) {
  const url = new URL(uri);
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  return url.toString();
}

const recentRegistrations = [];

/** Dynamic client registration (RFC 7591). Anyone may register; nothing works until the owner allows it. */
export async function registerClient(body) {
  const now = Date.now();
  while (recentRegistrations.length && now - recentRegistrations[0] > 60 * 60 * 1000) recentRegistrations.shift();
  if (recentRegistrations.length >= 30) throw new OAuthError(429, 'temporarily_unavailable', 'Too many apps registered in the last hour. Try again later.');

  const uris = Array.isArray(body?.redirect_uris) ? body.redirect_uris : [];
  if (uris.length === 0 || uris.length > 10 || !uris.every(redirectAllowed)) {
    throw new OAuthError(400, 'invalid_redirect_uri', 'Each redirect URI must be an https address, a localhost address or an app address.');
  }
  const grants = Array.isArray(body?.grant_types) ? body.grant_types : ['authorization_code'];
  if (!grants.every((g) => g === 'authorization_code' || g === 'refresh_token')) {
    throw new OAuthError(400, 'invalid_client_metadata', 'Only the authorization_code and refresh_token grants are supported.');
  }

  const id = `bvc_${randomId(16)}`;
  const client = { name: cleanLabel(body?.client_name, 'An AI app'), uris: [...new Set(uris)], created: now, used: null };
  await change((state) => {
    state.clients ||= {};
    const inUse = new Set((state.agents || []).map((a) => a.client).filter(Boolean));
    // Apps that registered but were never allowed are forgotten after a day, and first when the list is full.
    for (const [key, c] of Object.entries(state.clients)) if (!inUse.has(key) && !c.used && now - c.created > 24 * 60 * 60 * 1000) delete state.clients[key];
    const spare = Object.entries(state.clients)
      .filter(([key]) => !inUse.has(key))
      .sort((a, b) => (a[1].used || a[1].created) - (b[1].used || b[1].created));
    while (Object.keys(state.clients).length >= MAX_CLIENTS && spare.length) delete state.clients[spare.shift()[0]];
    if (Object.keys(state.clients).length >= MAX_CLIENTS) throw new OAuthError(400, 'invalid_client_metadata', 'Too many apps are connected. Remove some in Settings first.');
    state.clients[id] = client;
  });
  recentRegistrations.push(now);
  return {
    client_id: id,
    client_id_issued_at: Math.floor(now / 1000),
    client_name: client.name,
    redirect_uris: client.uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

/**
 * The app sends the owner's browser here. Returns where to send it next: the page in the app that asks
 * the owner, or back to the app with an error. A request that cannot be trusted to go back (unknown app,
 * address it never registered) gets an error page instead.
 */
export async function startAuthorization(query) {
  const clientId = String(query.client_id || '');
  const redirectUri = String(query.redirect_uri || '');
  const client = store.read().clients?.[clientId];
  if (!client) throw new HttpError(400, 'Brain Vault does not know this app. Remove the connector in the app and add it again.');
  if (!client.uris.includes(redirectUri)) throw new HttpError(400, 'This app asked to be sent back to an address it never registered, so nothing was connected.');

  const state = query.state ? String(query.state).slice(0, 2000) : null;
  const back = (error, description) => ({ redirect: withParams(redirectUri, { error, error_description: description, state }) });
  if (query.response_type !== 'code') return back('unsupported_response_type', 'Only response_type=code is supported.');
  if (query.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(String(query.code_challenge || ''))) {
    return back('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
  }

  const id = randomId(18);
  const now = Date.now();
  await change((data) => {
    data.requests ||= {};
    for (const [key, r] of Object.entries(data.requests)) if (r.expires < now) delete data.requests[key];
    const oldest = Object.entries(data.requests).sort((a, b) => a[1].expires - b[1].expires);
    while (oldest.length >= MAX_REQUESTS) delete data.requests[oldest.shift()[0]];
    data.requests[id] = {
      client: clientId,
      redirect: redirectUri,
      challenge: String(query.code_challenge),
      state,
      wantsWrite: /(^|\s)notes:write(\s|$)/.test(String(query.scope || '')),
      expires: now + REQUEST_MS,
    };
  });
  return { redirect: `/connect-agent?r=${encodeURIComponent(id)}` };
}

const expired = () => new HttpError(404, 'This request to connect has expired. Go back to the app and connect again.');

/** What the "Connect …?" page shows. */
export function describeRequest(id) {
  const data = store.read();
  const request = data.requests?.[id];
  const client = request && data.clients?.[request.client];
  if (!request || !client || request.expires < Date.now()) throw expired();
  return { name: client.name, back: placeOf(request.redirect), wantsWrite: request.wantsWrite };
}

/** The owner pressed Allow or Not now. Returns the address to send the browser back to. */
export async function decide(id, allow, write) {
  const now = Date.now();
  const request = await change((data) => {
    const found = data.requests?.[id] || null;
    if (data.requests) delete data.requests[id]; // one answer only
    return found;
  });
  if (!request || request.expires < now) throw expired();
  if (!allow) return { redirect: withParams(request.redirect, { error: 'access_denied', error_description: 'The owner of the vault did not allow it.', state: request.state }) };

  const code = randomId(24);
  await change((data) => {
    data.codes ||= {};
    for (const [key, c] of Object.entries(data.codes)) if (c.expires < now) delete data.codes[key];
    data.codes[sha256(code)] = { client: request.client, redirect: request.redirect, challenge: request.challenge, write: Boolean(write), expires: now + CODE_MS };
  });
  return { redirect: withParams(request.redirect, { code, state: request.state }) };
}

const pkceMatches = (verifier, challenge) =>
  /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) && crypto.createHash('sha256').update(verifier).digest('base64url') === challenge;

function grant(agent, write) {
  return { access_token: agent.access, token_type: 'Bearer', expires_in: Math.round(ACCESS_MS / 1000), refresh_token: agent.refresh, scope: write ? SCOPES.join(' ') : 'notes:read' };
}

/** The token endpoint: trade a code (or a refresh token) for a key. */
export async function exchange(body, basicClientId) {
  const clientId = String(body?.client_id || basicClientId || '');
  const type = String(body?.grant_type || '');

  if (type === 'authorization_code') {
    const codeHash = sha256(String(body?.code || ''));
    const item = await change((data) => {
      const found = data.codes?.[codeHash] || null;
      if (data.codes) delete data.codes[codeHash]; // a code works once
      return found;
    });
    if (!item || item.expires < Date.now()) throw new OAuthError(400, 'invalid_grant', 'The code is wrong, used already, or expired.');
    if (clientId && clientId !== item.client) throw new OAuthError(400, 'invalid_grant', 'The code was given to another app.');
    if (body?.redirect_uri && String(body.redirect_uri) !== item.redirect) throw new OAuthError(400, 'invalid_grant', 'The redirect URI does not match.');
    if (!pkceMatches(String(body?.code_verifier || ''), item.challenge)) throw new OAuthError(400, 'invalid_grant', 'The code verifier does not match.');

    const access = newKey('bva_');
    const refresh = newKey('bvr_');
    const now = Date.now();
    await change((data) => {
      const client = data.clients?.[item.client];
      if (client) client.used = now;
      // Connecting the same app again replaces its earlier connection.
      data.agents = (data.agents || []).filter((a) => a.client !== item.client);
      data.agents.push({
        id: randomId(6),
        label: client?.name || 'An AI app',
        via: 'connector',
        write: item.write,
        hash: sha256(access),
        refresh: sha256(refresh),
        accessUntil: now + ACCESS_MS,
        refreshUntil: now + REFRESH_MS,
        client: item.client,
        back: placeOf(item.redirect),
        created: now,
        lastUsed: null,
      });
    });
    return grant({ access, refresh }, item.write);
  }

  if (type === 'refresh_token') {
    const hash = sha256(String(body?.refresh_token || ''));
    const access = newKey('bva_');
    const refresh = newKey('bvr_');
    const write = await change((data) => {
      const agent = (data.agents || []).find((a) => a.refresh && a.refresh === hash);
      if (!agent || (clientId && agent.client !== clientId)) return null;
      const now = Date.now();
      if (agent.refreshUntil && agent.refreshUntil < now) return null; // away too long: connect it again
      agent.hash = sha256(access);
      agent.refresh = sha256(refresh);
      agent.accessUntil = now + ACCESS_MS;
      agent.refreshUntil = now + REFRESH_MS;
      return Boolean(agent.write);
    });
    if (write === null) throw new OAuthError(400, 'invalid_grant', 'The refresh token is wrong or was removed in Brain Vault.');
    return grant({ access, refresh }, write);
  }

  throw new OAuthError(400, 'unsupported_grant_type', 'Use grant_type=authorization_code or refresh_token.');
}

/** An app gives its key back (RFC 7009). Always "fine", whether or not the key was known. */
export async function revoke(token) {
  const hash = sha256(String(token || ''));
  await change((data) => {
    data.agents = (data.agents || []).filter((a) => a.hash !== hash && a.refresh !== hash);
  });
}
