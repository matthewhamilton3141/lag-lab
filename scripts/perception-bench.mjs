// Perception bench: the REAL local detector (src/live/localDetector.js, run by the live
// driver on rendered frames, searching near the estimate, so it is a closed loop) plus a
// simulated slow sensor injected through world.inject. Sim time only: no wall clock, no
// GPU, fully deterministic for a given (code, seed). This is the shared yardstick for
// perception-side fixes to the local detector's decoy lock-ons.
//
//   node scripts/perception-bench.mjs [--profile vlm|gdino] [--seeds 1,2,3,4,5] [--seconds 60]
//                                     [--patch '{json}'] [--json out.json] [--quiet]
//   node scripts/perception-bench.mjs --replay [--patch '{json}']
//
// --profile vlm (default): a VLM-like referee, calibrated on data/recordings/vlm (Qwen2.5-VL-3B):
//     a capture every 1200 ms, arriving 1180 +- 25 ms later, 4% misses; per answer:
//     3% on a pale ball, 2% on a dark square (random one of that kind), 12% 15-40 cm off
//     (uniform, random direction), the rest gaussian 4.2 cm per axis (5 cm median).
//     Target 0.6 m/s, maxSpeedMps 1.5, maxInFlight irrelevant (no network).
// --profile gdino: a Grounding DINO-like referee (the regression case, where the GPU is
//     right): 10 Hz, 240 +- 40 ms, 5% misses, 2% on a pale ball, else 2 cm per axis.
//     Target at the default speed (2.5 m/s), maxSpeedMps 6 (the contract's default).
// --replay: the regression check on the 30 Grounding DINO live recordings (open loop:
//     only estimator-side changes show up here). Prints each file's adaptive / rewind rmse
//     and the medians; the baseline is adaptive 15.4 cm median.
// --patch: a config patch over the profile (e.g. '{"live":{"localHint":"own"}}').
// --twin-rate <0..1>: how often the simulated VLM answers about the twin (default 0.1; live,
//   Qwen2.5-VL picked a thin-ringed twin 37-75% of the time on some seeds).
// --twin-bias <0..1>: a VLM that picks by POSITION instead (replaces --twin-rate): with both
//   balls in view, it answers about the right-hand one (in the frame it was sent) with this
//   probability, else the left-hand one. Live, Qwen2.5-VL-3B asked for "the black ball" with a
//   thin-ringed twin in view: 0.75. With live.remoteMirror 'alternate', every other frame is
//   "sent" mirrored, so its right-hand ball is the other one, and answers carry the view.
// --twin-style <json>: how the twin is drawn, e.g. '{"ringGray":225}' (a VLM can tell it apart).
// --twin-motion wander|swap: how the twin / moving square moves (src/sim/decoy.js). wander
//   (default): its own path, rarely near the target. swap: it comes alongside the target and
//   leaves along the target's path, so a nearest-to-the-estimate detector often follows it.
// --stress <list>: harder scenes, comma-separated, each breaking one assumption:
//     nohighlight   every dark ball is drawn without its specular spot (appearance cues)
//     movingsquare  a dark square that wanders at 0.5 m/s (static-scenery assumptions)
//     twin          a second dark ball, identical to the target, wandering at 0.5 m/s; the
//                   referee answers on the twin 10% of the time (only continuity can tell)
//     The moving object has its own wander path (rng 'perception-bench:decoy', pre-rolled
//     20 s so it does not start on the target).
//
// Metrics (after a 2 s warm-up; local-reading metrics use the readings the estimators
// were actually handed, i.e. after any perception-side filtering):
//   adapt / rewind / naive  rmse of the estimate vs truth, cm
//   >1m        seconds the adaptive estimate was more than 1 m off
//   good       local readings within 0.3 m of truth (on-ball readings kept: higher is better)
//   out        local readings more than 1 m off (the lock-on readings: lower is better)
//   lock       lock-on episodes: runs of >1 m local readings with no reading < 0.5 m off in
//              between and gaps <= 300 ms; count, total seconds, median and longest (s)
//   det out    the driver's own count of local hits > 1 m (before anything downstream)

import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TICK_MS, mergeConfig } from '../src/contracts.js';
import { createWorld } from '../src/sim/world.js';
import { createLiveDriver } from '../src/live/driver.js';
import { sceneLayout, renderFrame, renderCameraFrame } from '../src/live/scene.js';
import { worldToFrame } from '../src/live/sceneryMap.js';
import { createDecoy } from '../src/sim/decoy.js';
import { streamFor } from '../src/sim/rng.js';
import { replayRecording } from '../src/sim/replay.js';

