// A fast local detector on REAL footage, in closed loop with the real GPU's recorded answers.
//
//   node scripts/footage-local.mjs <name> [--mode none|plain|scenery|identity|all] [--sigma m]
//   --sigma: the 1-sigma the filters are told for a fast reading (default live.localSigmaM, 0.30 m)
//   --patch '{json}': a config patch for the estimators, e.g. '{"estimators":{"learnSigma":{}}}'
//
// The sim's local detector looks for dark, ball-sized blobs: it means nothing on a red
// car or a white ball. Each footage.json therefore names a deliberately dumb fast
// detector under `local`: a per-pixel feature ('red' = R - max(G, B), 'bright' = gray,
// 'dark' = 255 - gray) above `threshold`, then object-sized blobs, the one nearest the
// search hint (the adaptive estimate: a closed loop, like the live robot). That is the
// footage twin of the sim's "pixels darker than 80". Modes:
//   none     the recorded run as it was: the GPU alone (no fast sensor)
//   plain    + the dumb fast detector
//   scenery  + the same detector gated by a background learned from its own frames
//            (both polarities: a pixel is foreground if it differs from the background by
//            more than deltaGray, in gray). A blob needs at least minFgFrac of its pixels
//            foreground. Never learned within one object width of the detection or the
//            hint, so the tracked object is not absorbed while it is followed.
//   identity plain + track identity (src/live/identity.js): every blob is tracked, each GPU
//            answer votes for the track that was there at its capture time, and the
//            most-voted track is the reading. Distances scale with the object's width
//            (the sim ball is 0.8 m across: assocM 0.5, voteM 0.6, mixM 0.8 there).
// The slow sensor is the real GPU (Grounding DINO) exactly as recorded live: same
// answers, same delays (data/recordings/footage/<name>-s<k>.json). Fast readings are
// captured on every frame (40 ms) and arrive 40 ms later. Scored like test/adaptive.test.js:
// each run's median error against the reference track, frames the reference never saw
// left out; then the median over the runs. Errors are meters at the object.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TICK_MS } from '../src/contracts.js';
import { createEstimator } from '../src/sim/estimators/index.js';
import { replayConfig, recordingMeasurements } from '../src/sim/replay.js';
import { findBlobs } from '../src/live/localDetector.js';
import { createIdentityTracker } from '../src/live/identity.js';

const ROOT = new URL('..', import.meta.url);
const IDS = ['naive', 'rewind', 'adaptive'];
const FAST_LATENCY_MS = 40;

export const SCENERY = { deltaGray: 30, learnS: 2, minFgFrac: 0.5, keepOutWidths: 1 };

const FEATURES = {
  red: (r, g, b) => r - Math.max(g, b),
  bright: (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b,
  dark: (r, g, b) => 255 - (0.299 * r + 0.587 * g + 0.114 * b),
};

/** All frames of a footage, 2x downsampled: { w, h, n, gray: Float32Array[], feat: Float32Array[] }. */
export function loadFrames(name, feature) {
  const dir = new URL(`data/footage/${name}/`, ROOT);
  const fr = JSON.parse(readFileSync(new URL('frames.json', dir), 'utf8'));
  const W = fr.detW, H = fr.detH;
  const raw = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', fileURLToPath(dir) + 'det/%05d.png', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 30 });
  const n = raw.length / (W * H * 3);
  const w = W >> 1, h = H >> 1;
  const f = FEATURES[feature];
  if (!f) throw new Error(`unknown feature ${feature}`);
  const gray = [], feat = [];
  for (let k = 0; k < n; k++) {
    const g = new Float32Array(w * h), q = new Float32Array(w * h);
    const off = k * W * H * 3;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let r = 0, gg = 0, b = 0;
      for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        const i = off + ((2 * y + dy) * W + 2 * x + dx) * 3;
        r += raw[i]; gg += raw[i + 1]; b += raw[i + 2];
      }
      r /= 4; gg /= 4; b /= 4;
      g[y * w + x] = 0.299 * r + 0.587 * gg + 0.114 * b;
      q[y * w + x] = f(r, gg, b);
    }
    gray.push(g); feat.push(q);
  }
  return { w, h, n, gray, feat };
}

/**
 * A fast detector over the frames, stateful (the background). detect(k, hintPx) -> {x, y} px
 * in the full-size detector frame (2x the downsampled one), or null.
 */
