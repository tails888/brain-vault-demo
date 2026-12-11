import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { SYSTEM_DIR } from './config.js';
import { decodeText, fetchPublic } from './net.js';
import { xPostId, youtubeId } from './sites.js';
import { ffmpeg } from './speech.js';
import { ensureDir, mediaKind } from './util.js';

/**
 * Small pictures for lists, so every row shows what it holds: a small copy of a photo, a frame of a
 * video, the sound wave of a recording, the picture of a saved web page. They are made the first
 * time they are shown and kept in the system folder. Deleting that folder loses nothing: they are
 * made again.
 */

const THUMB_DIR = path.join(SYSTEM_DIR, 'thumbs');

/** small: list thumbnails. large: a photo inside a note. */
const SIZES = {
  small: { box: 220, fit: 'outside', quality: 70 },
  large: { box: 1600, fit: 'inside', quality: 80 },
};

const CAN_SHRINK = /\.(jpe?g|png|webp|avif|tiff?|gif|bmp|heic|heif)$/i;
const ANIMATED = /\.gif$/i;

let sharpLoad = null;
/** Load the image library once. Resolves to null when the server cannot run it. */
function loadSharp() {
  if (!sharpLoad) {
    sharpLoad = import('sharp')
      .then((mod) => {
        const sharp = mod.default;
        sharp.concurrency(1);
        sharp.cache(false);
        return sharp;
      })
      .catch((err) => {
        console.error('Photo previews are off: the image library did not load.', err.message);
        return null;
      });
  }
  return sharpLoad;
}

export async function available() {
  return Boolean(await loadSharp());
}

export const isSize = (value) => Object.hasOwn(SIZES, String(value));

/** Work happens one photo at a time so a page full of new photos cannot swamp the server. */
let chain = Promise.resolve();
const inFlight = new Map();
const failed = new Set();

/** Saved files never change once written, so the name alone identifies a copy. */
function cachePath(rel, size) {
  const key = crypto.createHash('sha1').update(`${rel}\n${size}`).digest('hex');
  return path.join(THUMB_DIR, key.slice(0, 2), `${key}.webp`);
}

/**
 * Path of the small copy of a saved photo, making it if needed.
 * Returns null when there is none (not a photo, unsupported, library missing):
 * the caller then sends the original file.
 */
export async function get(abs, rel, size) {
  if (!isSize(size)) return null;
  const kind = mediaKind(rel);
  if (kind === 'video' || kind === 'audio') return size === 'small' ? fromRecording(abs, rel, kind) : null;
  if (!CAN_SHRINK.test(rel)) return null;
  if (size === 'large' && ANIMATED.test(rel)) return null; // keep GIFs moving
  const out = cachePath(rel, size);
  if (failed.has(out)) return null;
  try {
    await fsp.access(out);
    return out;
  } catch {
    /* not made yet */
  }
  if (inFlight.has(out)) return inFlight.get(out);

  const job = (chain = chain.then(async () => {
    const sharp = await loadSharp();
    if (!sharp) return null;
    const spec = SIZES[size];
    const tmp = `${out}.${process.pid}.tmp`;
    try {
      await ensureDir(path.dirname(out));
      await sharp(abs, { failOn: 'none', limitInputPixels: 120_000_000 })
        .rotate() // follow the phone's orientation tag
        .resize(spec.box, spec.box, { fit: spec.fit, withoutEnlargement: true })
        .webp({ quality: spec.quality })
        .toFile(tmp);
      await fsp.rename(tmp, out);
      return out;
    } catch (err) {
      failed.add(out);
      await fsp.rm(tmp, { force: true }).catch(() => {});
      console.warn('No preview for', rel, '-', err.message);
      return null;
    }
  }));
  inFlight.set(out, job);
  job.finally(() => inFlight.delete(out));
  return job;
}

/* ---------- a frame of a video, the sound wave of a recording ---------- */

/** Run ffmpeg and collect what it writes out. Resolves to null when it fails or takes too long. */
function runFfmpeg(file, args, { timeoutMs = 45_000, onData = null } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return resolve(null);
    }
    const chunks = [];
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (chunk) => (onData ? onData(chunk) : chunks.push(chunk)));
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? Buffer.concat(chunks) : null);
    });
  });
}

