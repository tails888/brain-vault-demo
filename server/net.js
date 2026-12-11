import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { HttpError } from './util.js';

/**
 * Fetching pages from the open web on the user's behalf.
 *
 * A link can point anywhere, so every hop is checked: only http(s) on the
 * usual ports, and never an address inside this server's own network. The
 * check happens at connection time (in the DNS lookup the socket uses), so a
 * name cannot answer "public" first and "private" a moment later.
 */

// Says plainly what is asking. Sites turn away programs that pretend to be a browser.
const UA = 'Mozilla/5.0 (compatible; BrainVault; a personal notes app saving one page for its owner)';

function privateV4(ip) {
  const [a, b] = ip.split('.').map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || b === 0)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

export function privateAddress(ip) {
  if (net.isIPv4(ip)) return privateV4(ip);
  if (!net.isIPv6(ip)) return true;
  const lower = ip.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped) return privateV4(mapped[1]);
  return (
    lower === '::' ||
    lower === '::1' ||
    lower.startsWith('::ffff:') ||
    lower.startsWith('64:ff9b:') ||
    lower.startsWith('2001:db8') ||
    /^f[cd]/.test(lower) ||
    /^fe[89ab]/.test(lower) ||
    lower.startsWith('ff')
  );
}

const refused = () => Object.assign(new Error('That address is not on the public web.'), { code: 'EPRIVATE' });

/** DNS lookup for outgoing sockets that refuses private addresses. */
function guardedLookup(hostname, options, callback) {
  const cb = typeof options === 'function' ? options : callback;
  const opts = typeof options === 'object' && options ? options : {};
  dns.lookup(hostname, { all: true, family: opts.family || 0 }, (err, list) => {
    if (err) return cb(err);
    const found = Array.isArray(list) ? list : [];
    if (found.length === 0 || found.some((entry) => privateAddress(entry.address))) return cb(refused());
    if (opts.all) cb(null, found);
    else cb(null, found[0].address, found[0].family);
  });
}

function checkUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new HttpError(422, 'That link does not look like a web address.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new HttpError(422, 'Only web links (http or https) can be fetched.');
  if (url.port && !['80', '443'].includes(url.port)) throw new HttpError(422, 'That link uses an unusual port and was not fetched.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) throw new HttpError(422, 'That link is not on the public web.');
  if (net.isIP(host) && privateAddress(host)) throw new HttpError(422, 'That link is not on the public web.');
  url.username = '';
  url.password = '';
  url.hash = '';
  return url;
}

function once(url, { accept, maxBytes, signal }) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(
      url,
      {
        method: 'GET',
        lookup: guardedLookup,
        signal,
        headers: {
          'User-Agent': UA,
          Accept: accept,
          'Accept-Language': 'en,*;q=0.6',
          'Accept-Encoding': 'gzip, deflate, br',
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          resolve({ redirect: res.headers.location });
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new HttpError(422, status === 401 || status === 403 ? 'That page refused to be read (it may need a sign-in).' : status === 404 ? 'That page no longer exists.' : status === 429 ? 'That site is busy and asked to try again later.' : `That page answered with an error (${status}).`));
          return;
        }
        const encoding = String(res.headers['content-encoding'] || '').toLowerCase();
        let stream = res;
        if (encoding === 'gzip' || encoding === 'x-gzip') stream = res.pipe(zlib.createGunzip());
        else if (encoding === 'deflate') stream = res.pipe(zlib.createInflate());
        else if (encoding === 'br') stream = res.pipe(zlib.createBrotliDecompress());
        const chunks = [];
        let size = 0;
        stream.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            req.destroy();
            reject(new HttpError(422, 'That page is too big to save.'));
            return;
          }
          chunks.push(chunk);
        });
        stream.on('error', (err) => reject(err));
        stream.on('end', () => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', (err) => reject(err));
    req.end();
  });
}

/**
 * GET a public web address. Returns { url, headers, body } with the body as a
 * Buffer. Throws HttpError(422) with a plain-language reason when it cannot.
 */
export async function fetchPublic(raw, { accept = '*/*', maxBytes = 5 * 1024 * 1024, timeoutMs = 20_000 } = {}) {
  let url = checkUrl(raw);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    for (let hop = 0; hop < 6; hop++) {
      const result = await once(url, { accept, maxBytes, signal: controller.signal });
      if (result.redirect) {
        url = checkUrl(new URL(result.redirect, url).toString());
        continue;
      }
      return { url: url.toString(), headers: result.headers, body: result.body };
    }
    throw new HttpError(422, 'That link redirects too many times.');
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (err?.code === 'EPRIVATE') throw new HttpError(422, 'That link is not on the public web.');
    if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') throw new HttpError(422, 'That page took too long to answer.');
    if (err?.code === 'ENOTFOUND' || err?.code === 'EAI_AGAIN') throw new HttpError(422, 'That web address could not be found.');
    throw new HttpError(422, 'That page could not be reached.');
  } finally {
    clearTimeout(timer);
  }
}

/** Turn a downloaded page into text, honouring the character set it declares. */
export function decodeText(buffer, contentType = '') {
  let charset = /charset=["']?([\w-]+)/i.exec(String(contentType))?.[1];
  if (!charset) charset = /<meta[^>]+charset=["']?([\w-]+)/i.exec(buffer.subarray(0, 4096).toString('latin1'))?.[1];
  try {
    return new TextDecoder(charset || 'utf-8').decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}
