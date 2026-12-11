/**
 * Which website a link is from, in the words people use for it: a link to youtu.be is "YouTube",
 * one to twitter.com is "X". The list screen can then show only the links from one site, and the
 * search bar finds them by the site's name.
 */

/** id, the name shown, the hosts that belong to it, other words people type for it. */
const KNOWN = [
  ['x', 'X', ['x.com', 'twitter.com', 't.co', 'fxtwitter.com', 'vxtwitter.com', 'fixupx.com', 'nitter.net'], ['twitter', 'tweet', 'tweets']],
  ['youtube', 'YouTube', ['youtube.com', 'youtu.be', 'youtube-nocookie.com'], ['yt']],
  ['instagram', 'Instagram', ['instagram.com', 'instagr.am'], ['insta', 'ig']],
  ['tiktok', 'TikTok', ['tiktok.com'], []],
  ['facebook', 'Facebook', ['facebook.com', 'fb.com', 'fb.watch', 'fb.me'], ['fb']],
  ['linkedin', 'LinkedIn', ['linkedin.com', 'lnkd.in'], []],
  ['reddit', 'Reddit', ['reddit.com', 'redd.it'], []],
  ['threads', 'Threads', ['threads.net', 'threads.com'], []],
  ['telegram', 'Telegram', ['t.me', 'telegram.me', 'telegram.org'], ['tg']],
  ['bluesky', 'Bluesky', ['bsky.app'], ['bsky']],
  ['pinterest', 'Pinterest', ['pinterest.com', 'pin.it'], []],
  ['twitch', 'Twitch', ['twitch.tv'], []],
  ['vimeo', 'Vimeo', ['vimeo.com'], []],
  ['spotify', 'Spotify', ['spotify.com', 'spotify.link'], []],
  ['soundcloud', 'SoundCloud', ['soundcloud.com'], []],
  ['github', 'GitHub', ['github.com', 'github.io'], []],
  ['medium', 'Medium', ['medium.com'], []],
  ['substack', 'Substack', ['substack.com'], []],
  ['discord', 'Discord', ['discord.com', 'discord.gg'], []],
  ['whatsapp', 'WhatsApp', ['whatsapp.com', 'wa.me'], []],
  ['snapchat', 'Snapchat', ['snapchat.com'], ['snap']],
  ['wikipedia', 'Wikipedia', ['wikipedia.org'], ['wiki']],
];

const BY_HOST = new Map();
const BY_WORD = new Map();
const NAMES = new Map();
for (const [id, name, hosts, words] of KNOWN) {
  NAMES.set(id, name);
  for (const host of hosts) BY_HOST.set(host, id);
  for (const word of [id, name.toLowerCase(), ...words]) BY_WORD.set(word, id);
}

/** "https://www.youtube.com/watch?v=1" -> "youtube.com". Null for anything that is not a web address. */
export function hostOf(link) {
  try {
    const url = new URL(String(link));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.hostname.toLowerCase().replace(/^(www|m|mobile|old|music|open|vm)\./, '') || null;
  } catch {
    return null;
  }
}

/** The site a host belongs to: a known one ("youtube"), or the host itself ("delfi.lv"). */
function siteOfHost(host) {
  const parts = host.split('.');
  for (let i = 0; i < parts.length - 1; i += 1) {
    const known = BY_HOST.get(parts.slice(i).join('.'));
    if (known) return known;
  }
  return host;
}

/** The site of a link: "x", "youtube", …, or its host for every other website. Null when it is not a web link. */
export function siteOf(link) {
  const host = hostOf(link);
  return host ? siteOfHost(host) : null;
}

/** "youtube" -> "YouTube"; a host stays as it is. */
export const siteName = (id) => NAMES.get(id) || id;

const LINK = /https?:\/\/[^\s<>"'`)\]]+/gi;

/** Every site linked from a note, the one it was saved from first. */
export function sitesIn(source, body) {
  const found = new Set();
  const first = source ? siteOf(source) : null;
  if (first) found.add(first);
  for (const link of String(body || '').match(LINK) || []) {
    if (found.size >= 12) break;
    const site = siteOf(link.replace(/[.,;:!?]+$/, ''));
    if (site) found.add(site);
  }
  return [...found];
}

/**
 * The site a searched word names, out of the sites the vault has links from: "yt", "twitter" and
 * "youtube.com" are exact; "insta" or "delfi" match the start of a name. Returns { id, exact } or null.
 */
export function siteForWord(word, present) {
  const w = String(word || '')
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/.*$/, '');
  if (!w) return null;
  const named = BY_WORD.get(w);
  if (named) return present.has(named) ? { id: named, exact: true } : null;
  if (w.includes('.')) {
    const site = siteOfHost(w);
    if (present.has(site)) return { id: site, exact: true };
  }
  if (w.length < 3) return null;
  for (const id of present) {
    if (id.startsWith(w) || siteName(id).toLowerCase().startsWith(w)) return { id, exact: false };
  }
  return null;
}

/** The YouTube video a link points at, if it is one. */
export function youtubeId(link) {
  try {
    const url = new URL(String(link));
    const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
    let id = null;
    if (host === 'youtu.be') id = url.pathname.split('/')[1];
    else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      if (url.pathname === '/watch') id = url.searchParams.get('v');
      else id = /^\/(?:shorts|embed|live|v)\/([^/?#]+)/.exec(url.pathname)?.[1];
    }
    return id && /^[\w-]{6,20}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** The post on X a link points at, if it is one. */
export function xPostId(link) {
  if (siteOf(link) !== 'x') return null;
  try {
    return /\/status(?:es)?\/(\d{1,25})/.exec(new URL(String(link)).pathname)?.[1] || null;
  } catch {
    return null;
  }
}
