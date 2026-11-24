// Appearance check for the local detector (opt-in: config.live.localAppearance).
//
// The plain local detector (localDetector.js) takes any dark blob of about the ball's
// size, the one nearest its search hint. A dark square is such a blob, and when the ball
// passes next to one the two merge into a single blob whose centroid sits between them:
// that drags the estimate (the hint) toward the square, the ball moves on, and the
// detector is left on the square for the 3-5 s the slow referee needs to isolate it.
//
// This module looks at each blob before trusting it and gives it a "ball-likeness" score
// in 0..1 from three generic cues:
//   highlight  an enclosed bright spot inside the dark blob (a shiny ball's specular
//              reflection; a flat painted square has none). Weight 0.5.
//   round      compactness (area / smallest centred circle): disc ~1, square ~0.64. 0.25.
//   not boxy   rectangularity: the best fill of an oriented bounding box over 4 angles
//              (0, 22.5, 45, 67.5 deg), so a rotated box is caught too: box ~1, disc ~0.75. 0.25.
// Measured on rendered frames (2x downsampled, threshold 80, noise sd 4; seeds 1-10):
//   ball alone:  area 0.76-0.82 x nominal (the rim is lighter than the threshold),
//                compact 0.70-0.76, axis fill 0.60-0.73, highlight hole 9-12 px
//   square:      area 0.78-0.94, compact 0.58-0.68, axis fill 0.92-1.0, no hole
//   ball touching a square (centres 0.3-0.8 m apart): one blob, area 1.1-1.8, compact
//                0.35-0.63, and the highlight hole is still there (9-17 px)
// A merged blob (area above mergedArea x the ball's) with a highlight is split: the ball
// is put at highlight + the offset from highlight to blob centre that this detector has
// learned on clean, isolated ball blobs (an EMA; the light comes from one place). A merged
// blob without a highlight scores 0.
//
// Selection: blobs scoring below minScore are dropped; among the rest, the one nearest
// the hint within gateM wins (as before). With nothing acceptable in the gate the result
// is a miss (null): the estimate coasts on its own prediction and the hint stays where
// the estimator puts it, so a rejected square never pulls the search toward itself.
// With `global` on, a miss in the gate falls back to the best blob anywhere in the frame
// scoring at least globalMinScore (only a highlighted round blob gets there), which lets
// the detector find the ball again after the estimate has been dragged off by the referee.
// No oracle: only the frame, the hint and this detector's own learned offset.

import { FRAME, SCENE, LIVE_DEFAULTS } from './protocol.js';
import { downsample2x, findBlobs } from './localDetector.js';

export const APPEARANCE_DEFAULTS = {
  minScore: 0.4,          // drop blobs less ball-like than this
  mergedArea: 1.08,       // area / ball area above which a blob is "ball + something"
  highlightMinPx: 2,      // enclosed hole size, downsampled pixels...
  highlightMaxFrac: 0.2,  // ...up to this fraction of the ball's area
  highlightMinGray: 150,  // the hole's brightest pixel must reach this
  offsetAlpha: 0.1,       // EMA rate for the learned highlight -> centre offset
  learnMinScore: 0.9,     // only blobs this ball-like (and not merged) teach the offset
  global: false,          // fall back to a frame-wide search when the gate has nothing
  globalMinScore: 0.9,
  useHighlight: true,     // false: shape cues only (ablation / a ball without a specular spot)
  sigmaByScore: false,    // report sigma = localSigmaM / score (capped at 4x) instead of localSigmaM
};

const ANGLES = [0, Math.PI / 8, Math.PI / 4, (3 * Math.PI) / 8].map((a) => [Math.cos(a), Math.sin(a)]);
const clamp01 = (v) => Math.min(1, Math.max(0, v));

/**
 * Appearance features and score of one blob from findBlobs(small, threshold, { keep }).
 * @param {{width:number,height:number,data:Uint8Array}} small  the downsampled frame
 * @param {object} b       a blob with id and members
 * @param {Int32Array} labels
 * @param {{ballArea:number}} geo  the ball's area in downsampled pixels
 * @returns {{areaRatio:number, compact:number, rect:number,
 *   highlight:{cx:number,cy:number,px:number,peak:number}|null, merged:boolean, score:number}}
 */