/** One frame from a second into the video (from its start when it is shorter). */
async function videoFrame(tool, abs) {
  for (const at of ['1', '0']) {
    const frame = await runFfmpeg(tool, ['-ss', at, '-i', abs, '-frames:v', '1', '-vf', "scale='min(640,iw)':-2", '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '4', 'pipe:1']);
    if (frame && frame.length > 200) return frame;
  }
  return null;
}

const BARS = 9;

/** How loud the recording is along its length, as BARS numbers from 0 to 1. */
async function loudness(tool, abs) {
  const WINDOW = 400; // a tenth of a second at 4000 samples a second
  const peaks = [];
  let peak = 0;
  let count = 0;
  let odd = null; // half a sample left over from the last piece
  const ok = await runFfmpeg(tool, ['-t', '3600', '-i', abs, '-vn', '-ac', '1', '-ar', '4000', '-f', 's16le', 'pipe:1'], {
    timeoutMs: 90_000,
    onData: (chunk) => {
      const data = odd ? Buffer.concat([odd, chunk]) : chunk;
      const whole = data.length - (data.length % 2);
      odd = whole < data.length ? data.subarray(whole) : null;
      for (let i = 0; i < whole; i += 2) {
        const v = Math.abs(data.readInt16LE(i));
        if (v > peak) peak = v;
        if (++count === WINDOW) {
          peaks.push(peak);
          peak = 0;
          count = 0;
        }
      }
    },
  });
  if (!ok || peaks.length === 0) return null;
  const top = Math.max(...peaks) || 1;
  const bars = [];
  for (let b = 0; b < BARS; b += 1) {
    const from = Math.floor((b * peaks.length) / BARS);
    const to = Math.max(from + 1, Math.floor(((b + 1) * peaks.length) / BARS));
    const part = peaks.slice(from, to);
    bars.push(part.reduce((sum, v) => sum + v, 0) / part.length / top);
  }
  const most = Math.max(...bars) || 1;
  return bars.map((v) => v / most);
}

/** The bars as a picture: rounded, in the app's own colours, on nothing, so it sits on a light or a dark row. */
function wavePicture(bars) {
  const size = 220;
  const step = size / (bars.length + 1.2);
  const width = step * 0.6;
  const rects = bars
    .map((v, i) => {
      const height = Math.max(width, Math.round((0.14 + 0.86 * Math.sqrt(v)) * size * 0.72));
      const x = step * (i + 0.6) + (step - width) / 2;
      return `<rect x="${x.toFixed(1)}" y="${((size - height) / 2).toFixed(1)}" width="${width.toFixed(1)}" height="${height}" rx="${(width / 2).toFixed(1)}" fill="url(#g)"/>`;
    })
    .join('');
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><defs><linearGradient id="g" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="${size}" y2="0"><stop offset="0" stop-color="#ff5fa8"/><stop offset="0.45" stop-color="#ff9d4d"/><stop offset="1" stop-color="#4a9dff"/></linearGradient></defs>${rects}</svg>`,
  );
}

/** The small picture of a saved video or sound recording, making it if needed. Null when there is none. */
function fromRecording(abs, rel, kind) {
  const out = cachePath(rel, 'small');
  return cached(out, async (sharp) => {
    const tool = await ffmpeg();
    if (!tool) return null;
    if (kind === 'video') {
      const frame = await videoFrame(tool, abs);
      if (!frame) throw new Error('no frame could be read');
      return sharp(frame, { failOn: 'none' }).resize(SIZES.small.box, SIZES.small.box, { fit: 'outside', withoutEnlargement: true }).webp({ quality: SIZES.small.quality });
    }
    const bars = await loudness(tool, abs);
    if (!bars) throw new Error('no sound could be read');
    return sharp(wavePicture(bars)).webp({ quality: 90 });
  }, rel);
}

/**
 * The shared part of making a small picture: answer the kept one, or make it (one at a time), keep it and
 * answer it. `make` gets the image library and answers a sharp pipeline, or null when there is nothing to make.
 */
async function cached(out, make, label) {
  if (failed.has(out)) return null;
  try {
    await fsp.access(out);
    return out;
  } catch {
    /* not made yet */
  }
  if (inFlight.has(out)) return inFlight.get(out);
  const job = (chain = chain.then(async () => {
    const sharp = await loadSharp();
    if (!sharp) return null;
    const tmp = `${out}.${process.pid}.tmp`;
    try {
      const pipeline = await make(sharp);
      if (!pipeline) {
        failed.add(out);
        return null;
      }
      await ensureDir(path.dirname(out));
      await pipeline.toFile(tmp);
      await fsp.rename(tmp, out);
      return out;
    } catch (err) {
      failed.add(out);
      await fsp.rm(tmp, { force: true }).catch(() => {});
      console.warn('No preview for', label, '-', err.message);
      return null;
    }
  }));
  inFlight.set(out, job);
  job.finally(() => inFlight.delete(out));
  return job;
}

/* ---------- the picture of a saved web page ---------- */

const LINK_DIR = path.join(THUMB_DIR, 'links');
const TRY_AGAIN_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const PICTURE = 'image/avif,image/webp,image/*,*/*;q=0.5';

const linkPath = (url, ext) => {
  const key = crypto.createHash('sha1').update(`link\n${url}`).digest('hex');
  return path.join(LINK_DIR, key.slice(0, 2), `${key}.${ext}`);
};

const unescape = (text) =>
  String(text)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');

/** The value of one attribute in a tag's text. */
const attr = (tag, name) => new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)?.slice(1).find((v) => v !== undefined);

/** Pictures a page offers for itself, the best first: its sharing picture, then its app icon. */
function picturesIn(html, base) {
  const head = html.slice(0, 400_000);
  const share = [];
  const icons = [];
  for (const tag of head.match(/<meta\b[^>]*>/gi) || []) {
    const name = (attr(tag, 'property') || attr(tag, 'name') || '').toLowerCase();
    const content = attr(tag, 'content');
    if (!content) continue;
    if (name === 'og:image' || name === 'og:image:secure_url' || name === 'og:image:url') share.unshift(content);
    else if (name === 'twitter:image' || name === 'twitter:image:src') share.push(content);
  }
  for (const tag of head.match(/<link\b[^>]*>/gi) || []) {
    const rel = (attr(tag, 'rel') || '').toLowerCase();
    const href = attr(tag, 'href');
    if (!href) continue;
    if (rel.includes('apple-touch-icon')) icons.unshift(href);
    else if (/(^|\s)icon(\s|$)/.test(rel) && /\.(png|svg|webp|jpe?g)(\?|$)/i.test(href)) icons.push(href);
  }
  const out = [];
  for (const found of [...share, ...icons]) {
    try {
      const url = new URL(unescape(found.trim()), base);
      if ((url.protocol === 'http:' || url.protocol === 'https:') && !out.includes(url.toString())) out.push(url.toString());
    } catch {
      /* not an address */
    }
  }
  return out.slice(0, 5);
}

/** Addresses of pictures that could stand for a link, the best first. */
async function picturesFor(link) {
  const video = youtubeId(link);
  if (video) return [`https://i.ytimg.com/vi/${video}/hqdefault.jpg`];

  const out = [];
  const post = xPostId(link);
  if (post) {
    // X shows nothing of a post to a plain page request; its own address for embedding posts does.
    try {
      const token = ((Number(post) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
      const got = await fetchPublic(`https://cdn.syndication.twimg.com/tweet-result?id=${post}&token=${token}`, { accept: 'application/json', maxBytes: 1024 * 1024, timeoutMs: 10_000 });
      const data = JSON.parse(got.body.toString('utf8'));
      const media = data?.mediaDetails?.[0]?.media_url_https || data?.video?.poster || data?.photos?.[0]?.url;
      if (typeof media === 'string') out.push(media);
      const face = data?.user?.profile_image_url_https;
      if (typeof face === 'string') out.push(face.replace(/_normal(\.\w+)$/, '_400x400$1'));
    } catch {
      /* fall through to the page itself */
    }
  }
  try {
    const page = await fetchPublic(link, { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', maxBytes: 4 * 1024 * 1024, timeoutMs: 12_000 });
    const type = String(page.headers['content-type'] || '').toLowerCase();
    if (/^image\//.test(type)) out.push(page.url);
    else if (!type || /html|xml/.test(type)) out.push(...picturesIn(decodeText(page.body, type), page.url));
  } catch {
    /* the page did not answer: whatever was found above has to do */
  }
  return out;
}

/** Web pages are fetched apart from the photo work, so a slow website never holds up the photos. */
let linkChain = Promise.resolve();
const linkJobs = new Map();

/**
 * Path of the small picture for a web link (the page's own sharing picture, a video's still, a post's photo),
 * fetching it if needed. Null when the page offers none; that is remembered for a week.
 */
export async function getLink(link) {
  const out = linkPath(link, 'webp');
  const none = linkPath(link, 'none');
  try {
    await fsp.access(out);
    return out;
  } catch {
    /* not made yet */
  }
  try {
    const tried = await fsp.stat(none);
    if (Date.now() - tried.mtimeMs < TRY_AGAIN_AFTER_MS) return null;
  } catch {
    /* never tried */
  }
  if (linkJobs.has(out)) return linkJobs.get(out);

  const job = (linkChain = linkChain.then(async () => {
    const sharp = await loadSharp();
    if (!sharp) return null;
    await ensureDir(path.dirname(out));
    const tmp = `${out}.${process.pid}.tmp`;
    try {
      for (const picture of await picturesFor(link)) {
        try {
          const got = await fetchPublic(picture, { accept: PICTURE, maxBytes: 8 * 1024 * 1024, timeoutMs: 12_000 });
          await sharp(got.body, { failOn: 'none', limitInputPixels: 60_000_000, density: 144 })
            .rotate()
            .resize(SIZES.small.box, SIZES.small.box, { fit: 'cover', position: 'attention', withoutEnlargement: false })
            .webp({ quality: SIZES.small.quality })
            .toFile(tmp);
          await fsp.rename(tmp, out);
          await fsp.rm(none, { force: true }).catch(() => {});
          return out;
        } catch {
          await fsp.rm(tmp, { force: true }).catch(() => {});
        }
      }
    } catch {
      /* nothing found */
    }
    await fsp.writeFile(none, '').catch(() => {});
    return null;
  }));
  linkJobs.set(out, job);
  job.finally(() => linkJobs.delete(out));
  return job;
}

const audioJobs = new Map();
const videoJobs = new Map();

function audioCachePath(rel) {
  const key = crypto.createHash('sha256').update(rel).digest('hex').slice(0, 32);
  return path.join(THUMB_DIR, `audio-${key}.mp3`);
}

function videoCachePath(rel) {
  const key = crypto.createHash('sha256').update(rel).digest('hex').slice(0, 32);
  return path.join(THUMB_DIR, `video-${key}.mp4`);
}

/**
 * Convert an audio file to a universal MP3 copy so formats like .weba, .ogg, .opus, .caf, .amr,
 * .wma or .aiff play cleanly in every browser (including Safari / iOS).
 */
export async function playableAudio(abs, rel) {
  const out = audioCachePath(rel);
  try {
    await fsp.access(out);
    return out;
  } catch {
    /* not made yet */
  }
  if (audioJobs.has(out)) return audioJobs.get(out);

  const job = (async () => {
    const tool = await ffmpeg();
    if (!tool) return null;
    await ensureDir(THUMB_DIR);
    const tmp = `${out}.${process.pid}.tmp`;
    const ok = await runFfmpeg(tool, ['-y', '-i', abs, '-vn', '-c:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3', tmp], { timeoutMs: 120_000 });
    if (!ok) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      return null;
    }
    try {
      await fsp.rename(tmp, out);
      return out;
    } catch {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      return null;
    }
  })();

  audioJobs.set(out, job);
  job.finally(() => audioJobs.delete(out));
  return job;
}

/**
 * Convert a video file to a universal H.264/AAC MP4 copy with faststart so formats like .mov (HEVC),
 * .mkv, .avi, .webm (on iOS), .wmv or .3gp play smoothly in every browser.
 */
export async function playableVideo(abs, rel) {
  const out = videoCachePath(rel);
  try {
    await fsp.access(out);
    return out;
  } catch {
    /* not made yet */
  }
  if (videoJobs.has(out)) return videoJobs.get(out);

  const job = (async () => {
    const tool = await ffmpeg();
    if (!tool) return null;
    await ensureDir(THUMB_DIR);
    const tmp = `${out}.${process.pid}.tmp`;
    const ok = await runFfmpeg(
      tool,
      ['-y', '-i', abs, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-vf', "scale='min(1280,iw)':-2", '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-f', 'mp4', tmp],
      { timeoutMs: 180_000 },
    );
    if (!ok) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      return null;
    }
    try {
      await fsp.rename(tmp, out);
      return out;
    } catch {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      return null;
    }
  })();

  videoJobs.set(out, job);
  job.finally(() => videoJobs.delete(out));
  return job;
}

/** Remove the small copies of files that were deleted for good. */
export async function forget(rels) {
  for (const rel of Array.isArray(rels) ? rels : []) {
    for (const size of Object.keys(SIZES)) {
      const file = cachePath(rel, size);
      failed.delete(file);
      await fsp.rm(file, { force: true }).catch(() => {});
    }
    await fsp.rm(audioCachePath(rel), { force: true }).catch(() => {});
    await fsp.rm(videoCachePath(rel), { force: true }).catch(() => {});
  }
}
