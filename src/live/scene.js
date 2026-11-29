// What the robot's camera sees: a top-down 8-bit grayscale frame of the whole world,
// drawn exactly as FRAME and SCENE in protocol.js describe. Pure JS, runs in node
// and the browser. remote/scene.py is its numpy twin (same spec, its own rng).
//
// The static layer (floor noise, grid, distractors) depends only on the seed, so it
// is built once per seed and cached. Each frame only adds the target's shadow, the
// target ball and fresh pixel noise.

import { FRAME, SCENE } from './protocol.js';
import { streamFor, deriveSeed } from '../sim/rng.js';

const W = FRAME.width;
const H = FRAME.height;
const PX = FRAME.pxPerM;
const W_M = W / PX; // 20 m
const H_M = H / PX; // 12 m

const cache = new Map(); // seed -> { layout, base: Float32Array }
const CACHE_MAX = 4;

/**
 * Distractor positions for a seed (meters). reach = radius of a circle that holds it.
 * @returns {{seed:number, distractors:{kind:'square'|'pale', x:number, y:number, size:number, reach:number}[]}}
 */
export function sceneLayout(seed = 1) {
  const { layout } = staticFor(seed);
  return { seed: layout.seed, distractors: layout.distractors.map((d) => ({ ...d })) };
}

/**
 * Render one camera frame.
 * @param {{seed?:number, t?:number, x:number, y:number, noise?:boolean, highlight?:boolean,
 *          extras?:{kind:'ball'|'square', x:number, y:number}[]|null}} opts
 *   x, y: the target's true position in meters at the capture instant.
 *   t: capture time in ms; together with the seed it picks this frame's pixel noise,
 *   so the same (seed, t, x, y) always gives the same pixels.
 *   highlight (default true): false draws every dark ball without its specular spot.
 *   extras (default none): moving objects drawn over the static scene, before the target
 *   (stress tests, scripts/perception-bench.mjs): 'ball' = a twin of the target (same
 *   shading and shadow), 'square' = a dark square like the static ones. A 'ball' may carry
 *   a style: bodyGray / rimGray (another shade), stripes (n lighter bands, stripeGray, 75 by
 *   default: still darker than the local detector's threshold, so to it a ball is a ball),
 *   ringGray (a light ring from ringFrom x radius, 0.72, to the edge), haloGray (a light
 *   ring just OUTSIDE the ball, out to haloTo x radius, 1.25: the dark disc the local detector
 *   sees is the target's own, so only something that sees the ring can tell them apart).
 *   targetStyle (default none): the same style for the target itself.
 * @returns {{width:number, height:number, data:Uint8Array}} row-major gray, 0 = black
 */
export function renderFrame({ seed = 1, t = 0, x, y, noise = true, highlight = true, extras = null, targetStyle = null } = {}) {
  const { base } = staticFor(seed);
  const img = new Float32Array(base); // copy
  const tg = SCENE.target;
  const hl = highlight ? tg.highlightGray : null;
  for (const e of extras ?? []) {
    if (!Number.isFinite(e?.x) || !Number.isFinite(e?.y)) continue;
    if (e.kind === 'square') drawSquare(img, e.x, e.y, SCENE.distractors.squares.sideM, SCENE.distractors.squares.gray);
    else { drawShadow(img, e.x, e.y); drawBall(img, e.x, e.y, tg.radiusM, e.bodyGray ?? tg.bodyGray, e.rimGray ?? tg.rimGray, hl, e); }
  }
  if (Number.isFinite(x) && Number.isFinite(y)) {
    drawShadow(img, x, y);
    const st = targetStyle ?? {};
    drawBall(img, x, y, tg.radiusM, st.bodyGray ?? tg.bodyGray, st.rimGray ?? tg.rimGray, hl, targetStyle);
  }
  // Writing through a clamped view rounds and clamps to 0..255 natively.
  const out = new Uint8ClampedArray(W * H);
  const data = new Uint8Array(out.buffer);
  if (noise && SCENE.pixelNoiseSd > 0) {
    // Approximately gaussian: the sum of the four bytes of one 32-bit draw
    // (Irwin-Hall, n = 4), scaled to pixelNoiseSd. One rng call per pixel.
    // The stream is mulberry32 (as in rng.js) seeded from deriveSeed(seed, 'scene:noise:<t>'),
    // inlined here because it runs 245 760 times per frame.
    let st = deriveSeed(seed >>> 0, `scene:noise:${Math.round(t)}`) || 0x9e3779b9;
    const k = SCENE.pixelNoiseSd / Math.sqrt((4 * (256 * 256 - 1)) / 12);
    for (let i = 0; i < data.length; i++) {
      st = (st + 0x6d2b79f5) | 0;
      let u = st;
      u = Math.imul(u ^ (u >>> 15), u | 1);
      u ^= u + Math.imul(u ^ (u >>> 7), u | 61);
      u = (u ^ (u >>> 14)) >>> 0;
      const s = (u & 255) + ((u >>> 8) & 255) + ((u >>> 16) & 255) + (u >>> 24) - 510;
      out[i] = img[i] + s * k;
    }
  } else {
    out.set(img);
  }
  return { width: W, height: H, data };
}

