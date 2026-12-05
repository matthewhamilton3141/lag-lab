// The local camera in 3D, from pixels (world.dims 3, sensors.fast.source 'live'): every
// capture renders what the camera sees (src/live/scene3d.js), the blob detector finds the
// ball (src/live/detect3d.js), and the reading reaches the robot the sensor's latency later,
// with jitter, as in the sim. Used by the playground and by `scripts/vision3d.mjs loop`.
//
//   const px = createPixels3d({ world });
//   world.step(); px.tick();          // once per tick, after the step
//   px.last()                         // { t, frame, det, hint } of the newest capture
//   px.seen()                         // { t, det, detB } of the newest capture the robot has received
//
// Second camera (world.camera3d2, e.g. SIDE_CAMERA3D): each capture renders both views. When
// both find the ball and their lines of sight pass within GAP_M of each other, the two
// readings are fused by their covariances (src/live/stereo3d.js) into one, sharp in every
// direction; otherwise the one that found it (or the first camera's) goes alone.
//
// Look-alike (world.decoy3d: {} or options over DECOY3D_DEFAULTS, src/sim/decoy3d.js): a second
// ball, rendered in every frame. One camera takes the blob nearest where the estimate would
// appear (detect3d's hint). Two cameras pair every blob in one picture with every blob in the
// other whose lines of sight meet, fuse each pair, and take the fused point nearest the
// estimate, in 3D: both fused points are sharp, so a decoy 1 m away is 1 m away.
//
// noise: true is the exact per-pixel noise the benches use; 'table' is the same size of noise
// from a precomputed table, about 10 times faster, for the browser.

import { createPinhole } from './camera3d.js';
import { renderFrame3d, BALL3D } from './scene3d.js';
import { detect3d, detectAll3d } from './detect3d.js';
import { createDecoy3d } from '../sim/decoy3d.js';
import { createSchedule } from '../sim/sensors.js';
import { streamFor } from '../sim/rng.js';
import { fuse3d, rayGap } from './stereo3d.js';

const GAP_M = 0.3; // lines of sight further apart than this are not the same ball

/** The pixel camera's mount: 6 m up on the near wall, 120 degrees wide, so 95% of the room is
 * in view (at the sim's 4 m and 100 degrees it is 59%, and the ball keeps leaving the picture). */
export const WIDE_CAMERA3D = { pos: [10, -1, 6], lookAt: [10, 5, 0], hfovDeg: 120 };

/** A second camera (world.camera3d2) for the wide one: on the right-hand wall, so its lines of
 * sight cross the first camera's at near right angles. Chosen by `vision3d.mjs stereo-calib`. */
export const SIDE_CAMERA3D = { pos: [21, 6, 6], lookAt: [9, 6, 0], hfovDeg: 110 };

/** The camera a config describes (world.camera3d, or world.camera3d2 for the second). */
export function cameraFor(cfg, key = 'camera3d') {
  const c = cfg.world[key];
  if (key !== 'camera3d' && !c) return null;
  return createPinhole({ pos: c?.pos ?? [10, -1, 4], lookAt: c?.lookAt, hfovDeg: c?.hfovDeg });
}

/** Which cameras a config mounts: a new key means a new driver. */
export const pixelsKey = (cfg) => JSON.stringify([cfg.world.camera3d ?? {}, cfg.world.camera3d2 ?? null, cfg.world.decoy3d ?? null]);