const WARMUP_MS = 2000;
const GOOD_M = 0.3;
const OUT_M = 1;
const BACK_M = 0.5;
const EP_GAP_MS = 300;

export const PROFILES = {
  vlm: {
    config: { target: { speed: 0.6 }, estimators: { maxSpeedMps: 1.5 } },
    slow: { periodMs: 1200, latencyMs: 1180, jitterMs: 25, miss: 0.04, pale: 0.03, square: 0.02, off: 0.12, offMinM: 0.15, offMaxM: 0.40, sdM: 0.042 },
  },
  gdino: {
    config: {},
    slow: { periodMs: 100, latencyMs: 240, jitterMs: 40, miss: 0.05, pale: 0.02, square: 0, off: 0, offMinM: 0, offMaxM: 0, sdM: 0.02 },
  },
};

/**
 * A simulated slow sensor: decide each answer at capture time, inject it at arrival.
 * camera (a moving camera, live.camera): the live driver. The sensor then answers about the
 * driver's frame: it captures on the first frame at or after each capture instant, sees
 * only what is inside that frame (the ball out of view = a miss; only decoys in view can
 * fool it), and answers in that frame's meters, which the driver converts to the world when
 * the answer arrives (driver.cameraToWorld: the pose at capture time, or at arrival).
 */
/** Whether world point q is inside camera frame f (its true origin and heading). */
function inFrame(f, q) {
  if (!f.origin.heading) return q.x >= f.origin.x && q.x < f.origin.x + f.width / 32 && q.y >= f.origin.y && q.y < f.origin.y + f.height / 32;
  const c = worldToFrame(f.origin, q);
  return c.x >= 0 && c.x < f.width / 32 && c.y >= 0 && c.y < f.height / 32;
}

function createSlowSensor(seed, p, decoyAt = null, twinRate = 0, camera = null, { twinBias = null, mirror = false } = {}) {
  const rng = streamFor(seed, 'perception-bench:slow');
  // A position-biased VLM (twinBias) draws its left/right choice from its own stream.
  const rngBias = streamFor(seed, 'perception-bench:slow:bias');
  // "Nothing found" answers (moving camera only) draw their lag from their own stream, so
  // turning them on leaves every other answer exactly as it was.
  const rngAbsent = streamFor(seed, 'perception-bench:slow:absent');
  const lay = sceneLayout(seed).distractors;
  const pales = lay.filter((d) => d.kind === 'pale');
  const squares = lay.filter((d) => d.kind === 'square');
  const pending = [];
  let nextCapture = p.periodMs; // first capture one period in
  const stats = { captured: 0, answered: 0, decoy: 0, off: 0 };
  function answer(truth, seen = null, f = null, view = 0) {
    const u = rng.next();
    if (u < p.miss) return null;
    if (seen && !seen(truth)) { stats.unseen = (stats.unseen ?? 0) + 1; return null; }
    const P = seen ? pales.filter(seen) : pales, S = seen ? squares.filter(seen) : squares;
    if (decoyAt && twinBias != null) {
      rng.next(); // the twin-rate draw, kept so every later draw is the same as without the bias
      const d = decoyAt();
      if (!seen || seen(d)) {
        // "Right-hand" in the frame as sent: the camera's frame, mirrored for view 1.
        const vx = (q) => { const x = f ? worldToFrame(f.origin, q).x : q.x; return view ? -x : x; };
        const twinRight = vx(d) > vx(truth);
        if (twinRight === (rngBias.next() < twinBias)) { stats.decoy++; return { x: d.x, y: d.y }; }
      }
    } else if (decoyAt && twinRate > 0 && rng.next() < twinRate && (!seen || seen(decoyAt()))) { stats.decoy++; const d = decoyAt(); return { x: d.x, y: d.y }; }
    const v = rng.next();
    if (v < p.pale && P.length) { stats.decoy++; const d = P[Math.floor(rng.next() * P.length)]; return { x: d.x, y: d.y }; }
    if (v < p.pale + p.square && S.length) { stats.decoy++; const d = S[Math.floor(rng.next() * S.length)]; return { x: d.x, y: d.y }; }
    if (v < p.pale + p.square + p.off) {
      stats.off++;
      const r = p.offMinM + rng.next() * (p.offMaxM - p.offMinM), a = rng.next() * 2 * Math.PI;
      return { x: truth.x + r * Math.cos(a), y: truth.y + r * Math.sin(a) };
    }
    return { x: truth.x + rng.normal(0, p.sdM), y: truth.y + rng.normal(0, p.sdM) };
  }
  return {
    stats,
    /** Call once per tick after world.step(), with the truth at t. */
    tick(world, t, truth, sigma) {
      const f = camera ? camera.cameraFrame() : null;
      if (t >= nextCapture && (!camera || (f && f.t === t))) {
        nextCapture += p.periodMs;
        stats.captured++;
        // A moving camera sees its own window only (the object's centre inside the frame).
        const seen = f ? (q) => inFrame(f, q) : null;
        const view = mirror ? stats.captured & 1 : 0;
        const a = answer(truth, seen, f, view);
        if (a) {
          const lag = Math.max(TICK_MS, Math.round(p.latencyMs + rng.normal(0, p.jitterMs)));
          pending.push({ tCapture: t, at: t + lag, ...(mirror ? { view } : {}), ...(f ? { cam: worldToFrame(f.origin, a) } : a) });
        } else if (f) {
          // The model looked and found nothing: the ball out of view, or a miss (a false
          // "nothing here", the harsh reading of p.miss). The driver may use it (absentVotes).
          const lag = Math.max(TICK_MS, Math.round(p.latencyMs + rngAbsent.normal(0, p.jitterMs)));
          pending.push({ tCapture: t, at: t + lag, absent: true });
        }
      }
      // world.inject delivers on the NEXT step, so inject on the tick just before arrival.
      for (let i = pending.length - 1; i >= 0; i--) {
        const m = pending[i];
        if (t + TICK_MS >= m.at) {
          if (m.absent) { if (camera.slowAbsent?.(m.tCapture)) stats.absent = (stats.absent ?? 0) + 1; pending.splice(i, 1); continue; }
          const q = m.cam ? camera.cameraToWorld(m.tCapture, m.cam) : m;
          if (q) { world.inject({ sensor: 'slow', tCapture: m.tCapture, x: q.x, y: q.y, sigma, ...(mirror ? { view: m.view } : {}) }); stats.answered++; }
          pending.splice(i, 1);
        }
      }
    },
  };
}