/**
 * A moving camera's frame: a widthPx x heightPx window of the world (same pxPerM, top-down)
 * whose top-left corner is at world `origin` (meters, any real number), its axes turned by
 * origin.heading (radians, default 0): frame pixel (u, v) sees world pixel origin + R(heading) (u, v). The
 * world image is drawn without noise, resampled at the window's sub-pixel offset (bilinear),
 * and then gets this frame's own pixel noise. Outside the world: a plain wall (outsideGray).
 * Same (seed, t, x, y, origin) -> same pixels.
 * @param {object} opts  as renderFrame, plus:
 * @param {{x:number, y:number, heading?:number}} opts.origin  world position of the frame's top-left corner, meters, and its heading
 * @param {number} [opts.widthPx=320]
 * @param {number} [opts.heightPx=192]
 * @returns {{width:number, height:number, data:Uint8Array, pxPerM:number, origin:{x:number,y:number}}}
 */
export function renderCameraFrame({ origin, widthPx = 320, heightPx = 192, noise = true, outsideGray = 150, ...rest }) {
  const full = renderFrame({ ...rest, noise: false });
  const src = full.data;
  const out = new Uint8ClampedArray(widthPx * heightPx);
  const ox = origin.x * PX, oy = origin.y * PX;
  const ix = Math.floor(ox), iy = Math.floor(oy), fx = ox - ix, fy = oy - iy;
  const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
  const px = (x, y) => (x >= 0 && x < W && y >= 0 && y < H ? src[y * W + x] : outsideGray);
  const hd = origin.heading || 0;
  if (hd !== 0) {
    // A turned camera: frame pixel centre (u + 0.5, v + 0.5) sees world point
    // origin + R(heading) (u + 0.5, v + 0.5); pixel indices are centres minus 0.5.
    const c = Math.cos(hd), sn = Math.sin(hd);
    for (let v = 0; v < heightPx; v++) {
      for (let u = 0; u < widthPx; u++) {
        const X = ox + c * (u + 0.5) - sn * (v + 0.5) - 0.5, Y = oy + sn * (u + 0.5) + c * (v + 0.5) - 0.5;
        const x = Math.floor(X), y = Math.floor(Y), ax = X - x, ay = Y - y;
        out[v * widthPx + u] = (1 - ax) * (1 - ay) * px(x, y) + ax * (1 - ay) * px(x + 1, y)
          + (1 - ax) * ay * px(x, y + 1) + ax * ay * px(x + 1, y + 1);
      }
    }
  } else for (let v = 0; v < heightPx; v++) {
    const y = iy + v;
    const inY = y >= 0 && y + 1 < H;
    for (let u = 0; u < widthPx; u++) {
      const x = ix + u;
      let g;
      if (inY && x >= 0 && x + 1 < W) {
        const i = y * W + x;
        g = w00 * src[i] + w10 * src[i + 1] + w01 * src[i + W] + w11 * src[i + W + 1];
      } else {
        g = w00 * px(x, y) + w10 * px(x + 1, y) + w01 * px(x, y + 1) + w11 * px(x + 1, y + 1);
      }
      out[v * widthPx + u] = g;
    }
  }
  if (noise && SCENE.pixelNoiseSd > 0) {
    // Same generator as renderFrame, its own stream per (t, origin).
    const seed = rest.seed ?? 1;
    let st = deriveSeed(seed >>> 0, `camera:noise:${Math.round(rest.t ?? 0)}:${Math.round(ox)}:${Math.round(oy)}`) || 0x9e3779b9;
    const k = SCENE.pixelNoiseSd / Math.sqrt((4 * (256 * 256 - 1)) / 12);
    for (let i = 0; i < out.length; i++) {
      st = (st + 0x6d2b79f5) | 0;
      let u = st;
      u = Math.imul(u ^ (u >>> 15), u | 1);
      u ^= u + Math.imul(u ^ (u >>> 7), u | 61);
      u = (u ^ (u >>> 14)) >>> 0;
      const s = (u & 255) + ((u >>> 8) & 255) + ((u >>> 16) & 255) + (u >>> 24) - 510;
      out[i] = out[i] + s * k;
    }
  }
  return { width: widthPx, height: heightPx, data: new Uint8Array(out.buffer), pxPerM: PX, origin: { ...origin } };
}

