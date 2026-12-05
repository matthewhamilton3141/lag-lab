// 3D from real pixels (world.dims 3): a pinhole camera renders the flying ball
// (src/live/scene3d.js), the cheap local detector finds it, and the blob becomes a 3D
// reading: direction from the centroid, distance from apparent size (src/live/detect3d.js).
//
//   node scripts/vision3d.mjs calib [--n 4000]
//     Random ball positions in the room: how big is the error across the line of sight and
//     along it, by range? And does depth error really grow with range^2, as the sim's
//     cameras assume (src/sim/sensors.js measure3d)?
//   node scripts/vision3d.mjs remote-calib --url http://127.0.0.1:8765 [--n 300] [--scale 2] [--q 'a black ball']
//     The same random balls, sent to the GPU detector (remote/server.py) as PNG frames
//     (upscaled --scale times). Its best box becomes a 3D reading the same way: direction
//     from the box centre, distance from the box size (radius = (w + h) / 4). Detection
//     rate, errors by range, and how big its boxes are against the ball's true size.
//   node scripts/vision3d.mjs live [motion] --url http://127.0.0.1:8765 [--seed 1] [--seconds 60]
//        [--scale 1] [--q 'a black ball'] [--patch '{json}'] [--json out.json]
//     Real time, like split-brain.mjs: the local camera from rendered frames (as in loop),
//     and the REMOTE from the real GPU model: frames sent as PNG at the slow sensor's rate
//     (one in flight at a time), each answer's best box turned into a 3D reading by size
//     (fromBox) and injected when it really arrives.
//   node scripts/vision3d.mjs stereo-calib [--n 3000] [--camB '{"pos":[21,6,6],"lookAt":[9,6,0],"hfovDeg":110}']
//     A second camera (src/live/stereo3d.js): random balls in the room, seen by the wide camera
//     and by camera B. Coverage (both / one / neither), and the 3D error of one camera alone
//     (distance from size), of the two fused by their covariances, and of the rays alone
//     (triangulated, size ignored), by range from the first camera.
//   node scripts/vision3d.mjs loop [motion] [--seeds 1,2,3] [--seconds 60] [--patch '{json}'] [--twin]
//     --twin: a look-alike flies too (src/sim/decoy3d.js), riding in front of the target on
//     camera 1's line of sight now and then; counts readings nearer it than the target.
//     Closed loop: the 3D world with the LOCAL sensor replaced by rendered frames + the
//     detector (40 ms late, like the sim's), the remote still simulated. Every estimator,
//     against the same world with the simulated local sensor.

import { createPinhole } from '../src/live/camera3d.js';
import { renderFrame3d, BALL3D } from '../src/live/scene3d.js';
import { detect3d, fromBlob, fromBox, DETECT3D_DEFAULTS } from '../src/live/detect3d.js';
import { writeFileSync } from 'node:fs';
import { encodeGrayPng } from '../src/live/png.js';
import { createWorld } from '../src/sim/world.js';
import { createPixels3d, WIDE_CAMERA3D, SIDE_CAMERA3D } from '../src/live/pixels3d.js';
import { fuse3d, rayGap } from '../src/live/stereo3d.js';
import { createSchedule } from '../src/sim/sensors.js';
import { DEFAULTS, ESTIMATORS, mergeConfig } from '../src/contracts.js';
import { makeRng, streamFor } from '../src/sim/rng.js';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const mode = args[0] ?? 'calib';
const WORLD = { width: 20, height: 12, depth: 6 };
// The pixel camera: world.camera3d (pos, lookAt, hfovDeg). This bench mounts it higher and
// wider than the 3D sim's default (6 m up, 120 degrees: 95% of the room in view, against 59%
// at 4 m and 100 degrees), and the simulated cameras it compares against sit in the same spot.
export const WIDE = { world: { camera3d: WIDE_CAMERA3D } };
const camFor = (cfg) => createPinhole({ pos: cfg.world.camera3d?.pos ?? [10, -1, 4], lookAt: cfg.world.camera3d?.lookAt, hfovDeg: cfg.world.camera3d?.hfovDeg });
const CAM_CFG = mergeConfig(DEFAULTS, WIDE);

if (mode === 'calib') calib();
else if (mode === 'loop') loop();
else if (mode === 'remote-calib') await remoteCalib();
else if (mode === 'stereo-calib') stereoCalib();
else if (mode === 'live') await live();
else throw new Error('usage: vision3d.mjs calib | remote-calib | loop [motion]');

