import type { GraphData } from '../api';

/**
 * The graph as a glass globe. Notes that link to another, or are alike in meaning, sit on its surface,
 * each folder in its own colour and its own part of the globe; notes on their own drift around it as dust.
 * Drawn on a 2D canvas with a little 3D maths of its own: no 3D library, so it stays light on a phone.
 */

export type RGB = [number, number, number];

export interface OrbNote {
  id: string;
  title: string;
  folder: string;
  group: string;
  excerpt: string;
  links: number;
  linked: string[];
  alike: string[];
  core: boolean;
}

export interface OrbGroup {
  name: string;
  label: string;
  rgb: RGB;
  count: number;
}

export interface OrbModel {
  notes: OrbNote[];
  byId: Map<string, OrbNote>;
  groups: OrbGroup[];
  colorOf: Map<string, RGB>;
  edges: { source: string; target: string }[];
  alike: { source: string; target: string; score: number }[];
}

export interface Orb {
  focus(id: string | null): void;
  showGroup(name: string | null): void;
  destroy(): void;
}

interface Options {
  onFocus: (id: string | null) => void;
  onGroup: (name: string | null) => void;
  onOpen: (id: string) => void;
  onTouch: () => void;
}

/* ---------- colours ---------- */

// The Halo spectrum: pink, orange, yellow, mint, blue, violet.
const SPECTRUM: RGB[] = [
  [255, 95, 168],
  [255, 157, 77],
  [255, 216, 77],
  [79, 220, 182],
  [74, 157, 255],
  [155, 123, 255],
];
const ORDER = [4, 0, 3, 1, 5, 2]; // the biggest folders get the colours furthest apart