/** One closed-loop run. Returns the metrics for one seed. */
export const STRESS = ['nohighlight', 'movingsquare', 'twin'];
/** --twin-motion: 'wander' | 'swap' | { mode, ...decoy options } (src/sim/decoy.js). */
export const motionOpts = (m) => (typeof m === 'string' ? { mode: m } : m ?? { mode: 'wander' });

export function runPerceptionBench({ profile = 'vlm', seed = 1, seconds = 60, patch = {}, stress = [], twinStyle = null, twinRate = 0.1, twinBias = null, twinMotion = 'wander', onTick = null } = {}) {
  for (const k of stress) if (!STRESS.includes(k)) throw new Error(`unknown stress ${k} (${STRESS.join(', ')})`);
  if (stress.includes('movingsquare') && stress.includes('twin')) throw new Error('movingsquare and twin: pick one');
  const P = PROFILES[profile];
  if (!P) throw new Error(`unknown profile ${profile}`);
  const config = mergeConfig(mergeConfig(P.config, {
    seed, target: { motion: 'wander' },
    // slow: not simulated by the world (enabled false) and not sent anywhere by the
    // driver; this bench injects it. fast: the live driver's real local detector.
    sensors: { fast: { source: 'live' }, slow: { source: 'live', enabled: false } },
  }), patch ?? {});
  const world = createWorld(config);
  const cfg = world.peek().config;
  let fake = 0;
  // The moving decoy (stress movingsquare / twin): its own wander path, pre-rolled 20 s.
  const decoyKind = stress.includes('twin') ? 'ball' : stress.includes('movingsquare') ? 'square' : null;
  let decoy = null;
  const decoyPos = new Map();
  if (decoyKind) decoy = createDecoy(cfg, seed, { ...motionOpts(twinMotion), tickMs: TICK_MS });
  const highlight = !stress.includes('nohighlight');
  // twinStyle: how the twin is drawn (scene.js ball styles), e.g. { ringGray: 225 } for one a VLM can tell apart.
  const extras = (o) => (decoyKind ? [{ kind: decoyKind, ...(decoyKind === 'ball' ? twinStyle ?? {} : {}), ...decoyPos.get(o.t) }] : null);
  const render = (o) => renderFrame({ ...o, highlight, extras: extras(o) });
  const renderCamera = (o) => renderCameraFrame({ ...o, highlight, extras: extras(o) });
  const moving = cfg.live?.camera?.mode === 'robot';
  const driver = createLiveDriver({
    world,
    renderFrame: render,
    renderCamera,
    fetchImpl: () => Promise.reject(new Error('perception bench: no network')),
    nowMs: () => fake, // compute time 0: deterministic release times
  });
  let decoyNow = null;
  const slow = createSlowSensor(seed, P.slow, decoyKind === 'ball' ? () => decoyNow : null, decoyKind === 'ball' ? twinRate : 0, moving ? driver : null,
    { twinBias: decoyKind === 'ball' ? twinBias : null, mirror: cfg.live?.remoteMirror === 'alternate' });
  let inView = 0, viewTicks = 0;
  const truthAt = new Map();
  const fastSeen = []; // [tCapture, err] of local readings handed to the estimators
  // The twin: where it was at each capture (5 s kept), and the local readings on it
  // (within 0.4 m of the twin and not within 0.4 m of the target, as split-brain counts them).
  const twinAt = new Map(), onTwinT = [];
  world.tap({
    onDeliver(m) {
      if (m.sensor !== 'fast') return;
      const tr = truthAt.get(m.tCapture);
      if (tr) fastSeen.push([m.tCapture, Math.hypot(m.x - tr.x, m.y - tr.y)]);
      const d = twinAt.get(m.tCapture);
      if (tr && d && Math.hypot(m.x - d.x, m.y - d.y) < 0.4 && Math.hypot(m.x - tr.x, m.y - tr.y) >= 0.4) onTwinT.push(m.tCapture);
    },
  });

  const ids = ['adaptive', 'rewind', 'naive'];
  const e2 = Object.fromEntries(ids.map((id) => [id, [0, 0]]));
  let over1 = 0;
  const total = Math.floor((seconds * 1000) / TICK_MS);
  const wall0 = performance.now();
  for (let k = 0; k < total; k++) {
    world.step();
    const p = world.peek();
    truthAt.set(p.t, { x: p.truth.x, y: p.truth.y });
    if (decoy) {
      decoy.step(TICK_MS, p.truth);
      const d = decoy.state();
      decoyNow = { x: d.x, y: d.y };
      decoyPos.set(p.t, decoyNow);
      if (decoyKind === 'ball') { twinAt.set(p.t, decoyNow); twinAt.delete(p.t - 5000); }
      decoyPos.delete(p.t - 1000);
    }
    driver.tick();
    if (moving) {
      const f = driver.cameraFrame();
      if (f && p.t > WARMUP_MS) {
        viewTicks++;
        if (inFrame(f, p.truth)) inView++;
      }
    }
    slow.tick(world, p.t, p.truth, cfg.live.remoteSigmaM);
    const s = world.sample();
    onTick?.({ t: p.t, truth: p.truth, robot: p.robot, est: p.est, driver, sample: s, decoy: decoyNow, decoyPhase: decoy?.phase() ?? null }); // diagnostics
    if (s.t <= WARMUP_MS) continue;
    for (const id of ids) {
      const e = s.err[id];
      if (e !== null) { e2[id][0] += e * e; e2[id][1]++; }
    }
    if (s.err.adaptive !== null && s.err.adaptive > OUT_M) over1++;
  }
  const wallMs = performance.now() - wall0;
  const st = driver.stats();
  driver.stop();

  const seen = fastSeen.filter(([t]) => t > WARMUP_MS).sort((a, b) => a[0] - b[0]);
  const eps = episodes(seen);
  const rm = (id) => (e2[id][1] ? Math.sqrt(e2[id][0] / e2[id][1]) : NaN);
  return {
    seed, profile, stress,
    adaptive: rm('adaptive'), rewind: rm('rewind'), naive: rm('naive'),
    over1s: (over1 * TICK_MS) / 1000,
    good: seen.filter(([, e]) => e <= GOOD_M).length,
    out: seen.filter(([, e]) => e > OUT_M).length,
    seenLocal: seen.length,
    lockCount: eps.length,
    lockTotalS: eps.reduce((a, b) => a + b, 0),
    lockMedS: median(eps),
    lockMaxS: eps.length ? Math.max(...eps) : 0,
    // when the local detector was >1 m off: first and last such reading, s
    badSpanS: (() => { const b = seen.filter(([, e]) => e > OUT_M); return b.length ? [b[0][0] / 1000, b.at(-1)[0] / 1000] : null; })(),
    detOutliers: st.local.outliers, detHits: st.local.hits, detFrames: st.local.frames,
    slow: { ...slow.stats },
    // Local readings on the twin after the warm-up, and how long each run of them lasted
    // (gaps <= 300 ms joined), s. passes: how often a 'swap' twin came alongside.
    twin: decoyKind === 'ball' ? (() => {
      const ts = onTwinT.filter((t) => t > WARMUP_MS).sort((a, b) => a - b), eps = [];
      let a = null, b = null;
      for (const t of ts) { if (a !== null && t - b > EP_GAP_MS) { eps.push((b - a + 33) / 1000); a = null; } if (a === null) a = t; b = t; }
      if (a !== null) eps.push((b - a + 33) / 1000);
      return { onTwin: ts.length, episodes: eps, passes: decoy.stats()?.escorts ?? null };
    })() : null,
    camera: moving ? { ...st.camera, inView: viewTicks ? inView / viewTicks : null } : null,
    lastError: st.lastError, // the driver swallows detector errors: a non-null here means a broken run
    wallMs,
  };
}