/** Upscale a gray frame k times (nearest), as the live driver does for the VLM (camera.remoteScale). */
function upscale(f, k) {
  if (k === 1) return f;
  const w = f.width * k, h = f.height * k, d = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d[y * w + x] = f.data[Math.floor(y / k) * f.width + Math.floor(x / k)];
  return { width: w, height: h, data: d };
}

async function remoteCalib() {
  const url = opt('--url', 'http://127.0.0.1:8765').replace(/\/$/, '');
  const n = Number(opt('--n', 300)), k = Number(opt('--scale', 1)), q = opt('--q', 'a black ball');
  const health = await (await fetch(`${url}/health`)).json();
  const cam = camFor(CAM_CFG);
  const rng = makeRng(42);
  const rows = [];
  let tried = 0;
  while (rows.length < n && tried < n * 3) {
    tried++;
    const b = { x: 1 + rng.next() * 18, y: 1 + rng.next() * 10, z: BALL3D.radiusM + rng.next() * 5 };
    const p = cam.project(b);
    if (!(p.depth > 0) || p.u < 4 || p.u > cam.widthPx - 4 || p.v < 4 || p.v > cam.heightPx - 4) continue;
    const f = renderFrame3d({ cam, world: WORLD, ball: b, t: tried });
    const png = await encodeGrayPng(upscale(f, k));
    const t0 = performance.now();
    const res = await fetch(`${url}/detect?id=${tried}&t=${tried}&q=${encodeURIComponent(q)}`, { method: 'POST', body: png, headers: { 'content-type': 'image/png' } });
    const j = await res.json();
    const ms = performance.now() - t0;
    const range = Math.hypot(b.x - cam.pos[0], b.y - cam.pos[1], b.z - cam.pos[2]);
    // The ball's true radius in the picture, as fromBlob models it (an off-axis sphere looks
    // bigger: equal-area radius f alpha / cos^1.5 theta), so a fit maps boxes onto exactly
    // what fromBlob expects.
    const ray = cam.ray(p.u, p.v);
    const cosT = ray[0] * cam.forward[0] + ray[1] * cam.forward[1] + ray[2] * cam.forward[2];
    const trueR = (cam.f * Math.asin(BALL3D.radiusM / Math.hypot(b.x - cam.pos[0], b.y - cam.pos[1], b.z - cam.pos[2]))) / cosT ** 1.5;
    const det = j.dets?.[0];
    const row = { range, trueR, ms, found: false };
    if (det) {
      const cx = det.cx / k, cy = det.cy / k, rBox = (det.w + det.h) / 4 / k;
      const onBall = Math.hypot(cx - p.u, cy - p.v) <= Math.max(3, 1.5 * trueR);
      row.found = onBall;
      row.ratio = rBox / trueR;
      if (onBall) {
        const d = fromBlob({ cx, cy, area: Math.PI * rBox * rBox }, cam, BALL3D.radiusM);
        const u = [(b.x - cam.pos[0]) / range, (b.y - cam.pos[1]) / range, (b.z - cam.pos[2]) / range];
        const e = [d.x - b.x, d.y - b.y, d.z - b.z];
        row.along = e[0] * u[0] + e[1] * u[1] + e[2] * u[2];
        row.across = Math.sqrt(Math.max(0, e[0] ** 2 + e[1] ** 2 + e[2] ** 2 - row.along ** 2));
        row.rBox = rBox; row.cx = cx; row.cy = cy; row.u = u; row.b = b;
      }
    }
    rows.push(row);
  }
  // Box size against the true size: a detector's boxes are not tight. Predict the true radius
  // from the box's, trueR = a rBox + b (regressing true on box, the direction we use it in,
  // so noisy boxes don't bias it), fitted on the even frames; the corrected range is judged
  // on the odd ones only (held out).
  const ratios = rows.filter((r) => r.found).map((r) => r.ratio).sort((a, b) => a - b);
  const kBox = ratios.length ? ratios[ratios.length >> 1] : 1;
  const fitRows = rows.filter((r, i) => r.found && i % 2 === 0);
  const mx = fitRows.reduce((s2, r) => s2 + r.rBox, 0) / fitRows.length, my = fitRows.reduce((s2, r) => s2 + r.trueR, 0) / fitRows.length;
  const sxy = fitRows.reduce((s2, r) => s2 + (r.rBox - mx) * (r.trueR - my), 0), sxx = fitRows.reduce((s2, r) => s2 + (r.rBox - mx) ** 2, 0);
  const fa = sxy / sxx, fb = my - fa * mx;
  rows.forEach((r, i) => { r.test = i % 2 === 1; });
  for (const r of rows) {
    if (!r.found) continue;
    const d = fromBlob({ cx: r.cx, cy: r.cy, area: Math.PI * Math.max(0.3, fa * r.rBox + fb) ** 2 }, cam, BALL3D.radiusM);
    const e = [d.x - r.b.x, d.y - r.b.y, d.z - r.b.z];
    r.alongC = e[0] * r.u[0] + e[1] * r.u[1] + e[2] * r.u[2];
  }
  const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
  console.log(`\n${health.model}: ${rows.length} frames (${cam.widthPx * k} x ${cam.heightPx * k}, query "${q}"), median ${ms[ms.length >> 1].toFixed(0)} ms per frame`);
  console.log(`box radius / true radius: median ${kBox.toFixed(2)} (IQR ${ratios[ratios.length >> 2]?.toFixed(2)}-${ratios[(3 * ratios.length) >> 2]?.toFixed(2)}); fit on even frames: true r = ${fa.toFixed(3)} x box r + ${fb.toFixed(2)} px`);
  console.log('range m  frames  found  across cm  along cm  bias cm  | corrected, odd frames only: along cm  bias cm');
  for (let lo = 2; lo < 16; lo += 2) {
    const rs = rows.filter((r) => r.range >= lo && r.range < lo + 2);
    if (!rs.length) continue;
    const f = rs.filter((r) => r.found);
    const rms = (xs) => (xs.length ? 100 * Math.sqrt(xs.reduce((a, v) => a + v * v, 0) / xs.length) : NaN);
    const mean = (xs) => (xs.length ? (100 * xs.reduce((a, v) => a + v, 0)) / xs.length : NaN);
    console.log(`${String(lo).padStart(2)}-${String(lo + 2).padEnd(3)} ${String(rs.length).padStart(7)} ${String(f.length).padStart(6)} ${rms(f.map((r) => r.across)).toFixed(1).padStart(10)} ${rms(f.map((r) => r.along)).toFixed(1).padStart(9)} ${mean(f.map((r) => r.along)).toFixed(1).padStart(8)}  | ${rms(f.filter((r) => r.test).map((r) => r.alongC)).toFixed(1).padStart(34)} ${mean(f.filter((r) => r.test).map((r) => r.alongC)).toFixed(1).padStart(8)}`);
  }
}