export function blobAppearance(small, b, labels, geo, o = APPEARANCE_DEFAULTS) {
  const areaRatio = b.area / geo.ballArea;
  const rect = rectangularity(small.width, b);
  const highlight = o.useHighlight ? findHighlight(small, b, labels, geo, o) : null;
  const merged = areaRatio > o.mergedArea;
  let score;
  if (merged) score = highlight ? 0.75 : 0;
  else {
    const round = clamp01((b.compact - 0.6) / 0.12);
    const notBox = clamp01((0.92 - rect) / 0.12);
    score = 0.5 * (highlight ? 1 : 0) + 0.25 * round + 0.25 * notBox;
  }
  return { areaRatio, compact: b.compact, rect, highlight, merged, score };
}

/** Best oriented-box fill over 4 angles: area / (extent_u * extent_v). */
export function rectangularity(width, b) {
  let best = 0;
  for (const [c, s] of ANGLES) {
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const p of b.members) {
      const x = p % width, y = (p - x) / width;
      const u = x * c + y * s, v = y * c - x * s;
      if (u < u0) u0 = u; if (u > u1) u1 = u;
      if (v < v0) v0 = v; if (v > v1) v1 = v;
    }
    const f = b.area / ((u1 - u0 + 1) * (v1 - v0 + 1));
    if (f > best) best = f;
  }
  return best;
}

/**
 * Enclosed holes of the blob (non-member pixels that the outside can't reach,
 * 4-connected); the brightest one of a plausible size is the highlight.
 */
export function findHighlight(small, b, labels, geo, o = APPEARANCE_DEFAULTS) {
  const { width: W, height: H, data } = small;
  const gx0 = b.x0 - 1, gy0 = b.y0 - 1;
  const bw = b.x1 - b.x0 + 2, bh = b.y1 - b.y0 + 2;
  const n = bw * bh;
  // 0 = unknown non-member, 1 = member, 2 = outside (reached from the border), 3 = hole seen
  const st = new Uint8Array(n);
  for (let y = 0; y < bh; y++) {
    const yy = gy0 + y;
    for (let x = 0; x < bw; x++) {
      const xx = gx0 + x;
      if (xx >= 0 && yy >= 0 && xx < W && yy < H && labels[yy * W + xx] === b.id) st[y * bw + x] = 1;
    }
  }
  const stack = new Int32Array(n);
  let sp = 0;
  const seed = (k) => { if (st[k] === 0) { st[k] = 2; stack[sp++] = k; } };
  for (let x = 0; x < bw; x++) { seed(x); seed((bh - 1) * bw + x); }
  for (let y = 0; y < bh; y++) { seed(y * bw); seed(y * bw + bw - 1); }
  const flood = (mark, visit) => {
    while (sp > 0) {
      const k = stack[--sp];
      visit?.(k);
      const x = k % bw, y = (k - x) / bw;
      if (x > 0 && st[k - 1] === 0) { st[k - 1] = mark; stack[sp++] = k - 1; }
      if (x < bw - 1 && st[k + 1] === 0) { st[k + 1] = mark; stack[sp++] = k + 1; }
      if (y > 0 && st[k - bw] === 0) { st[k - bw] = mark; stack[sp++] = k - bw; }
      if (y < bh - 1 && st[k + bw] === 0) { st[k + bw] = mark; stack[sp++] = k + bw; }
    }
  };
  flood(2);
  const maxPx = o.highlightMaxFrac * geo.ballArea;
  let best = null;
  for (let k = 0; k < n; k++) {
    if (st[k] !== 0) continue;
    st[k] = 3; stack[sp++] = k;
    let px = 0, sx = 0, sy = 0, peak = 0;
    flood(3, (q) => {
      const x = q % bw, y = (q - x) / bw;
      px++; sx += x; sy += y;
      const g = data[(gy0 + y) * W + gx0 + x];
      if (g > peak) peak = g;
    });
    if (px < o.highlightMinPx || px > maxPx || peak < o.highlightMinGray) continue;
    if (!best || peak > best.peak) best = { cx: gx0 + sx / px + 0.5, cy: gy0 + sy / px + 0.5, px, peak };
  }
  return best;
}

/**
 * The per-blob part of the appearance check, with the learned highlight offset as its
 * state. judge(small, b, labels, geo) scores one blob from findBlobs(small, th, { keep })
 * and returns { cx, cy, score, split } in downsampled pixels: a merged blob with a
 * highlight is split (cx, cy = highlight + the learned offset); a clean, isolated, very
 * ball-like blob teaches the offset. Shared by createAppearanceDetector and the scenery
 * map (sceneryMap.js, live.sceneryMap together with live.localAppearance).
 */