export function createPixels3d({ world, noise = true, sensor = 'fast' }) {
  const pk0 = world.peek();
  const seed = pk0.config.seed;
  const cam = cameraFor(pk0.config);
  const camB = cameraFor(pk0.config, 'camera3d2');
  const camKey = pixelsKey(pk0.config);
  const clock = createSchedule(sensor);
  const lat = streamFor(seed, 'vision3d:latency');
  const pending = [];
  const stats = { frames: 0, found: 0, both: 0, apart: 0, onDecoy: 0, ambiguous: 0 };
  const dcfg = pk0.config.world.decoy3d;
  const decoy = dcfg ? createDecoy3d(pk0.config, seed, dcfg === true ? {} : dcfg) : null;
  let last = null, seen = null;
  const wrongT = []; // capture times of readings nearer the look-alike than the target (last 2 s)

  function tick() {
    const pk = world.peek();
    const t = pk.t;
    const sp = pk.config.sensors[sensor];
    decoy?.step(10, pk.truth);
    const dState = decoy?.state() ?? null;
    // Due readings first (they reach the robot now), then this tick's capture.
    for (let j = pending.length - 1; j >= 0; j--) {
      const p = pending[j];
      if (p.tArrive > t) continue;
      world.inject(p.m); pending.splice(j, 1);
      if (!seen || p.m.tCapture > seen.t) seen = { t: p.m.tCapture, det: p.det, detB: p.detB };
    }
    if (sp.source !== 'live' || !clock.due(t, sp.rateHz ?? 30, sp.enabled !== false)) return;
    stats.frames++;
    const balls = dState ? [pk.truth, dState] : [pk.truth];
    const frame = renderFrame3d({ cam, world: pk.config.world, balls, seed, t, noise });
    const hint = pk.est ? { x: pk.est.x, y: pk.est.y, z: pk.est.z ?? 1 } : null;
    let det = detect3d(frame, cam, { radiusM: BALL3D.radiusM, hint });
    let frameB = null, detB = null, gap = null, r = det;
    if (camB) {
      frameB = renderFrame3d({ cam: camB, world: pk.config.world, balls, seed: seed + 7777, t, noise });
      detB = detect3d(frameB, camB, { radiusM: BALL3D.radiusM, hint });
      r = det ?? detB;
      const as = detectAll3d(frame, cam, { radiusM: BALL3D.radiusM }), bs = detectAll3d(frameB, camB, { radiusM: BALL3D.radiusM });
      let best = null, nPairs = 0;
      for (const a of as) {
        for (const b of bs) {
          const g = rayGap(cam.pos, a, camB.pos, b).gapM;
          if (!(g <= GAP_M)) continue;
          nPairs++;
          const f = fuse3d([a, b]);
          const score = hint ? Math.hypot(f.x - hint.x, f.y - hint.y, f.z - hint.z) : g;
          if (!best || score < best.score) best = { a, b, g, f, score };
        }
      }
      // No estimate yet and two balls that both fit: which is the target is not this camera's
      // to say. Send nothing; the first remote answer starts the track.
      if (best && !hint && nPairs > 1) { det = best.a; detB = best.b; r = null; stats.ambiguous++; }
      else if (best) { det = best.a; detB = best.b; gap = best.g; r = best.f; stats.both++; }
      else if (det && detB) { gap = rayGap(cam.pos, det, camB.pos, detB).gapM; r = det; stats.apart++; }
    }
    const tr = pk.truth;
    const onIt = (p) => Boolean(p && dState && Math.hypot(p.x - dState.x, p.y - dState.y, p.z - dState.z) < Math.hypot(p.x - tr.x, p.y - tr.y, p.z - tr.z));
    const wrong = onIt(r);
    if (wrong) { stats.onDecoy++; wrongT.push(t); }
    while (wrongT.length && wrongT[0] < t - 2000) wrongT.shift();
    const zl = lat.normal();
    if (r) {
      stats.found++;
      pending.push({ tArrive: t + Math.max(0, Math.round((sp.latencyMs ?? 40) + (sp.jitterMs ?? 15) * zl)),
        m: { sensor, tCapture: t, x: r.x, y: r.y, z: r.z, sigma: r.sigma, cov: r.cov, ...(wrong ? { wrong } : {}) }, det, detB });
    }
    last = { t, frame, det, hint, frameB, detB, gap, reading: r, decoy: dState, decoyPhase: decoy?.phase() ?? null,
      wrong, wrongA: onIt(det), wrongB: onIt(detB) };
  }

  return { cam, camB, camKey, tick, decoy: () => decoy?.state() ?? null, last: () => last, seen: () => seen, wrong: () => new Set(wrongT), stats: () => ({ ...stats }), pending: () => pending.map((p) => ({ ...p.m, tArrive: p.tArrive })) };
}