const mix = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const spectrumAt = (t: number): RGB => {
  const x = (((t % 1) + 1) % 1) * 6;
  const i = Math.floor(x);
  return mix(SPECTRUM[i % 6], SPECTRUM[(i + 1) % 6], x - i);
};
const rgba = (c: RGB, a: number) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${Math.max(0, Math.min(1, a)).toFixed(3)})`;

export const groupOf = (folder: string) => folder.split('/')[0] || '';
export const groupLabel = (name: string) => name || 'No folder';

/** Sort the notes into folders, give each folder a colour, and tell apart the notes on the globe from the dust. */
export function prepare(data: GraphData): OrbModel {
  const linked = new Map<string, string[]>();
  const alikeOf = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, a: string, b: string) => {
    const list = map.get(a);
    if (list) list.push(b);
    else map.set(a, [b]);
  };
  const ids = new Set(data.nodes.map((n) => n.id));
  const edges = data.edges.filter((e) => ids.has(e.source) && ids.has(e.target));
  const alike = (data.alike || []).filter((e) => ids.has(e.source) && ids.has(e.target)).sort((a, b) => b.score - a.score);
  for (const e of edges) {
    add(linked, e.source, e.target);
    add(linked, e.target, e.source);
  }
  for (const e of alike) {
    add(alikeOf, e.source, e.target);
    add(alikeOf, e.target, e.source);
  }

  const notes: OrbNote[] = data.nodes.map((n) => {
    const folder = n.folder ?? (n.id.includes('/') ? n.id.slice(0, n.id.lastIndexOf('/')) : '');
    const l = linked.get(n.id) || [];
    const a = alikeOf.get(n.id) || [];
    return { id: n.id, title: n.title, folder, group: groupOf(folder), excerpt: n.excerpt || '', links: n.links, linked: l, alike: a, core: l.length + a.length > 0 };
  });

  const counts = new Map<string, number>();
  for (const n of notes) counts.set(n.group, (counts.get(n.group) || 0) + 1);
  const names = [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)! || a.localeCompare(b));
  const colorOf = new Map<string, RGB>();
  names.forEach((name, i) => colorOf.set(name, i < ORDER.length ? SPECTRUM[ORDER[i]] : spectrumAt(i * 0.618034)));
  const groups = names.map((name) => ({ name, label: groupLabel(name), rgb: colorOf.get(name)!, count: counts.get(name)! }));

  return { notes, byId: new Map(notes.map((n) => [n.id, n])), groups, colorOf, edges, alike };
}

/* ---------- 3D maths ---------- */

type V3 = [number, number, number];
type Q = [number, number, number, number]; // w, x, y, z

const dot3 = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const qMul = (a: Q, b: Q): Q => [
  a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
  a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
  a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
  a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
];
const qAxis = (x: number, y: number, z: number, angle: number): Q => {
  const s = Math.sin(angle / 2);
  return [Math.cos(angle / 2), x * s, y * s, z * s];
};
const qNorm = (q: Q): Q => {
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
};
const qSlerp = (a: Q, b: Q, t: number): Q => {
  let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  let c = b;
  if (d < 0) {
    d = -d;
    c = [-b[0], -b[1], -b[2], -b[3]];
  }
  if (d > 0.9995) return qNorm([a[0] + (c[0] - a[0]) * t, a[1] + (c[1] - a[1]) * t, a[2] + (c[2] - a[2]) * t, a[3] + (c[3] - a[3]) * t]);
  const th = Math.acos(d);
  const s = Math.sin(th);
  const wa = Math.sin((1 - t) * th) / s;
  const wb = Math.sin(t * th) / s;
  return [a[0] * wa + c[0] * wb, a[1] * wa + c[1] * wb, a[2] * wa + c[2] * wb, a[3] * wa + c[3] * wb];
};
/** The smallest turn that carries direction u onto direction v. */
const qFromTo = (u: V3, v: V3): Q => {
  const d = dot3(u, v);
  if (d < -0.999999) {
    let axis = cross([1, 0, 0], u);
    if (Math.hypot(...axis) < 1e-6) axis = cross([0, 1, 0], u);
    axis = unit(axis);
    return qAxis(axis[0], axis[1], axis[2], Math.PI);
  }
  const c = cross(u, v);
  return qNorm([1 + d, c[0], c[1], c[2]]);
};
const qMatrix = (q: Q) => {
  const [w, x, y, z] = q;
  return [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y), 2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x), 2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)];
};

/** The same pseudo-random numbers for the same note every time, so the globe looks the same on every visit. */
function seeded(text: string) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  let s = h >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const fibonacci = (i: number, n: number): V3 => {
  const y = 1 - ((i + 0.5) / n) * 2;
  const r = Math.sqrt(Math.max(0, 1 - y * y));
  const th = i * 2.399963229728653;
  return [Math.cos(th) * r, y, Math.sin(th) * r];
};

/** A direction at most `spread` radians away from `c`. */
function near(c: V3, spread: number, rnd: () => number): V3 {
  const helper: V3 = Math.abs(c[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u = unit(cross(c, helper));
  const v = cross(c, u);
  const a = spread * Math.sqrt(rnd());
  const phi = rnd() * Math.PI * 2;
  const s = Math.sin(a);
  return unit([c[0] * Math.cos(a) + (u[0] * Math.cos(phi) + v[0] * Math.sin(phi)) * s, c[1] * Math.cos(a) + (u[1] * Math.cos(phi) + v[1] * Math.sin(phi)) * s, c[2] * Math.cos(a) + (u[2] * Math.cos(phi) + v[2] * Math.sin(phi)) * s]);
}

/* ---------- the globe ---------- */

interface Body {
  note: OrbNote;
  rgb: RGB;
  p: V3; // where it sits; on the globe a direction of length 1, dust further out
  size: number; // radius, in globe radii
  seed: number;
  // worked out every frame
  sx: number;
  sy: number;
  sr: number;
  z: number; // towards the viewer, after turning: 1 straight at you, -1 straight away
  vis: number; // 0 hidden behind the globe … 1 in full view
  em: number; // eased emphasis: 1 normal, low when something else is in focus
  label: number; // eased label opacity
}

interface Arc {
  a: Body;
  b: Body;
  alike: boolean;
  score: number;
  pts: Float32Array; // points along the arc, x y z
  em: number;
  seed: number;
}

interface Sprites {
  glow: HTMLCanvasElement;
  ball: HTMLCanvasElement;
}

const D = 3.4; // camera distance, in globe radii
const HORIZON = 1 / D; // a point on the globe faces the camera when its z is above this
const SEGMENTS = 22;
const LABEL_FONT = '"Geist Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, system-ui, sans-serif';

/** Where the globe was turned and what was in focus when the screen was left, to come back to it. */
let kept: { q: Q; zoom: number; focus: string | null } | null = null;

const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

export function createOrb(canvas: HTMLCanvasElement, model: OrbModel, options: Options): Orb {
  const ctx = canvas.getContext('2d')!;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const back = kept;

  /* ----- placing the notes ----- */

  const bodies: Body[] = model.notes.map((note) => {
    const rnd = seeded(note.id);
    const core = note.core;
    return {
      note,
      rgb: model.colorOf.get(note.group) || SPECTRUM[4],
      p: [0, 0, 1],
      size: core ? 0.03 * (1 + 0.34 * Math.sqrt(note.linked.length + note.alike.length * 0.35)) : 0.011 + rnd() * 0.006,
      seed: rnd(),
      sx: 0,
      sy: 0,
      sr: 0,
      z: 0,
      vis: 0,
      em: 1,
      label: 0,
    };
  });
  const byId = new Map(bodies.map((b) => [b.note.id, b]));
  const core = bodies.filter((b) => b.note.core);
  const dust = bodies.filter((b) => !b.note.core);

  // Each folder gets its own part of the globe, the biggest ones first.
  const centers = new Map<string, V3>();
  model.groups.forEach((g, i) => centers.set(g.name, model.groups.length === 1 ? [0, 0.35, 0.94] : fibonacci(i, model.groups.length)));
  const coreIn = new Map<string, number>();
  const dustIn = new Map<string, number>();
  for (const b of core) coreIn.set(b.note.group, (coreIn.get(b.note.group) || 0) + 1);
  for (const b of dust) dustIn.set(b.note.group, (dustIn.get(b.note.group) || 0) + 1);
  for (const b of core) {
    const rnd = seeded(`${b.note.id}#place`);
    b.p = near(centers.get(b.note.group)!, Math.min(1.3, 0.3 + 0.9 * Math.sqrt(coreIn.get(b.note.group)! / Math.max(1, core.length))), rnd);
  }
  for (const b of dust) {
    const rnd = seeded(`${b.note.id}#dust`);
    const dir = near(centers.get(b.note.group)!, Math.min(1.7, 0.7 + 0.14 * Math.sqrt(dustIn.get(b.note.group)!)), rnd);
    const r = 1.36 + rnd() * 0.34;
    b.p = [dir[0] * r, dir[1] * r, dir[2] * r];
  }

  const arcs: Arc[] = [];
  for (const e of model.edges) {
    const a = byId.get(e.source);
    const b = byId.get(e.target);
    if (a && b && a !== b) arcs.push({ a, b, alike: false, score: 1, pts: new Float32Array((SEGMENTS + 1) * 3), em: 1, seed: seeded(`${e.source}>${e.target}`)() });
  }
  for (const e of model.alike) {
    const a = byId.get(e.source);
    const b = byId.get(e.target);
    if (a && b && a !== b) arcs.push({ a, b, alike: true, score: e.score, pts: new Float32Array((SEGMENTS + 1) * 3), em: 1, seed: seeded(`${e.source}~${e.target}`)() });
  }
  const neighbours = new Map<Body, Set<Body>>();
  for (const arc of arcs) {
    if (!neighbours.has(arc.a)) neighbours.set(arc.a, new Set());
    if (!neighbours.has(arc.b)) neighbours.set(arc.b, new Set());
    neighbours.get(arc.a)!.add(arc.b);
    neighbours.get(arc.b)!.add(arc.a);
  }

  /* ----- letting them settle: linked notes pull together, every note keeps a little room ----- */

  const ROUNDS = 320;
  let round = 0;
  const spacing = Math.sqrt((4 * Math.PI) / Math.max(core.length, 6));
  const force = new Float64Array(core.length * 3);
  const index = new Map(core.map((b, i) => [b, i]));
  const relax = (budget: number) => {
    const start = performance.now();
    const n = core.length;
    while (round < ROUNDS && performance.now() - start < budget) {
      const heat = 1 - round / ROUNDS;
      force.fill(0);
      for (let i = 0; i < n; i += 1) {
        const p = core[i].p;
        for (let j = i + 1; j < n; j += 1) {
          const q = core[j].p;
          const dx = p[0] - q[0];
          const dy = p[1] - q[1];
          const dz = p[2] - q[2];
          const d2 = dx * dx + dy * dy + dz * dz + 1e-4;
          const k = Math.min(3, (spacing * spacing * 0.35) / d2);
          force[i * 3] += dx * k;
          force[i * 3 + 1] += dy * k;
          force[i * 3 + 2] += dz * k;
          force[j * 3] -= dx * k;
          force[j * 3 + 1] -= dy * k;
          force[j * 3 + 2] -= dz * k;
        }
      }
      for (const arc of arcs) {
        const i = index.get(arc.a);
        const j = index.get(arc.b);
        if (i === undefined || j === undefined) continue;
        const p = arc.a.p;
        const q = arc.b.p;
        const dx = q[0] - p[0];
        const dy = q[1] - p[1];
        const dz = q[2] - p[2];
        const dist = Math.hypot(dx, dy, dz) || 1e-3;
        const rest = arc.alike ? spacing * 1.15 : spacing * 0.7;
        const k = ((arc.alike ? 0.22 * arc.score : 0.6) * (dist - rest)) / dist;
        force[i * 3] += dx * k;
        force[i * 3 + 1] += dy * k;
        force[i * 3 + 2] += dz * k;
        force[j * 3] -= dx * k;
        force[j * 3 + 1] -= dy * k;
        force[j * 3 + 2] -= dz * k;
      }
      // A folder stays together, like a continent.
      const sums = new Map<string, V3>();
      for (const b of core) {
        const s = sums.get(b.note.group) || [0, 0, 0];
        s[0] += b.p[0];
        s[1] += b.p[1];
        s[2] += b.p[2];
        sums.set(b.note.group, s);
      }
      for (let i = 0; i < n; i += 1) {
        const b = core[i];
        const c = unit(sums.get(b.note.group)!);
        const step = 0.07 * heat + 0.006;
        let mx = (force[i * 3] + (c[0] - b.p[0]) * 0.12) * step;
        let my = (force[i * 3 + 1] + (c[1] - b.p[1]) * 0.12) * step;
        let mz = (force[i * 3 + 2] + (c[2] - b.p[2]) * 0.12) * step;
        const m = Math.hypot(mx, my, mz);
        if (m > 0.12) {
          mx *= 0.12 / m;
          my *= 0.12 / m;
          mz *= 0.12 / m;
        }
        b.p = unit([b.p[0] + mx, b.p[1] + my, b.p[2] + mz]);
      }
      round += 1;
      arcsStale = true;
    }
  };

  let arcsStale = true;
  /** Arcs follow the globe's curve, lifted off it more the further apart the two notes are. */
  const shapeArcs = () => {
    if (!arcsStale) return;
    arcsStale = false;
    for (const arc of arcs) {
      const a = arc.a.p;
      const b = arc.b.p;
      const omega = Math.acos(Math.max(-1, Math.min(1, dot3(a, b))));
      const lift = 0.04 + 0.2 * (omega / Math.PI);
      const so = Math.sin(omega);
      for (let s = 0; s <= SEGMENTS; s += 1) {
        const t = s / SEGMENTS;
        let wa = 1 - t;
        let wb = t;
        if (so > 1e-4) {
          wa = Math.sin((1 - t) * omega) / so;
          wb = Math.sin(t * omega) / so;
        }
        const h = 1 + lift * Math.sin(Math.PI * t);
        arc.pts[s * 3] = (a[0] * wa + b[0] * wb) * h;
        arc.pts[s * 3 + 1] = (a[1] * wa + b[1] * wb) * h;
        arc.pts[s * 3 + 2] = (a[2] * wa + b[2] * wb) * h;
      }
    }
  };

  // The fine mesh of dots that makes the globe read as round.
  const MESH = 460;
  const mesh = Array.from({ length: MESH }, (_, i) => fibonacci(i, MESH));
  // Far stars, for depth. They are not notes and cannot be tapped.
  const starRnd = seeded('stars');
  const stars = Array.from({ length: 150 }, () => ({ p: near([0, 0, 1], Math.PI, starRnd), size: 0.4 + starRnd() * 0.9, seed: starRnd() }));

  /** In front of the glass globe, rather than seen through it. */
  const front = (b: Body) => (b.note.core ? b.z > HORIZON - 0.05 : b.z > 0);

  /* ----- the view ----- */

  let q: Q = back?.q ?? qNorm(qMul(qAxis(1, 0, 0, 0.32), qAxis(0, 1, 0, -0.5)));
  let zoom = back?.zoom ?? 1;
  let zoomTo = zoom;
  let lift = 0; // the globe moves up while the card is open
  let spin = back ? 0 : 1.4; // turns per second around the upright axis; starts with a flourish
  let vx = 0;
  let vy = 0;
  let lastTouch = back ? performance.now() : -1e9;
  let focus: Body | null = null;
  let group: string | null = null;
  let flight: { from: Q; to: Q; t: number; length: number } | null = null;
  let hover: Body | null = null;
  let intro = 0;
  const introLength = back ? 0.45 : 1.7;
  let time = 0;

  /* ----- the look, by theme ----- */

  let dark = false;
  let sprites = new Map<string, Sprites>();
  let halo: HTMLCanvasElement | null = null;
  let backdrop: HTMLCanvasElement | null = null;
  let width = 0;
  let height = 0;
  let dpr = 1;

  const makeCanvas = (w: number, h: number) => {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  };

  const buildSprites = () => {
    sprites = new Map();
    const colours = new Map<string, RGB>();
    for (const g of model.groups) colours.set(g.name, g.rgb);
    for (const [name, c] of colours) {
      const glow = makeCanvas(128, 128);
      const g = glow.getContext('2d')!;
      const rg = g.createRadialGradient(64, 64, 0, 64, 64, 64);
      rg.addColorStop(0, rgba(c, dark ? 0.85 : 0.55));
      rg.addColorStop(0.18, rgba(c, dark ? 0.42 : 0.26));
      rg.addColorStop(0.45, rgba(c, dark ? 0.12 : 0.08));
      rg.addColorStop(1, rgba(c, 0));
      g.fillStyle = rg;
      g.fillRect(0, 0, 128, 128);

      // A small shaded marble: light from the top left.
      const ball = makeCanvas(64, 64);
      const b = ball.getContext('2d')!;
      const lit = mix(c, [255, 255, 255], dark ? 0.7 : 0.55);
      const deep = mix(c, dark ? [10, 10, 20] : [30, 30, 50], dark ? 0.35 : 0.22);
      const bg = b.createRadialGradient(24, 22, 2, 32, 32, 32);
      bg.addColorStop(0, rgba(lit, 1));
      bg.addColorStop(0.45, rgba(c, 1));
      bg.addColorStop(1, rgba(deep, 1));
      b.fillStyle = bg;
      b.beginPath();
      b.arc(32, 32, 31, 0, Math.PI * 2);
      b.fill();
      sprites.set(name, { glow, ball });
    }

    // The Halo ring, as the globe's atmosphere.
    halo = makeCanvas(512, 512);
    const h = halo.getContext('2d')!;
    const r0 = 170;
    if (typeof h.createConicGradient === 'function') {
      const cg = h.createConicGradient(0, 256, 256);
      SPECTRUM.forEach((c, i) => cg.addColorStop(i / 6, rgba(c, 1)));
      cg.addColorStop(1, rgba(SPECTRUM[0], 1));
      h.fillStyle = cg;
    } else {
      const lg = h.createLinearGradient(0, 0, 512, 512);
      SPECTRUM.forEach((c, i) => lg.addColorStop(i / 5, rgba(c, 1)));
      h.fillStyle = lg;
    }
    h.fillRect(0, 0, 512, 512);
    h.globalCompositeOperation = 'destination-in';
    const mask = h.createRadialGradient(256, 256, 0, 256, 256, 256);
    mask.addColorStop(0, 'rgba(0,0,0,0)');
    mask.addColorStop((r0 * 0.86) / 256, 'rgba(0,0,0,0)');
    mask.addColorStop((r0 * 0.99) / 256, `rgba(0,0,0,${dark ? 0.75 : 0.7})`);
    mask.addColorStop((r0 * 1.06) / 256, `rgba(0,0,0,${dark ? 0.3 : 0.32})`);
    mask.addColorStop((r0 * 1.3) / 256, 'rgba(0,0,0,0.06)');
    mask.addColorStop(1, 'rgba(0,0,0,0)');
    h.fillStyle = mask;
    h.fillRect(0, 0, 512, 512);
  };

  /** The background: a soft colour haze behind where the globe sits. Drawn once per size. */
  const buildBackdrop = () => {
    if (width === 0) return;
    backdrop = makeCanvas(width * dpr, height * dpr);
    const g = backdrop.getContext('2d')!;
    g.scale(dpr, dpr);
    g.fillStyle = dark ? '#0b0b0c' : '#ffffff';
    g.fillRect(0, 0, width, height);
    const cx = width / 2;
    const cy = height * 0.47;
    const R = baseRadius();
    const blobs: [number, number, RGB, number][] = [
      [-0.9, -0.7, SPECTRUM[0], 1.5],
      [1.0, -0.2, SPECTRUM[4], 1.7],
      [-0.2, 1.0, SPECTRUM[5], 1.6],
      [0.9, 0.9, SPECTRUM[3], 1.2],
    ];
    for (const [ox, oy, c, s] of blobs) {
      const x = cx + ox * R;
      const y = cy + oy * R;
      const rg = g.createRadialGradient(x, y, 0, x, y, R * s);
      rg.addColorStop(0, rgba(c, dark ? 0.13 : 0.1));
      rg.addColorStop(1, rgba(c, 0));
      g.fillStyle = rg;
      g.fillRect(0, 0, width, height);
    }
    // Edges fall away into the background colour.
    const vg = g.createRadialGradient(cx, cy, R * 1.2, cx, cy, Math.max(width, height) * 0.75);
    vg.addColorStop(0, dark ? 'rgba(11,11,12,0)' : 'rgba(255,255,255,0)');
    vg.addColorStop(1, dark ? 'rgba(11,11,12,0.85)' : 'rgba(255,255,255,0.7)');
    g.fillStyle = vg;
    g.fillRect(0, 0, width, height);
  };

  const readTheme = () => {
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(bg);
    dark = m ? parseInt(m[1], 16) + parseInt(m[2], 16) + parseInt(m[3], 16) < 300 : window.matchMedia('(prefers-color-scheme: dark)').matches;
    buildSprites();
    buildBackdrop();
  };

  /** The globe's radius on screen at zoom 1: about a third of the smaller side. */
  const baseRadius = () => (width < 640 ? Math.min(width * 0.4, height * 0.27) : Math.min(width, height * 0.9) * 0.3);

  /* ----- one frame ----- */

  const step = (dt: number) => {
    if (round < ROUNDS) relax(round === 0 ? 24 : 7);
    shapeArcs();
    intro = Math.min(1, intro + dt / introLength);
    time += dt;

    const now = performance.now();
    if (flight) {
      flight.t = Math.min(1, flight.t + dt / flight.length);
      q = qSlerp(flight.from, flight.to, ease(flight.t));
      if (flight.t >= 1) flight = null;
    } else if (!dragging) {
      if (Math.abs(vx) + Math.abs(vy) > 1) {
        turn(vx * dt, vy * dt);
        const fade = Math.exp(-dt * 3.4);
        vx *= fade;
        vy *= fade;
      }
      const idle = now - lastTouch > 3500 && !focus && !group && !reduced;
      const want = idle ? 0.09 : 0;
      spin += (want - spin) * (1 - Math.exp(-dt * (spin > want ? 1.6 : 0.8)));
      if (Math.abs(spin) > 1e-4) q = qNorm(qMul(qAxis(0, 1, 0, spin * dt), q));
    }
    zoom += (zoomTo - zoom) * (1 - Math.exp(-dt * 7));
    // With the card open, the globe centres in the space left between the title and the card.
    const liftTo = focus ? (64 + height - Math.min(250, height * 0.4)) / 2 - height * 0.47 : 0;
    lift += (liftTo - lift) * (1 - Math.exp(-dt * 6));

    // Emphasis: the note in focus and its neighbours stay lit, the rest step back.
    const near = focus ? neighbours.get(focus) : null;
    const k = 1 - Math.exp(-dt * 8);
    for (const b of bodies) {
      const target = focus ? (b === focus || near?.has(b) ? 1 : 0.12) : group !== null ? (b.note.group === group ? 1 : 0.12) : 1;
      b.em += (target - b.em) * k;
    }
    for (const arc of arcs) {
      const target = focus ? (arc.a === focus || arc.b === focus ? 1 : 0.06) : group !== null ? (arc.a.note.group === group || arc.b.note.group === group ? 0.9 : 0.06) : 1;
      arc.em += (target - arc.em) * k;
    }
  };

  const turn = (ax: number, ay: number) => {
    // ax, ay in pixels: dragging the front of the globe by that much.
    const R = baseRadius() * zoom;
    q = qNorm(qMul(qAxis(1, 0, 0, ay / R), qMul(qAxis(0, 1, 0, ax / R), q)));
  };

  const draw = () => {
    const m = qMatrix(q);
    const R = baseRadius() * zoom * (back ? 1 : 0.6 + 0.4 * ease(intro));
    const F = R * Math.sqrt(D * D - 1);
    const cx = width / 2;
    const cy = height * 0.47 + lift;
    const shown = smooth(0, 0.5, intro);

    const project = (x: number, y: number, z: number, out: { x: number; y: number; z: number; s: number }) => {
      const rx = m[0] * x + m[1] * y + m[2] * z;
      const ry = m[3] * x + m[4] * y + m[5] * z;
      const rz = m[6] * x + m[7] * y + m[8] * z;
      const s = F / Math.max(0.2, D - rz);
      out.x = cx + rx * s;
      out.y = cy - ry * s;
      out.z = rz;
      out.s = s;
      return out;
    };
    const pt = { x: 0, y: 0, z: 0, s: 0 };

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    if (backdrop) ctx.drawImage(backdrop, 0, 0, width, height);
    else ctx.clearRect(0, 0, width, height);
    const add = dark ? 'lighter' : 'source-over';

    // Far stars, turning a little with the globe so it feels deep.
    const slow = qMatrix(qSlerp([1, 0, 0, 0], q, 0.18));
    ctx.fillStyle = dark ? '#ffffff' : '#30303a';
    for (const s of stars) {
      const x = slow[0] * s.p[0] + slow[1] * s.p[1] + slow[2] * s.p[2];
      const y = slow[3] * s.p[0] + slow[4] * s.p[1] + slow[5] * s.p[2];
      const scale = Math.max(width, height) * 0.62;
      const tw = 0.5 + 0.5 * Math.sin(time * (0.6 + s.seed) + s.seed * 40);
      ctx.globalAlpha = shown * (dark ? 0.12 + 0.3 * tw : 0.05 + 0.08 * tw) * s.size;
      ctx.fillRect(width / 2 + x * scale, height * 0.47 + y * scale, s.size * 1.3, s.size * 1.3);
    }

    // The ring of colour around the globe.
    if (halo) {
      ctx.save();
      ctx.globalCompositeOperation = add;
      ctx.globalAlpha = shown * (dark ? 0.62 : 0.85);
      ctx.translate(cx, cy);
      ctx.rotate(reduced ? 0 : time * 0.18);
      const size = (512 * R) / 170;
      ctx.drawImage(halo, -size / 2, -size / 2, size, size);
      ctx.restore();
    }
    if (!dark) {
      // A soft shadow below, so the globe floats.
      ctx.save();
      ctx.translate(cx, cy + R * 1.2);
      ctx.scale(1, 0.2);
      const sg = ctx.createRadialGradient(0, 0, 0, 0, 0, R);
      sg.addColorStop(0, `rgba(30,30,60,${0.13 * shown})`);
      sg.addColorStop(1, 'rgba(30,30,60,0)');
      ctx.fillStyle = sg;
      ctx.fillRect(-R, -R, R * 2, R * 2);
      ctx.restore();
    }

    // Work out where every note is on screen.
    for (const b of bodies) {
      project(b.p[0], b.p[1], b.p[2], pt);
      b.sx = pt.x;
      b.sy = pt.y;
      b.z = b.note.core ? pt.z : pt.z / Math.hypot(b.p[0], b.p[1], b.p[2]);
      b.sr = Math.max(b.note.core ? 2.2 : 1.6, b.size * pt.s);
      b.vis = b.note.core ? 0.16 + 0.84 * smooth(HORIZON - 0.3, HORIZON + 0.08, pt.z) : 1;
    }
    const drawArcs = (frontPass: boolean) => {
      if (arcs.length === 0) return;
      const reveal = back ? 1 : smooth(0.25, 0.85, intro);
      ctx.lineCap = 'round';
      const segs = Math.max(1, Math.round(SEGMENTS * reveal));
      for (const arc of arcs) {
        const a = arc.em * shown;
        if (a < 0.01) continue;
        const ca = arc.a.rgb;
        const cb = arc.b.rgb;
        if (arc.alike) {
          // Alike in meaning: a light dotted thread that slowly runs.
          ctx.setLineDash([1.5, 5]);
          ctx.lineDashOffset = reduced ? 0 : -time * 9;
          ctx.lineWidth = 1.1;
          ctx.beginPath();
          let open = false;
          let count = 0;
          for (let s = 0; s <= segs; s += 1) {
            project(arc.pts[s * 3], arc.pts[s * 3 + 1], arc.pts[s * 3 + 2], pt);
            const isFront = pt.z > HORIZON - 0.08;
            if (isFront !== frontPass) {
              open = false;
              continue;
            }
            count += 1;
            if (!open) ctx.moveTo(pt.x, pt.y);
            else ctx.lineTo(pt.x, pt.y);
            open = true;
          }
          if (count > 1) {
            const c = mix(ca, cb, 0.5);
            const lit = dark ? mix(c, [255, 255, 255], 0.25) : mix(c, [40, 40, 60], 0.2);
            ctx.strokeStyle = rgba(lit, a * (frontPass ? 0.7 : 0.22) * (0.6 + 0.4 * arc.score));
            ctx.stroke();
          }
          ctx.setLineDash([]);
          continue;
        }
        // Linked: a glowing thread that changes colour from one folder to the other.
        let px = 0;
        let py = 0;
        for (let s = 0; s <= segs; s += 1) {
          project(arc.pts[s * 3], arc.pts[s * 3 + 1], arc.pts[s * 3 + 2], pt);
          if (s > 0) {
            const isFront = pt.z > HORIZON - 0.08;
            if (isFront === frontPass) {
              const t = s / SEGMENTS;
              const c = mix(ca, cb, t);
              const depth = frontPass ? 1 : 0.35;
              ctx.strokeStyle = rgba(c, a * depth * (dark ? 0.16 : 0.12));
              ctx.lineWidth = 5;
              ctx.beginPath();
              ctx.moveTo(px, py);
              ctx.lineTo(pt.x, pt.y);
              ctx.stroke();
              ctx.strokeStyle = rgba(dark ? mix(c, [255, 255, 255], 0.2) : c, a * depth * (dark ? 0.85 : 0.75));
              ctx.lineWidth = 1.4;
              ctx.stroke();
            }
          }
          px = pt.x;
          py = pt.y;
        }
      }
    };

    const drawSparks = (frontPass: boolean) => {
      if (reduced || intro < 0.6) return;
      ctx.globalCompositeOperation = add;
      for (const arc of arcs) {
        if (arc.alike) continue;
        const a = arc.em * smooth(0.6, 1, intro);
        if (a < 0.05) continue;
        const lit = focus && (arc.a === focus || arc.b === focus);
        const count = lit ? 3 : 2;
        for (let i = 0; i < count; i += 1) {
          let t = (time * (lit ? 0.32 : 0.2) + arc.seed + i / count) % 1;
          if (i % 2 === 1) t = 1 - t; // they run both ways
          const f = t * SEGMENTS;
          const s = Math.min(SEGMENTS - 1, Math.floor(f));
          const w = f - s;
          const x = arc.pts[s * 3] + (arc.pts[s * 3 + 3] - arc.pts[s * 3]) * w;
          const y = arc.pts[s * 3 + 1] + (arc.pts[s * 3 + 4] - arc.pts[s * 3 + 1]) * w;
          const z = arc.pts[s * 3 + 2] + (arc.pts[s * 3 + 5] - arc.pts[s * 3 + 2]) * w;
          project(x, y, z, pt);
          if (pt.z > HORIZON - 0.08 !== frontPass) continue;
          const sprite = sprites.get((t < 0.5 ? arc.a : arc.b).note.group);
          if (!sprite) continue;
          const fadeEnds = Math.sin(Math.PI * t);
          const size = Math.max(10, pt.s * 0.07);
          ctx.globalAlpha = a * fadeEnds * (frontPass ? 1 : 0.35);
          ctx.drawImage(sprite.glow, pt.x - size / 2, pt.y - size / 2, size, size);
          if (dark) ctx.drawImage(sprite.glow, pt.x - size / 6, pt.y - size / 6, size / 3, size / 3);
        }
      }
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
    };

    const drawBodies = (list: Body[]) => {
      for (const b of list) {
        const sprite = sprites.get(b.note.group);
        if (!sprite) continue;
        const dustFade = b.note.core ? shown : smooth(0.35, 0.9, intro);
        const twinkle = b.note.core ? 1 : 0.55 + 0.45 * Math.sin(time * (0.9 + b.seed) + b.seed * 30);
        const a = b.vis * b.em * dustFade * (b.note.core ? 1 : 0.95) * (reduced ? 1 : twinkle);
        if (a < 0.01) continue;
        const r = b.sr * (b === hover || b === focus ? 1.25 : 1);
        ctx.globalCompositeOperation = add;
        ctx.globalAlpha = a * 0.9;
        const g = r * (b.note.core ? 5.5 : 9);
        ctx.drawImage(sprite.glow, b.sx - g / 2, b.sy - g / 2, g, g);
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = a;
        ctx.drawImage(sprite.ball, b.sx - r, b.sy - r, r * 2, r * 2);
      }
      ctx.globalAlpha = 1;
    };

    const behind = bodies.filter((b) => !front(b)).sort((a, b) => a.z - b.z);
    const ahead = bodies.filter(front).sort((a, b) => a.z - b.z);

    // Behind the glass first …
    drawArcs(false);
    drawSparks(false);
    drawBodies(behind);

    // … then the glass globe …
    // One colour, only its opacity changes: mixing two colours in a gradient turns the middle grey.
    ctx.globalAlpha = shown;
    const glass = ctx.createRadialGradient(cx, cy, 0, cx, cy, R);
    const tint = dark ? '12,12,18' : '250,250,253';
    glass.addColorStop(0, `rgba(${tint},${dark ? 0.42 : 0.58})`);
    glass.addColorStop(0.75, `rgba(${tint},${dark ? 0.56 : 0.7})`);
    glass.addColorStop(1, `rgba(${tint},${dark ? 0.78 : 0.86})`);
    ctx.fillStyle = glass;
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.fill();
    // Light catching the glass at the top left.
    const shine = ctx.createRadialGradient(cx - R * 0.38, cy - R * 0.45, 0, cx - R * 0.38, cy - R * 0.45, R * 0.75);
    shine.addColorStop(0, `rgba(255,255,255,${dark ? 0.07 : 0.55})`);
    shine.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = shine;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = dark ? 'rgba(255,255,255,0.1)' : 'rgba(20,20,40,0.07)';
    ctx.stroke();

    // A fine mesh of dots on the globe's surface.
    ctx.fillStyle = dark ? '#ffffff' : '#1a1a28';
    for (const p of mesh) {
      project(p[0], p[1], p[2], pt);
      if (pt.z < HORIZON) continue;
      const face = (pt.z - HORIZON) / (1 - HORIZON);
      ctx.globalAlpha = shown * (dark ? 0.13 : 0.11) * (0.25 + 0.75 * face);
      const s = 0.6 + 0.9 * face;
      ctx.fillRect(pt.x - s / 2, pt.y - s / 2, s, s);
    }
    ctx.globalAlpha = 1;

    // … then everything in front of it.
    drawArcs(true);
    drawSparks(true);
    drawBodies(ahead);

    // The note in focus wears the Halo ring.
    if (focus && focus.vis > 0.5) {
      const r = focus.sr * 1.25 + 6;
      ctx.save();
      ctx.globalAlpha = focus.em;
      if (typeof ctx.createConicGradient === 'function') {
        const cg = ctx.createConicGradient(reduced ? 0 : time * 1.4, focus.sx, focus.sy);
        SPECTRUM.forEach((c, i) => cg.addColorStop(i / 6, rgba(c, 1)));
        cg.addColorStop(1, rgba(SPECTRUM[0], 1));
        ctx.strokeStyle = cg;
      } else ctx.strokeStyle = rgba(focus.rgb, 1);
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.arc(focus.sx, focus.sy, r, 0, Math.PI * 2);
      ctx.stroke();
      if (!reduced) {
        const phase = (time * 0.7) % 1;
        ctx.globalAlpha = (1 - phase) * 0.45;
        ctx.strokeStyle = rgba(focus.rgb, 1);
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(focus.sx, focus.sy, r + phase * 26, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    }

    drawLabels();
  };

  /* ----- names ----- */

  const widths = new Map<string, number>();
  const short = (t: string, max: number) => (t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t);

  const drawLabels = () => {
    const size = width < 640 ? 11.5 : 12.5;
    ctx.font = `600 ${size}px ${LABEL_FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.lineJoin = 'round';
    const placed: [number, number, number, number][] = [];
    const fits = (x0: number, y0: number, x1: number, y1: number) => placed.every((p) => x1 < p[0] || x0 > p[2] || y1 < p[1] || y0 > p[3]);
    const measure = (text: string) => {
      let w = widths.get(text);
      if (w === undefined) {
        w = ctx.measureText(text).width;
        widths.set(text, w);
      }
      return w;
    };
    const near = focus ? neighbours.get(focus) : null;
    const special = (b: Body) => b === focus || b === hover;
    // A name near the edge moves in so it can be read whole.
    const edgeSafe = (x: number, w: number) => (w + 16 < width ? Math.min(width - w / 2 - 8, Math.max(w / 2 + 8, x)) : x);

    // The one in focus or under the pointer: a pill with the whole name.
    const pills = [focus, hover].filter((b, i, list): b is Body => !!b && list.indexOf(b) === i && b.vis > 0.4);
    for (const b of pills) {
      ctx.font = `600 ${size + 1}px ${LABEL_FONT}`;
      const text = short(b.note.title, 48);
      const w = ctx.measureText(text).width;
      const x = Math.min(width - w / 2 - 14, Math.max(w / 2 + 14, b.sx));
      const y = b.sy + b.sr * 1.25 + 12;
      ctx.globalAlpha = Math.min(1, b.em * 1.2);
      ctx.fillStyle = dark ? 'rgba(28,28,32,0.92)' : 'rgba(255,255,255,0.95)';
      ctx.shadowColor = dark ? 'rgba(0,0,0,0.5)' : 'rgba(20,20,40,0.18)';
      ctx.shadowBlur = 14;
      ctx.shadowOffsetY = 3;
      ctx.beginPath();
      ctx.roundRect(x - w / 2 - 11, y - 5, w + 22, size + 12, (size + 12) / 2);
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.fillStyle = dark ? '#f4f4f5' : '#0d0d0d';
      ctx.fillText(text, x, y + 1);
      placed.push([x - w / 2 - 12, y - 6, x + w / 2 + 12, y + size + 8]);
    }
    ctx.font = `600 ${size}px ${LABEL_FONT}`;

    // The rest: busier and nearer notes first; a name that would cover another waits its turn.
    const candidates = bodies
      .filter((b) => !special(b) && front(b) && (b.note.core || zoom > 1.6 || near?.has(b) || (group !== null && b.note.group === group)))
      .sort((a, b) => Number(near?.has(b) ?? 0) - Number(near?.has(a) ?? 0) || Number(b.note.core) - Number(a.note.core) || b.note.linked.length - a.note.linked.length || b.z - a.z);
    const want = new Set<Body>();
    for (const b of candidates) {
      if (b.em < 0.5 || b.vis < 0.75) continue;
      const text = short(b.note.title, 26);
      const w = measure(text);
      const x = edgeSafe(b.sx, w);
      const y = b.sy + b.sr + 5;
      const box: [number, number, number, number] = [x - w / 2 - 4, y - 2, x + w / 2 + 4, y + size + 3];
      if (box[2] < 0 || box[0] > width || box[3] < 0 || box[1] > height) continue;
      if (!fits(...box)) continue;
      placed.push(box);
      want.add(b);
    }
    const k = 0.16;
    for (const b of bodies) {
      b.label += ((want.has(b) ? 1 : 0) - b.label) * k;
      if (b.label < 0.02 || special(b)) continue;
      const text = short(b.note.title, 26);
      const a = b.label * Math.min(1, b.em * 1.1) * b.vis * smooth(0.55, 1, intro);
      ctx.globalAlpha = a;
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = dark ? 'rgba(11,11,12,0.75)' : 'rgba(255,255,255,0.85)';
      const x = edgeSafe(b.sx, measure(text));
      ctx.strokeText(text, x, b.sy + b.sr + 5);
      ctx.fillStyle = dark ? 'rgba(244,244,245,0.86)' : 'rgba(13,13,13,0.74)';
      ctx.fillText(text, x, b.sy + b.sr + 5);
    }
    ctx.globalAlpha = 1;
  };

  /* ----- focus ----- */

  const flyTo = (dir: V3, length = 0.95) => {
    const m = qMatrix(q);
    const now: V3 = unit([m[0] * dir[0] + m[1] * dir[1] + m[2] * dir[2], m[3] * dir[0] + m[4] * dir[1] + m[5] * dir[2], m[6] * dir[0] + m[7] * dir[1] + m[8] * dir[2]]);
    // Bring it to the front, a little above the middle.
    const to = qNorm(qMul(qFromTo(now, unit([0, 0.08, 1])), q));
    flight = { from: q, to, t: 0, length: reduced ? 0.01 : length };
    vx = 0;
    vy = 0;
    spin = 0;
  };

  const setFocus = (b: Body | null, tell = true) => {
    if (b === focus) return;
    focus = b;
    if (b) {
      group = null;
      flyTo(unit(b.p));
      zoomTo = Math.max(zoomTo, height < 700 ? 1.05 : 1.15);
    } else {
      zoomTo = Math.min(zoomTo, 1);
    }
    if (tell) options.onFocus(b ? b.note.id : null);
  };

  const setGroup = (name: string | null, tell = true) => {
    if (name === group) return;
    group = name;
    if (name !== null) {
      if (focus) setFocus(null);
      const members = bodies.filter((b) => b.note.group === name);
      const sum: V3 = [0, 0, 0];
      for (const b of members.some((m) => m.note.core) ? members.filter((m) => m.note.core) : members) {
        sum[0] += b.p[0];
        sum[1] += b.p[1];
        sum[2] += b.p[2];
      }
      if (Math.hypot(...sum) > 1e-6) flyTo(unit(sum), 1.1);
    }
    lastTouch = performance.now();
    if (tell) options.onGroup(name);
  };

  /* ----- touch, mouse and keys ----- */

  const pointers = new Map<number, { x: number; y: number }>();
  let dragging = false;
  let moved = 0;
  let pinch = 0;
  let pinched = false;
  let lastMove = 0;
  let touchedOnce = false;

  const local = (e: PointerEvent | WheelEvent) => {
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const bodyAt = (x: number, y: number) => {
    let best: Body | null = null;
    let bestScore = Infinity;
    for (const b of bodies) {
      if (b.vis * b.em < 0.08) continue;
      const d = Math.hypot(b.sx - x, b.sy - y);
      const reach = Math.max(b.sr * 1.3 + 8, 20);
      if (d > reach) continue;
      // Prefer what is in front of the glass, then what is closest to the finger.
      const score = d - (front(b) ? 1000 : 0) - b.z * 4;
      if (score < bestScore) {
        best = b;
        bestScore = score;
      }
    }
    return best;
  };

  const touch = () => {
    lastTouch = performance.now();
    if (!touchedOnce) {
      touchedOnce = true;
      options.onTouch();
    }
  };

  const onDown = (e: PointerEvent) => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, local(e));
    touch();
    if (pointers.size === 1) {
      moved = 0;
      pinched = false;
      dragging = false;
      vx = 0;
      vy = 0;
      lastMove = performance.now();
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = Math.hypot(a.x - b.x, a.y - b.y);
      pinched = true;
    }
  };
  const onMove = (e: PointerEvent) => {
    const p = local(e);
    const prev = pointers.get(e.pointerId);
    if (!prev) {
      if (e.pointerType === 'mouse') {
        const found = bodyAt(p.x, p.y);
        if (found !== hover) {
          hover = found;
          canvas.style.cursor = found ? 'pointer' : 'grab';
        }
      }
      return;
    }
    pointers.set(e.pointerId, p);
    touch();
    if (pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinch > 0) {
        zoom = Math.min(3.2, Math.max(0.55, (zoom * dist) / pinch));
        zoomTo = zoom;
      }
      pinch = dist;
      return;
    }
    const dx = p.x - prev.x;
    const dy = p.y - prev.y;
    moved += Math.abs(dx) + Math.abs(dy);
    if (moved > 6 && !pinched) {
      if (!dragging) {
        dragging = true;
        flight = null;
        spin = 0;
        canvas.style.cursor = 'grabbing';
      }
      turn(dx, dy);
      const now = performance.now();
      const dt = Math.max(1, now - lastMove) / 1000;
      lastMove = now;
      vx = vx * 0.6 + (dx / dt) * 0.4;
      vy = vy * 0.6 + (dy / dt) * 0.4;
    }
  };
  const onUp = (e: PointerEvent) => {
    const p = local(e);
    const was = pointers.has(e.pointerId);
    pointers.delete(e.pointerId);
    if (pointers.size > 0) return;
    pinch = 0;
    canvas.style.cursor = hover ? 'pointer' : 'grab';
    if (!was) return;
    if (dragging) {
      dragging = false;
      if (performance.now() - lastMove > 80) {
        vx = 0;
        vy = 0;
      }
      return;
    }
    if (pinched || e.type === 'pointercancel') return;
    const hit = bodyAt(p.x, p.y);
    if (hit) {
      if (hit === focus) options.onOpen(hit.note.id);
      else setFocus(hit);
    } else if (focus) setFocus(null);
    else if (group !== null) setGroup(null);
  };
  const onLeave = () => {
    if (hover && pointers.size === 0) {
      hover = null;
      canvas.style.cursor = 'grab';
    }
  };
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    touch();
    zoom = Math.min(3.2, Math.max(0.55, zoom * Math.exp(-e.deltaY * 0.0015)));
    zoomTo = zoom;
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && (focus || group !== null)) {
      e.preventDefault();
      if (focus) setFocus(null);
      else setGroup(null);
    }
  };

  /* ----- size and loop ----- */

  const resize = () => {
    const rect = canvas.getBoundingClientRect();
    dpr = Math.min(2, window.devicePixelRatio || 1);
    width = rect.width;
    height = rect.height;
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    buildBackdrop();
  };

  let raf = 0;
  let last = 0;
  let lastDraw = 0;
  const frame = (now: number) => {
    raf = requestAnimationFrame(frame);
    // Sixty frames a second is plenty, also on screens that could do more.
    if (now - lastDraw < 15) return;
    const dt = last ? Math.min(0.1, (now - last) / 1000) : 1 / 60;
    last = now;
    lastDraw = now;
    if (width === 0) return;
    step(dt);
    draw();
  };
  const start = () => {
    if (!raf && !document.hidden) {
      last = 0;
      raf = requestAnimationFrame(frame);
    }
  };
  const stop = () => {
    cancelAnimationFrame(raf);
    raf = 0;
  };
  const onVisibility = () => (document.hidden ? stop() : start());

  readTheme();
  resize();
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  const scheme = window.matchMedia('(prefers-color-scheme: dark)');
  const onScheme = () => requestAnimationFrame(readTheme);
  scheme.addEventListener('change', onScheme);
  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerup', onUp);
  canvas.addEventListener('pointercancel', onUp);
  canvas.addEventListener('pointerleave', onLeave);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  window.addEventListener('keydown', onKey);
  document.addEventListener('visibilitychange', onVisibility);

  if (back?.focus) {
    const b = byId.get(back.focus);
    if (b) {
      focus = b;
      zoomTo = zoom;
      relax(60);
      options.onFocus(b.note.id);
    }
  }
  start();

  return {
    focus(id) {
      touch();
      setFocus(id ? byId.get(id) || null : null, false);
    },
    showGroup(name) {
      touch();
      setGroup(name, false);
    },
    destroy() {
      kept = { q, zoom: zoomTo, focus: focus ? focus.note.id : null };
      stop();
      observer.disconnect();
      scheme.removeEventListener('change', onScheme);
      canvas.removeEventListener('pointerdown', onDown);
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerup', onUp);
      canvas.removeEventListener('pointercancel', onUp);
      canvas.removeEventListener('pointerleave', onLeave);
      canvas.removeEventListener('wheel', onWheel);
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('visibilitychange', onVisibility);
    },
  };
}