export function createFootageDetector(frames, { threshold, objectAreaPx, objectWidthPx, gatePx, scenery = null, identity = null, pxPerM = 1, frameMs = 40 }) {
  const { w, h } = frames;
  const areaSmall = objectAreaPx / 4;
  const mask = new Uint8Array(w * h);
  const fgAs = new Float32Array(w * h);
  let bg = null;
  return function detect(k, hint) {
    const g = frames.gray[k], q = frames.feat[k];
    for (let i = 0; i < w * h; i++) mask[i] = q[i] >= threshold ? 0 : 255;
    let blobs;
    if (scenery) {
      if (!bg) bg = Float32Array.from(g);
      for (let i = 0; i < w * h; i++) fgAs[i] = Math.abs(g[i] - bg[i]) > scenery.deltaGray ? 255 : 0;
      blobs = findBlobs({ width: w, height: h, data: mask }, 128, { bg: fgAs, fgDelta: 128 });
    } else {
      blobs = findBlobs({ width: w, height: h, data: mask }, 128);
    }
    blobs = blobs.filter((b) => b.area >= 0.08 * areaSmall && b.area <= 1.5 * areaSmall);
    if (scenery) blobs = blobs.filter((b) => b.fgArea >= scenery.minFgFrac * b.area);
    let best = null;
    let chosen = null;
    if (identity) {
      identity.update(k * frameMs, blobs.map((b) => ({ x: (2 * b.cx) / pxPerM, y: (2 * b.cy) / pxPerM })));
      chosen = identity.pick();
      if (chosen !== null) best = chosen >= 0 ? blobs[chosen] : null;
    }
    if (chosen !== null) {
      // the identity tracker decided
    } else if (hint) {
      let bd = Infinity;
      for (const b of blobs) {
        const d = Math.hypot(2 * b.cx - hint.x, 2 * b.cy - hint.y);
        if (d <= gatePx && d < bd) { bd = d; best = b; }
      }
    } else {
      for (const b of blobs) if (!best || b.area > best.area) best = b;
    }
    if (scenery) {
      // Learn this frame, except around the detection and the hint (selective update).
      const a = 1 - Math.exp(-(40 / 1000) / scenery.learnS);
      const r = (scenery.keepOutWidths * objectWidthPx) / 2;
      const keep = [best && { x: best.cx, y: best.cy }, hint && { x: hint.x / 2, y: hint.y / 2 }].filter(Boolean);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        if (keep.some((p) => Math.abs(x - p.x) <= r && Math.abs(y - p.y) <= r)) continue;
        const i = y * w + x;
        bg[i] += a * (g[i] - bg[i]);
      }
    }
    return best ? { x: 2 * best.cx, y: 2 * best.cy } : null;
  };
}