function calib() {
  const n = Number(opt('--n', 4000));
  const cam = camFor(CAM_CFG);
  const rng = makeRng(42);
  const bins = new Map(); // range bin (m) -> { n, lat2, dep2, depBias, miss }
  let seen = 0, missed = 0;
  for (let i = 0; i < n; i++) {
    const b = { x: 1 + rng.next() * 18, y: 1 + rng.next() * 10, z: BALL3D.radiusM + rng.next() * 5 };
    const p = cam.project(b);
    if (!(p.depth > 0) || p.u < 4 || p.u > cam.widthPx - 4 || p.v < 4 || p.v > cam.heightPx - 4) continue;
    seen++;
    const f = renderFrame3d({ cam, world: WORLD, ball: b, t: i });
    const d = detect3d(f, cam, { radiusM: BALL3D.radiusM, hint: b });
    const range = Math.hypot(b.x - cam.pos[0], b.y - cam.pos[1], b.z - cam.pos[2]);
    const key = Math.min(14, Math.floor(range / 2) * 2);
    if (!bins.has(key)) bins.set(key, { n: 0, lat2: 0, dep2: 0, depBias: 0, miss: 0, pred: 0 });
    const s = bins.get(key);
    if (!d) { missed++; s.miss++; continue; }
    const u = [(b.x - cam.pos[0]) / range, (b.y - cam.pos[1]) / range, (b.z - cam.pos[2]) / range];
    const e = [d.x - b.x, d.y - b.y, d.z - b.z];
    const along = e[0] * u[0] + e[1] * u[1] + e[2] * u[2];
    const across2 = e[0] ** 2 + e[1] ** 2 + e[2] ** 2 - along * along;
    s.n++; s.lat2 += across2 / 2; s.dep2 += along * along; s.depBias += along; s.pred += d.cov ? Math.sqrt(quad(d.cov, u)) : 0;
  }
  const sim = (r) => DEFAULTS.sensors.fast.depthNoiseM * (r / (DEFAULTS.world.camera3d.rangeRefM ?? 8)) ** 2;
  console.log(`\n3D from pixels: ${seen} balls in view, ${missed} not found. Errors of the reading, cm (RMS).`);
  console.log('range m   n   across   along  along bias  along claimed  sim local camera assumes');
  for (const k of [...bins.keys()].sort((a, b) => a - b)) {
    const s = bins.get(k);
    if (!s.n) continue;
    const mid = k + 1;
    console.log(`${String(k).padStart(2)}-${String(k + 2).padEnd(3)} ${String(s.n).padStart(5)} ${(100 * Math.sqrt(s.lat2 / s.n)).toFixed(1).padStart(7)} ${(100 * Math.sqrt(s.dep2 / s.n)).toFixed(1).padStart(7)} ${(100 * s.depBias / s.n).toFixed(1).padStart(10)} ${(100 * s.pred / s.n).toFixed(1).padStart(13)} ${(100 * sim(mid)).toFixed(1).padStart(13)}`);
  }
}