export function createAppearanceJudge(opts = {}) {
  const o = { ...APPEARANCE_DEFAULTS, ...opts };
  let offset = null; // learned (blob centre - highlight centre), downsampled pixels
  let learned = 0;
  function judge(small, b, labels, geo) {
    const a = blobAppearance(small, b, labels, geo, o);
    let cx = b.cx, cy = b.cy;
    if (a.merged && a.highlight) {
      const off = offset ?? { x: 0, y: 0 };
      cx = a.highlight.cx + off.x; cy = a.highlight.cy + off.y;
    } else if (a.highlight && a.score >= o.learnMinScore) {
      const dx = b.cx - a.highlight.cx, dy = b.cy - a.highlight.cy;
      if (Math.hypot(dx, dy) < geo.radiusPx) {
        if (!offset) offset = { x: dx, y: dy };
        else { offset.x += o.offsetAlpha * (dx - offset.x); offset.y += o.offsetAlpha * (dy - offset.y); }
        learned++;
      }
    }
    return { cx, cy, score: a.score, split: a.merged && Boolean(a.highlight) };
  }
  return { opts: o, judge, learned: () => learned, offset: () => (offset ? { ...offset } : null) };
}

/**
 * A stateful local detector with the appearance check. Same inputs as detectLocal; the
 * result also carries `score` (0..1) and `split` (true when cut out of a merged blob).
 */
export function createAppearanceDetector(opts = {}) {
  const J = createAppearanceJudge(opts);
  const o = J.opts;
  const counts = { frames: 0, rejected: 0, split: 0, global: 0 };

  function detect(frame, {
    hint = null,
    threshold = LIVE_DEFAULTS.localThreshold,
    gateM = LIVE_DEFAULTS.localGateM,
    radiusM = SCENE.target.radiusM,
    minAreaRatio = 0.4,
    maxAreaRatio = 2.5,
  } = {}) {
    counts.frames++;
    const small = downsample2x(frame);
    const ppm = (frame.pxPerM ?? FRAME.pxPerM) * (small.width / frame.width);
    const ballArea = Math.PI * (radiusM * ppm) ** 2;
    const keep = {};
    const blobs = findBlobs(small, threshold, { keep })
      .filter((b) => b.area >= minAreaRatio * ballArea && b.area <= maxAreaRatio * ballArea);
    if (!blobs.length) return null;
    const geo = { ballArea, radiusPx: radiusM * ppm };
    const hinted = hint && Number.isFinite(hint.x) && Number.isFinite(hint.y);
    const cands = [];
    for (const b of blobs) {
      // Cheap pre-gate on the centroid (a split moves the point by < 1 ball radius).
      if (hinted && !o.global && Math.hypot(b.cx / ppm - hint.x, b.cy / ppm - hint.y) > gateM + 2 * radiusM) continue;
      const j = J.judge(small, b, keep.labels, geo);
      cands.push({ x: j.cx / ppm, y: j.cy / ppm, score: j.score, split: j.split });
    }
    let best = null;
    if (hinted) {
      let bestD = Infinity, sawAny = false;
      for (const c of cands) {
        const d = Math.hypot(c.x - hint.x, c.y - hint.y);
        if (d > gateM) continue;
        sawAny = true;
        if (c.score < o.minScore) continue;
        if (d < bestD) { bestD = d; best = c; }
      }
      if (!best && sawAny) counts.rejected++;
      if (!best && o.global) {
        for (const c of cands) if (c.score >= o.globalMinScore && (!best || c.score > best.score)) best = c;
        if (best) counts.global++;
      }
    } else {
      for (const c of cands) if (c.score >= o.minScore && (!best || c.score > best.score)) best = c;
    }
    if (best?.split) counts.split++;
    return best ? { x: best.x, y: best.y, score: best.score, split: best.split } : null;
  }

  return {
    detect,
    stats: () => ({ ...counts, learned: J.learned(), offset: J.offset() }),
  };
}

/** Sigma for a local reading under the appearance options. */
export function appearanceSigma(baseSigma, det, opts = {}) {
  const o = { ...APPEARANCE_DEFAULTS, ...opts };
  if (!o.sigmaByScore || !Number.isFinite(det?.score)) return baseSigma;
  return baseSigma / Math.max(0.25, det.score);
}