// ---------------------------------------------------------------- static layer

function staticFor(seed) {
  const key = seed >>> 0;
  let hit = cache.get(key);
  if (hit) return hit;
  const rng = streamFor(key, 'scene');
  const base = buildFloor(rng);
  const distractors = place(rng);
  const d = SCENE.distractors;
  for (const o of distractors) {
    if (o.kind === 'square') drawSquare(base, o.x, o.y, o.size, d.squares.gray);
    else drawBall(base, o.x, o.y, o.size, d.paleBalls.bodyGray, d.paleBalls.rimGray, d.paleBalls.highlightGray);
  }
  hit = { layout: { seed: key, distractors }, base };
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, hit);
  return hit;
}

function buildFloor(rng) {
  const f = SCENE.floor;
  const cell = f.noiseScaleM;
  const nx = Math.ceil(W_M / cell) + 2;
  const ny = Math.ceil(H_M / cell) + 2;
  const lat = new Float32Array(nx * ny);
  for (let i = 0; i < lat.length; i++) lat[i] = rng.next() * 2 - 1;
  const img = new Float32Array(W * H);
  for (let py = 0; py < H; py++) {
    const gy = (py + 0.5) / PX / cell;
    const iy = Math.floor(gy);
    const fy = gy - iy;
    const sy = fy * fy * (3 - 2 * fy);
    for (let px = 0; px < W; px++) {
      const gx = (px + 0.5) / PX / cell;
      const ix = Math.floor(gx);
      const fx = gx - ix;
      const sx = fx * fx * (3 - 2 * fx);
      const a = lat[iy * nx + ix], b = lat[iy * nx + ix + 1];
      const c = lat[(iy + 1) * nx + ix], d = lat[(iy + 1) * nx + ix + 1];
      const top = a + (b - a) * sx;
      const bot = c + (d - c) * sx;
      img[py * W + px] = f.base + f.noiseAmp * (top + (bot - top) * sy);
    }
  }
  const step = Math.round(f.gridEveryM * PX);
  for (let py = 0; py < H; py++) {
    for (let px = 0; px < W; px++) {
      if (px % step === 0 || py % step === 0) img[py * W + px] = f.gridGray;
    }
  }
  return img;
}

function place(rng) {
  const d = SCENE.distractors;
  const margin = d.marginM;
  const want = [
    ...Array.from({ length: d.squares.count }, () => ['square', d.squares.sideM]),
    ...Array.from({ length: d.paleBalls.count }, () => ['pale', d.paleBalls.radiusM]),
  ];
  const placed = [];
  for (const [kind, size] of want) {
    const reach = kind === 'square' ? size * Math.SQRT1_2 : size;
    let ok = false;
    for (let tries = 0; tries < 10000 && !ok; tries++) {
      const x = margin + reach + rng.next() * (W_M - 2 * (margin + reach));
      const y = margin + reach + rng.next() * (H_M - 2 * (margin + reach));
      if (placed.every((p) => Math.hypot(x - p.x, y - p.y) - reach - p.reach >= margin)) {
        placed.push({ kind, x, y, size, reach });
        ok = true;
      }
    }
    if (!ok) throw new Error('scene: could not place distractors');
  }
  return placed;
}