/** Lock-on episodes in seconds, from [tCapture, err] sorted by time. */
export function episodes(seen) {
  const out = [];
  let start = null, lastBad = null;
  for (const [t, e] of seen) {
    if (e > OUT_M) {
      if (start !== null && t - lastBad > EP_GAP_MS) { out.push((lastBad - start + 33) / 1000); start = null; }
      if (start === null) start = t;
      lastBad = t;
    } else if (e < BACK_M && start !== null) {
      out.push((lastBad - start + 33) / 1000); start = null;
    }
  }
  if (start !== null) out.push((lastBad - start + 33) / 1000);
  return out;
}

function median(a) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** The 30 Grounding DINO live recordings (open loop). */
export const GDINO_RECORDINGS = ['', 'alts/', 'localcheck/'].flatMap((dir) => {
  const base = new URL(`../data/recordings/${dir}`, import.meta.url);
  return readdirSync(base).filter((f) => f.endsWith('.json')).map((f) => new URL(f, base));
});

export function runReplayRegression(patch = {}) {
  return GDINO_RECORDINGS.map((u) => {
    const rec = JSON.parse(readFileSync(u, 'utf8'));
    const rows = replayRecording(rec, patch);
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    return { file: u.pathname.split('/data/recordings/')[1], adaptive: by.adaptive.rmse, rewind: by.rewind.rmse };
  });
}