/** One closed-loop run on recording `rec`. Returns per-estimator median error (m) and local stats. */
export function runFootage(rec, frames, local, mode, { sigmaM = null, patch = {}, identityOpts = {} } = {}) {
  const fm = rec.meta.footage;
  const config = replayConfig(rec, patch);
  const getConfig = () => config;
  const est = Object.fromEntries(IDS.map((id) => [id, createEstimator(id, getConfig)]));
  const slow = recordingMeasurements(rec).filter((m) => m.sensor === 'slow');
  const truthAt = new Map(rec.truth.map(([t, x, y]) => [t, { x, y }]));
  const boxes = JSON.parse(readFileSync(new URL(`data/footage/${fm.name}/ref.json`, ROOT), 'utf8')).track.filter(Boolean);
  const objectAreaPx = median(boxes.map((b) => b[2] * b[3]));
  const objectWidthPx = fm.objectWidthM * fm.pxPerM;
  const W = fm.objectWidthM;
  const identity = mode === 'identity' ? createIdentityTracker({
    assocM: 0.6 * W, assocGrowM: 1.25 * W, voteM: 0.75 * W, voteSepM: 0.4 * W, mixM: W,
    ...(config.estimators?.maxSpeedMps > 0 ? { maxSpeedMps: config.estimators.maxSpeedMps } : {}),
    ...identityOpts,
  }) : null;
  const detect = mode === 'none' ? null : createFootageDetector(frames, {
    threshold: local.threshold, objectAreaPx, objectWidthPx, gatePx: 5 * objectWidthPx,
    scenery: mode === 'scenery' ? SCENERY : null, identity, pxPerM: fm.pxPerM, frameMs: fm.frameMs,
  });
  const pending = [...slow];
  const unseen = fm.unseen ?? [];
  const errs = Object.fromEntries(IDS.map((id) => [id, []]));
  const loc = { hits: 0, good: 0, out: 0, errs: [], resid: [] };
  const fastAt = new Map();
  let fastId = 1e6;
  for (const [t, tx, ty] of rec.truth) {
    if (detect && t % fm.frameMs === 0 && t / fm.frameMs < frames.n) {
      const e = est.adaptive.estimate(t);
      const hint = e ? { x: e.x * fm.pxPerM, y: e.y * fm.pxPerM } : null;
      const d = detect(t / fm.frameMs, hint);
      if (d) {
        const m = { id: ++fastId, sensor: 'fast', tCapture: t, tArrive: t + FAST_LATENCY_MS, x: d.x / fm.pxPerM, y: d.y / fm.pxPerM, sigma: sigmaM ?? config.live.localSigmaM };
        pending.push(m);
        fastAt.set(t, m);
        loc.hits++;
        const tr = truthAt.get(t);
        const err = tr ? Math.hypot(m.x - tr.x, m.y - tr.y) : NaN;
        if (Number.isFinite(err)) loc.errs.push(err);
        if (err <= 0.5 * fm.objectWidthM) loc.good++;
        if (err > 2 * fm.objectWidthM) loc.out++;
      }
    }
    pending.sort((a, b) => a.tArrive - b.tArrive || a.id - b.id);
    while (pending.length && pending[0].tArrive <= t) {
      const m = pending.shift();
      if (m.sensor === 'slow' && fastAt.has(m.tCapture)) { const f = fastAt.get(m.tCapture); loc.resid.push(Math.hypot(m.x - f.x, m.y - f.y)); }
      if (m.sensor === 'slow' && identity) identity.vote(m.tCapture, m.x, m.y);
      for (const id of IDS) est[id].onMeasurement(m, t);
    }
    if (unseen.some(([a, b]) => t >= a && t <= b)) continue;
    for (const id of IDS) {
      const e = est[id].estimate(t);
      if (e) errs[id].push(Math.hypot(e.x - tx, e.y - ty));
    }
  }
  return { med: Object.fromEntries(IDS.map((id) => [id, median(errs[id])])), loc, identity: identity?.stats() ?? null, maxSpeedMps: config.estimators?.maxSpeedMps };
}

function median(a) {
  if (!a.length) return NaN;
  const s = Float64Array.from(a).sort();
  return s[s.length >> 1];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const name = args[0];
  const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
  const sigmaM = opt('--sigma') != null ? Number(opt('--sigma')) : null;
  const patch = opt('--patch') ? JSON.parse(opt('--patch')) : {};
  const modes = opt('--mode', 'all') === 'all' ? ['none', 'plain', 'scenery', 'identity'] : [opt('--mode')];
  const cfg = JSON.parse(readFileSync(new URL(`data/footage/${name}/footage.json`, ROOT), 'utf8'));
  if (!cfg.local) throw new Error(`${name}/footage.json has no "local" block`);
  const frames = loadFrames(name, cfg.local.feature);
  const recs = [1, 2, 3, 4, 5].map((s) => JSON.parse(readFileSync(new URL(`data/recordings/footage/${name}-s${s}.json`, ROOT), 'utf8')));
  const cm = (m) => (m * 100).toFixed(1).padStart(6);
  console.log(`\n${name}: ${frames.n} frames, fast detector '${cfg.local.feature}' >= ${cfg.local.threshold}, sigma ${sigmaM ?? 'default'}${Object.keys(patch).length ? `, patch ${JSON.stringify(patch)}` : ''}; median error, cm (per run s1-s5, then median of runs)`);
  for (const mode of modes) {
    const res = recs.map((rec) => runFootage(rec, frames, cfg.local, mode, { sigmaM, patch }));
    for (const id of IDS) {
      const per = res.map((r) => r.med[id]);
      console.log(`${mode.padEnd(8)} ${id.padEnd(9)} ${per.map(cm).join(' ')}  | ${cm(median(per))}`);
    }
    if (mode !== 'none') {
      const l = res[0].loc;
      if (res[0].identity) console.log(`${''.padEnd(8)} identity (run 1): ${JSON.stringify(res[0].identity)}, maxSpeedMps ${res[0].maxSpeedMps}`);
      console.log(`${''.padEnd(8)} local readings (run 1): ${l.hits} of ${frames.n} frames, ${l.good} within half an object width, ${l.out} more than 2 widths off; error p50 ${cm(median(l.errs))} cm; vs GPU at the same frame: median ${cm(median(l.resid))} cm -> sigma ~${cm(Math.sqrt(Math.max(0, (median(l.resid) / 1.1774) ** 2 - 0.05 ** 2)))} cm`);
    }
  }
}