function stereoCalib() {
  const n = Number(opt('--n', 3000));
  const A = camFor(CAM_CFG);
  const bCfg = JSON.parse(opt('--camB', JSON.stringify(SIDE_CAMERA3D)));
  const B = createPinhole({ pos: bCfg.pos, lookAt: bCfg.lookAt, hfovDeg: bCfg.hfovDeg });
  const rng = makeRng(43);
  const inView = (cam, b) => { const p = cam.project(b); return p.depth > 0 && p.u >= 4 && p.u <= cam.widthPx - 4 && p.v >= 4 && p.v <= cam.heightPx - 4; };
  const cover = { both: 0, a: 0, b: 0, none: 0 };
  const bins = new Map();
  const gaps = [];
  for (let i = 0; i < n; i++) {
    const b = { x: 1 + rng.next() * 18, y: 1 + rng.next() * 10, z: BALL3D.radiusM + rng.next() * 5 };
    const da = inView(A, b) ? detect3d(renderFrame3d({ cam: A, world: WORLD, ball: b, t: i }), A, { radiusM: BALL3D.radiusM, hint: b }) : null;
    const db = inView(B, b) ? detect3d(renderFrame3d({ cam: B, world: WORLD, ball: b, t: i + 7919 }), B, { radiusM: BALL3D.radiusM, hint: b }) : null;
    cover[da && db ? 'both' : da ? 'a' : db ? 'b' : 'none']++;
    if (!da || !db) continue;
    const err = (r) => Math.hypot(r.x - b.x, r.y - b.y, r.z - b.z);
    const f = fuse3d([da, db]);
    const g = rayGap(A.pos, da, B.pos, db);
    gaps.push(g.gapM);
    const range = Math.hypot(b.x - A.pos[0], b.y - A.pos[1], b.z - A.pos[2]);
    const key = Math.min(14, Math.floor(range / 2) * 2);
    if (!bins.has(key)) bins.set(key, { n: 0, a: 0, b: 0, f: 0, ray: 0, claim: 0 });
    const s = bins.get(key);
    s.n++; s.a += err(da) ** 2; s.b += err(db) ** 2; s.f += err(f) ** 2;
    s.ray += Math.hypot(g.mid[0] - b.x, g.mid[1] - b.y, g.mid[2] - b.z) ** 2;
    s.claim += f.cov[0][0] + f.cov[1][1] + f.cov[2][2];
  }
  const pct = (k) => `${((100 * cover[k]) / n).toFixed(0)}%`;
  gaps.sort((x, y) => x - y);
  console.log(`\nTwo cameras: A ${JSON.stringify(WIDE_CAMERA3D)}, B ${JSON.stringify(bCfg)}`);
  console.log(`${n} random balls: both cameras find it ${pct('both')}, only A ${pct('a')}, only B ${pct('b')}, neither ${pct('none')}`);
  console.log(`gap between the two lines of sight: median ${(100 * gaps[gaps.length >> 1]).toFixed(1)} cm, 99th pct ${(100 * gaps[Math.floor(gaps.length * 0.99)]).toFixed(1)} cm`);
  console.log('3D error, cm RMS, balls both cameras found, by range from A:');
  console.log('range m      n   A alone   B alone   fused   rays only   fused claims');
  for (const k of [...bins.keys()].sort((x, y) => x - y)) {
    const s = bins.get(k), r = (v) => (100 * Math.sqrt(v / s.n)).toFixed(1).padStart(8);
    console.log(`${String(k).padStart(2)}-${String(k + 2).padEnd(3)} ${String(s.n).padStart(7)}  ${r(s.a)}  ${r(s.b)}  ${r(s.f)}  ${r(s.ray)}     ${r(s.claim)}`);
  }
}