// ------------------------------------------------------------------- CLI
const cm = (m) => (Number.isFinite(m) ? (m * 100).toFixed(1) : '-');
const lpad = (s, k) => String(s).padStart(k);

function parseArgs(argv) {
  const o = { profile: 'vlm', seeds: [1, 2, 3, 4, 5], seconds: 60, patch: {}, json: null, replay: false, quiet: false, stress: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[i + 1];
    if (a === '--profile') { o.profile = v; i++; }
    else if (a === '--seeds') { o.seeds = v.split(',').map(Number); i++; }
    else if (a === '--seconds') { o.seconds = Number(v); i++; }
    else if (a === '--patch') { o.patch = JSON.parse(v); i++; }
    else if (a === '--json') { o.json = v; i++; }
    else if (a === '--stress') { o.stress = v.split(',').filter(Boolean); i++; }
    else if (a === '--twin-style') { o.twinStyle = JSON.parse(v); i++; }
    else if (a === '--twin-rate') { o.twinRate = Number(v); i++; }
    else if (a === '--twin-bias') { o.twinBias = Number(v); i++; }
    else if (a === '--twin-motion') { o.twinMotion = v.startsWith('{') ? JSON.parse(v) : v; i++; }
    else if (a === '--replay') o.replay = true;
    else if (a === '--quiet') o.quiet = true;
    else throw new Error(`unknown flag ${a}`);
  }
  return o;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const o = parseArgs(process.argv.slice(2));
  if (o.replay) {
    const rows = runReplayRegression(o.patch);
    if (!o.quiet) for (const r of rows) console.log(`${r.file.padEnd(40)}${lpad(cm(r.adaptive), 8)}${lpad(cm(r.rewind), 8)}`);
    console.log(`replay, 30 Grounding DINO recordings: adaptive median ${cm(median(rows.map((r) => r.adaptive)))} cm, rewind median ${cm(median(rows.map((r) => r.rewind)))} cm`);
    if (o.json) writeFileSync(o.json, JSON.stringify(rows, null, 2));
  } else {
    const rows = o.seeds.map((seed) => runPerceptionBench({ profile: o.profile, seed, seconds: o.seconds, patch: o.patch, stress: o.stress, twinStyle: o.twinStyle ?? null, twinRate: o.twinRate ?? 0.1, twinBias: o.twinBias ?? null, twinMotion: o.twinMotion ?? 'wander' }));
    for (const r of rows) if (r.lastError) console.error(`seed ${r.seed}: driver error: ${r.lastError}`);
    console.log(`\nPerception bench: profile ${o.profile}, ${o.seconds} s closed loop, sim time${o.stress.length ? `, stress ${o.stress.join('+')}` : ''}${Object.keys(o.patch).length ? `, patch ${JSON.stringify(o.patch)}` : ''}`);
    console.log(`${'seed'.padEnd(6)}${lpad('adapt', 8)}${lpad('rewind', 8)}${lpad('naive', 8)}${lpad('>1m s', 7)}${lpad('good', 6)}${lpad('out', 6)}${lpad('lock#', 7)}${lpad('lock s', 8)}${lpad('med', 6)}${lpad('max', 6)}${lpad('det out', 9)}${lpad('wall s', 8)}`);
    for (const r of rows) {
      console.log(`${String(r.seed).padEnd(6)}${lpad(cm(r.adaptive), 8)}${lpad(cm(r.rewind), 8)}${lpad(cm(r.naive), 8)}${lpad(r.over1s.toFixed(1), 7)}${lpad(r.good, 6)}${lpad(r.out, 6)}${lpad(r.lockCount, 7)}${lpad(r.lockTotalS.toFixed(1), 8)}${lpad(r.lockMedS.toFixed(1), 6)}${lpad(r.lockMaxS.toFixed(1), 6)}${lpad(r.detOutliers, 9)}${lpad((r.wallMs / 1000).toFixed(1), 8)}`);
    }
    const med = (k) => median(rows.map((r) => r[k]));
    console.log(`${'median'.padEnd(6)}${lpad(cm(med('adaptive')), 8)}${lpad(cm(med('rewind')), 8)}${lpad(cm(med('naive')), 8)}${lpad(med('over1s').toFixed(1), 7)}${lpad(med('good'), 6)}${lpad(med('out'), 6)}${lpad(med('lockCount'), 7)}${lpad(med('lockTotalS').toFixed(1), 8)}`);
    if (rows[0].camera) {
      // Moving camera: how far the pose the robot used was from the truth, and how often the ball was in view.
      const c = (r) => r.camera;
      const turning = rows.some((r) => c(r).yawErrDeg);
      console.log(`camera: pose error p50 / p95 / max (cm), ball in view, registered frames${turning ? ', heading error p50 / p95 (deg)' : ''}`);
      const yaw = (r) => (c(r).yawErrDeg ? `${lpad(c(r).yawErrDeg.p50.toFixed(2), 7)}${lpad(c(r).yawErrDeg.p95.toFixed(2), 7)}` : '');
      for (const r of rows) console.log(`  ${String(r.seed).padEnd(4)}${lpad(cm(c(r).poseErrM.p50), 7)}${lpad(cm(c(r).poseErrM.p95), 7)}${lpad(cm(c(r).poseErrM.max), 7)}${lpad((100 * c(r).inView).toFixed(0) + '%', 7)}${lpad(c(r).map ? `${c(r).map.registered}/${c(r).frames}` : '-', 12)}${yaw(r)}`);
    }
    const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
    console.log(`${'total'.padEnd(6)}${lpad('', 24)}${lpad(sum('over1s').toFixed(1), 7)}${lpad(sum('good'), 6)}${lpad(sum('out'), 6)}${lpad(sum('lockCount'), 7)}${lpad(sum('lockTotalS').toFixed(1), 8)}`);
    if (o.json) writeFileSync(o.json, JSON.stringify({ opts: o, rows }, null, 2));
  }
}
