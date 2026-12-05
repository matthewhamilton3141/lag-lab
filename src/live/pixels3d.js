// The local camera in 3D, from pixels (world.dims 3, sensors.fast.source 'live'): every
// capture renders what the camera sees (src/live/scene3d.js), the blob detector finds the
// ball (src/live/detect3d.js), and the reading reaches the robot the sensor's latency later,
// with jitter, as in the sim. Used by the playground and by `scripts/vision3d.mjs loop`.
//
//   const px = createPixels3d({ world });
//   world.step(); px.tick();          // once per tick, after the step
//   px.last()                         // { t, frame, det, hint } of the newest capture
//
// noise: true is the exact per-pixel noise the benches use; 'table' is the same size of noise
// from a precomputed table, about 10 times faster, for the browser.

import { createPinhole } from './camera3d.js';
import { renderFrame3d, BALL3D } from './scene3d.js';
import { detect3d } from './detect3d.js';
import { createSchedule } from '../sim/sensors.js';
import { streamFor } from '../sim/rng.js';

/** The pixel camera's mount: 6 m up on the near wall, 120 degrees wide, so 95% of the room is
 * in view (at the sim's 4 m and 100 degrees it is 59%, and the ball keeps leaving the picture). */
export const WIDE_CAMERA3D = { pos: [10, -1, 6], lookAt: [10, 5, 0], hfovDeg: 120 };

/** The camera a config describes (world.camera3d: pos, lookAt, hfovDeg). */
export function cameraFor(cfg) {
  const c = cfg.world.camera3d ?? {};
  return createPinhole({ pos: c.pos ?? [10, -1, 4], lookAt: c.lookAt, hfovDeg: c.hfovDeg });
}

export function createPixels3d({ world, noise = true, sensor = 'fast' }) {
  const pk0 = world.peek();
  const seed = pk0.config.seed;
  const cam = cameraFor(pk0.config);
  const camKey = JSON.stringify(pk0.config.world.camera3d ?? {});
  const clock = createSchedule(sensor);
  const lat = streamFor(seed, 'vision3d:latency');
  const pending = [];
  const stats = { frames: 0, found: 0 };
  let last = null;

  function tick() {
    const pk = world.peek();
    const t = pk.t;
    const sp = pk.config.sensors[sensor];
    // Due readings first (they reach the robot now), then this tick's capture.
    for (let j = pending.length - 1; j >= 0; j--) if (pending[j].tArrive <= t) { world.inject(pending[j].m); pending.splice(j, 1); }
    if (sp.source !== 'live' || !clock.due(t, sp.rateHz ?? 30, sp.enabled !== false)) return;
    stats.frames++;
    const frame = renderFrame3d({ cam, world: pk.config.world, ball: pk.truth, seed, t, noise });
    const hint = pk.est ? { x: pk.est.x, y: pk.est.y, z: pk.est.z ?? 1 } : null;
    const det = detect3d(frame, cam, { radiusM: BALL3D.radiusM, hint });
    const zl = lat.normal();
    if (det) {
      stats.found++;
      pending.push({ tArrive: t + Math.max(0, Math.round((sp.latencyMs ?? 40) + (sp.jitterMs ?? 15) * zl)),
        m: { sensor, tCapture: t, x: det.x, y: det.y, z: det.z, sigma: det.sigma, cov: det.cov } });
    }
    last = { t, frame, det, hint };
  }

  return { cam, camKey, tick, last: () => last, stats: () => ({ ...stats }), pending: () => pending.map((p) => ({ ...p.m, tArrive: p.tArrive })) };
}