function quad(C, u) { let q = 0; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) q += u[i] * C[i][j] * u[j]; return q; }

function loop() {
  const motion = args[1] && !args[1].startsWith('--') ? args[1] : 'wander';
  const seeds = opt('--seeds', '1,2,3').split(',').map(Number);
  const seconds = Number(opt('--seconds', 60));
  const patch = JSON.parse(opt('--patch', '{}'));
  let base = mergeConfig(mergeConfig(WIDE, { world: { dims: 3 }, target: { motion } }), motion === 'throw' ? { estimators: { maxSpeedMps: 12 } } : {});
  base = mergeConfig(base, patch);
  if (args.includes('--twin')) base = mergeConfig(base, { world: { decoy3d: {} } });
  const ids = ESTIMATORS.map((e) => e.id);
  const run = (pixels) => {
    const acc = Object.fromEntries(ids.map((id) => [id, []]));
    let frames = 0, found = 0, onDecoy = 0;
    for (const seed of seeds) {
      const cfg = mergeConfig(base, { seed, ...(pixels ? { sensors: { fast: { source: 'live' } } } : {}) });
      const w = createWorld(cfg);
      const px = pixels ? createPixels3d({ world: w }) : null;
      const ticks = Math.floor((seconds * 1000) / 10);
      for (let i = 0; i < ticks; i++) {
        w.step();
        px?.tick();
        const t = w.peek().t;
        if (t < 2000) continue;
        const s = w.sample();
        for (const id of ids) if (s.err[id] != null) acc[id].push(s.err[id]);
      }
      if (px) { frames += px.stats().frames; found += px.stats().found; onDecoy += px.stats().onDecoy; }
    }
    const rmse = Object.fromEntries(ids.map((id) => [id, Math.sqrt(acc[id].reduce((a, v) => a + v * v, 0) / Math.max(1, acc[id].length))]));
    return { rmse, frames, found, onDecoy };
  };
  const simRun = run(false), pixRun = run(true);
  console.log(`\n3D closed loop, ${motion}, seeds ${seeds.join(',')} x ${seconds} s: estimate rmse, cm`);
  console.log(`local camera from pixels: ball found in ${pixRun.found} of ${pixRun.frames} frames${base.world.decoy3d ? `, ${pixRun.onDecoy} readings (${((100 * pixRun.onDecoy) / Math.max(1, pixRun.found)).toFixed(1)}%) nearer the look-alike than the target` : ''}`);
  console.log('estimator           simulated local   local from pixels');
  for (const e of ESTIMATORS) console.log(`${e.label.padEnd(20)}${(100 * simRun.rmse[e.id]).toFixed(1).padStart(16)}${(100 * pixRun.rmse[e.id]).toFixed(1).padStart(20)}`);
}