// ---------------------------------------------------------------- primitives

/** Box of pixel indices around a centre (pixels) with a radius (pixels), clipped. */
function box(cx, cy, r) {
  return {
    x0: Math.max(0, Math.floor(cx - r - 2)), x1: Math.min(W, Math.floor(cx + r + 3)),
    y0: Math.max(0, Math.floor(cy - r - 2)), y1: Math.min(H, Math.floor(cy + r + 3)),
  };
}

const cover = (dist, r) => Math.min(1, Math.max(0, r - dist + 0.5)); // 1 px anti-aliased edge

/** Dark-to-rim shading toward the bottom-right plus a specular spot (SCENE.target). */
function drawBall(img, xm, ym, rm, body, rim, highlight, style = null) {
  const stripes = style?.stripes ?? 0, stripeGray = style?.stripeGray ?? 75;
  const ringGray = style?.ringGray ?? null, ringFrom = style?.ringFrom ?? 0.72;
  const cx = xm * PX, cy = ym * PX, r = rm * PX;
  if (style?.haloGray != null) {
    const R = (style.haloTo ?? 1.25) * r, b = box(cx, cy, R);
    for (let py = b.y0; py < b.y1; py++) {
      for (let px = b.x0; px < b.x1; px++) {
        const cov = cover(Math.hypot(px + 0.5 - cx, py + 0.5 - cy), R);
        if (cov > 0) { const i = py * W + px; img[i] += (style.haloGray - img[i]) * cov; }
      }
    }
  }
  const hx = cx - 0.35 * r, hy = cy - 0.35 * r, hr = 0.25 * r;
  const { x0, x1, y0, y1 } = box(cx, cy, r);
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      const dx = px + 0.5 - cx, dy = py + 0.5 - cy;
      const d = Math.hypot(dx, dy);
      const cov = cover(d, r);
      if (cov <= 0) continue;
      const along = (dx + dy) / (Math.SQRT2 * r);
      const tt = Math.min(1, Math.max(0, 0.5 * Math.min(d / r, 1) + 0.5 * along));
      let shade = body + (rim - body) * tt;
      // Bands across the ball (style.stripes): every other band is lifted to stripeGray.
      if (stripes > 0 && Math.floor(((dy + r) / (2 * r)) * (2 * stripes)) % 2 === 1) shade = Math.max(shade, stripeGray);
      // A light ring at the edge (style.ringGray): the detector sees a smaller dark disc.
      if (ringGray != null && d > ringFrom * r) shade = ringGray;
      if (highlight != null) {
        const hcov = cover(Math.hypot(px + 0.5 - hx, py + 0.5 - hy), hr);
        shade += (highlight - shade) * hcov;
      }
      const i = py * W + px;
      img[i] += (shade - img[i]) * cov;
    }
  }
}

/** Soft shadow under the target: full strength inside 0.6 r, linear to 0 at r. */
function drawShadow(img, xm, ym) {
  const s = SCENE.target.shadow;
  const r = SCENE.target.radiusM * s.radiusScale * PX;
  const cx = (xm + s.dxM) * PX, cy = (ym + s.dyM) * PX;
  const { x0, x1, y0, y1 } = box(cx, cy, r);
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      const d = Math.hypot(px + 0.5 - cx, py + 0.5 - cy);
      const a = Math.min(1, Math.max(0, (r - d) / (0.4 * r)));
      if (a > 0) img[py * W + px] -= s.darken * a;
    }
  }
}

function drawSquare(img, xm, ym, side, gray) {
  const half = (side * PX) / 2;
  const cx = xm * PX, cy = ym * PX;
  const { x0, x1, y0, y1 } = box(cx, cy, half);
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      const cov = cover(Math.abs(px + 0.5 - cx), half) * cover(Math.abs(py + 0.5 - cy), half);
      if (cov <= 0) continue;
      const i = py * W + px;
      img[i] += (gray - img[i]) * cov;
    }
  }
}
