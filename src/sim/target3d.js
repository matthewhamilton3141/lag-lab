// The true target in 3D (config.world.dims 3). z is height above the floor, 0 to
// world.depth. The robot never sees this directly, only through sensors.
//
// Motions:
//   'wander', 'zigzag', 'pointer'  the 2D path in x, y (the same path, draw for draw, as in
//       2D: src/sim/target.js) plus a height that changes on its own (a drone). wander: a
//       smooth random climb rate; zigzag: each leg climbs or sinks at a constant rate, so
//       the turns are sharp in 3D too; pointer: holds mid-height.
//   'loop'   the 2D figure-eight with a height that rises and falls 1.5 m every 4 s.
//   'throw'  a ball thrown, falling under gravity (9.81 m/s^2) and bouncing on the floor
//       and walls; when it has nearly stopped bouncing it is thrown again. Constant
//       acceleration, not constant velocity: what every predictor here assumes is wrong
//       by g the whole time it is in the air.
// The height comes from its own random stream ('target:z'), so the x, y path doesn't move.

import { createTarget } from './target.js';

const MARGIN = 1.0;
export const GRAVITY = 9.81;

export function createTarget3d(getConfig, rng, rngZ) {
  const cfg0 = getConfig();
  const motion = cfg0.target.motion;
  if (motion === 'throw') return createThrow(getConfig, rngZ);
  const flat = createTarget(getConfig, rng);
  const D = cfg0.world.depth;
  const lo = MARGIN, hi = D - MARGIN;
  const z = { z: D / 2, vz: 0, rate: 0, legLeft: 0, phase: 0 };
  const speed = () => Math.max(0, getConfig().target.speed);

  function stepZ(dt) {
    if (motion === 'wander') {
      // OU climb rate (tau 1.5 s, sd 0.4 x speed), steered back from floor and ceiling.
      const tau = 1.5, sd = 0.4 * speed();
      z.rate += (-z.rate / tau) * dt + sd * Math.sqrt(2 / tau) * Math.sqrt(dt) * rngZ.normal();
      const avoid = 1.0;
      if (z.z < lo + avoid) z.rate += 2 * (lo + avoid - z.z) * dt;
      if (z.z > hi - avoid) z.rate -= 2 * (z.z - (hi - avoid)) * dt;
      z.vz = z.rate;
    } else if (motion === 'zigzag') {
      if (z.legLeft <= 0) {
        z.legLeft = 1.5;
        const r = (rngZ.next() - 0.5) * speed();
        z.rate = z.z + r * 1.5 < lo || z.z + r * 1.5 > hi ? -r : r;
      }
      z.legLeft -= dt;
      z.vz = z.rate;
    } else if (motion === 'loop') {
      // Up and down once every 4 s, 1.5 m either side of mid-height.
      z.phase += dt;
      const A = Math.min(1.5, (hi - lo) / 2), w = (2 * Math.PI) / 4;
      z.vz = A * w * Math.cos(w * z.phase);
    } else {
      z.vz = (D / 2 - z.z) * 2; // pointer: settle at mid-height
    }
    z.z += z.vz * dt;
    if (z.z < lo) { z.z = lo; if (z.vz < 0) { z.vz = -z.vz; z.rate = Math.abs(z.rate); } }
    if (z.z > hi) { z.z = hi; if (z.vz > 0) { z.vz = -z.vz; z.rate = -Math.abs(z.rate); } }
  }

  return {
    step(dtMs, pointer) {
      flat.step(dtMs, pointer);
      stepZ(dtMs / 1000);
    },
    state() {
      return { ...flat.state(), z: z.z, vz: z.vz };
    },
  };
}

/** 'throw': ballistic flight with bounces, thrown again once it has settled. */
function createThrow(getConfig, rng) {
  const { width: W, height: H } = getConfig().world;
  const s = { t: 0, x: W / 2, y: H / 2, z: 0.2, vx: 0, vy: 0, vz: 0 };
  const R = 0.11;          // ball radius (m): it bounces when its bottom touches the floor
  const RESTITUTION = 0.6; // vertical speed kept on a bounce
  const ROLL = 0.85;       // horizontal speed kept on a bounce
  throwIt();

  function throwIt() {
    // Toward a random point inside the walls, with a random apex height (1.5-4 m).
    const tx = MARGIN + 1 + rng.next() * (W - 2 * MARGIN - 2);
    const ty = MARGIN + 1 + rng.next() * (H - 2 * MARGIN - 2);
    const apex = 1.5 + rng.next() * 2.5;
    const vz = Math.sqrt(2 * GRAVITY * Math.max(0.1, apex - s.z));
    const tFlight = vz / GRAVITY + Math.sqrt((2 * apex) / GRAVITY);
    const sp = Math.min(getConfig().target.speed * 1.6, Math.hypot(tx - s.x, ty - s.y) / tFlight);
    const h = Math.atan2(ty - s.y, tx - s.x);
    s.vx = sp * Math.cos(h); s.vy = sp * Math.sin(h); s.vz = vz;
  }

  return {
    step(dtMs) {
      const dt = dtMs / 1000;
      s.t += dtMs;
      s.vz -= GRAVITY * dt;
      s.x += s.vx * dt; s.y += s.vy * dt; s.z += s.vz * dt;
      if (s.z < R) {
        s.z = R;
        if (s.vz < 0) { s.vz = -s.vz * RESTITUTION; s.vx *= ROLL; s.vy *= ROLL; }
        if (s.vz < 1.2) throwIt(); // settled: pick it up and throw it again
      }
      if (s.x < MARGIN) { s.x = MARGIN; if (s.vx < 0) s.vx = -s.vx; }
      if (s.x > W - MARGIN) { s.x = W - MARGIN; if (s.vx > 0) s.vx = -s.vx; }
      if (s.y < MARGIN) { s.y = MARGIN; if (s.vy < 0) s.vy = -s.vy; }
      if (s.y > H - MARGIN) { s.y = H - MARGIN; if (s.vy > 0) s.vy = -s.vy; }
    },
    state() {
      return { t: s.t, x: s.x, y: s.y, z: s.z, vx: s.vx, vy: s.vy, vz: s.vz };
    },
  };
}