async function live() {
  const motion = args[1] && !args[1].startsWith('--') ? args[1] : 'wander';
  const url = opt('--url', 'http://127.0.0.1:8765').replace(/\/$/, '');
  const seed = Number(opt('--seed', 1)), seconds = Number(opt('--seconds', 60));
  const k = Number(opt('--scale', 1)), q = opt('--q', 'a black ball');
  const health = await (await fetch(`${url}/health`)).json();
  let cfg = mergeConfig(mergeConfig(WIDE, { seed, world: { dims: 3 }, target: { motion }, sensors: { fast: { source: 'live' }, slow: { source: 'live' } } }),
    motion === 'throw' ? { estimators: { maxSpeedMps: 12 } } : {});
  cfg = mergeConfig(cfg, JSON.parse(opt('--patch', '{}')));
  const w = createWorld(cfg);
  const C = w.peek().config;
  const cam = camFor(C);
  const fastClock = createSchedule('fast'), slowClock = createSchedule('slow');
  const lat = streamFor(seed, 'vision3d:latency');
  const pending = [];
  const ids = ESTIMATORS.map((e) => e.id);
  const err = Object.fromEntries(ids.map((id) => [id, []]));
  const st = { frames: 0, found: 0, sent: 0, answered: 0, onBall: 0, rtt: [], remoteErr: [], remoteAlong: [], remoteAcross: [] };
  let inFlight = 0;
  const truthAt = new Map();
  const ticks = Math.floor((seconds * 1000) / 10);
  const start = performance.now();
  let done = 0;
  while (done < ticks) {
    const due = Math.min(ticks, Math.floor((performance.now() - start) / 10));
    while (done < due) {
      w.step(); done++;
      const pk = w.peek();
      const t = pk.t;
      truthAt.set(t, pk.truth); truthAt.delete(t - 5000);
      for (let j = pending.length - 1; j >= 0; j--) if (pending[j].tArrive <= t) { w.inject(pending[j].m); pending.splice(j, 1); }
      let frame = null;
      const render = () => (frame ??= renderFrame3d({ cam, world: C.world, ball: pk.truth, seed, t }));
      if (fastClock.due(t, C.sensors.fast.rateHz, C.sensors.fast.enabled)) {
        st.frames++;
        const hint = pk.est ? { x: pk.est.x, y: pk.est.y, z: pk.est.z ?? 1 } : null;
        const d = detect3d(render(), cam, { radiusM: BALL3D.radiusM, hint });
        const zl = lat.normal();
        if (d) {
          st.found++;
          pending.push({ tArrive: t + Math.max(0, Math.round(C.sensors.fast.latencyMs + C.sensors.fast.jitterMs * zl)),
            m: { sensor: 'fast', tCapture: t, x: d.x, y: d.y, z: d.z, sigma: d.sigma, cov: d.cov } });
        }
      }
      if (slowClock.due(t, C.sensors.slow.rateHz, C.sensors.slow.enabled) && inFlight < 1) {
        inFlight++; st.sent++;
        const tCap = t, sentAt = performance.now();
        encodeGrayPng(upscale(render(), k))
          .then((png) => fetch(`${url}/detect?id=${st.sent}&t=${tCap}&q=${encodeURIComponent(q)}`, { method: 'POST', body: png, headers: { 'content-type': 'image/png' } }))
          .then((r) => r.json())
          .then((j) => {
            st.answered++; st.rtt.push(performance.now() - sentAt);
            const det = j.dets?.[0];
            if (!det) return;
            const d = fromBox(det, cam, BALL3D.radiusM, { scale: k, model: health.model });
            const tr = truthAt.get(tCap);
            if (tr) {
              const e = Math.hypot(d.x - tr.x, d.y - tr.y, d.z - tr.z);
              st.remoteErr.push(e);
              if (e < 1) st.onBall++;
            }
            w.inject({ sensor: 'slow', tCapture: tCap, x: d.x, y: d.y, z: d.z, sigma: d.sigma, cov: d.cov });
          })
          .catch((e) => { st.error = String(e); })
          .finally(() => { inFlight--; });
      }
      if (t < 2000) continue;
      const smp = w.sample();
      for (const id of ids) if (smp.err[id] != null) err[id].push(smp.err[id]);
    }
    await new Promise((r) => setImmediate(r));
  }
  const rmse = (a) => 100 * Math.sqrt(a.reduce((x, v) => x + v * v, 0) / Math.max(1, a.length));
  const med = (a) => { const b = a.slice().sort((x, y) => x - y); return b[b.length >> 1]; };
  console.log(`\n3D live, ${motion}, seed ${seed}, ${seconds} s real time. Remote: ${health.model} (${cam.widthPx * k} x ${cam.heightPx * k}, "${q}")`);
  console.log(`local: ball found in ${st.found} of ${st.frames} frames | remote: ${st.answered} answers of ${st.sent} sent, rtt p50 ${med(st.rtt)?.toFixed(0)} ms, ${st.onBall} of ${st.remoteErr.length} boxes within 1 m of the ball, 3D error p50 ${(100 * (med(st.remoteErr) ?? NaN)).toFixed(0)} cm${st.error ? `, error ${st.error}` : ''}`);
  console.log('estimator           rmse cm');
  const out = {};
  for (const e of ESTIMATORS) { out[e.id] = rmse(err[e.id]); console.log(`${e.label.padEnd(20)}${out[e.id].toFixed(1).padStart(8)}`); }
  const jf = opt('--json', null);
  if (jf) writeFileSync(jf, JSON.stringify({ motion, seed, seconds, model: health.model, scale: k, q, patch: JSON.parse(opt('--patch', '{}')), rmse: out, stats: { ...st, rtt: undefined, remoteErr: undefined, rttP50: med(st.rtt), remoteErrP50: med(st.remoteErr) } }));
}
