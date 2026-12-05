// A look-alike that flies (world.dims 3): the 3D twin of src/sim/decoy.js's 'swap'. It is
// built to fool one camera. It roams the room, then comes to the target and rides along
// IN FRONT of it on camera 1's line of sight, offsetM nearer the camera, so camera 1 sees
// only the decoy (it hides the target) at nearly the target's direction. Depth from size is
// that camera's weak axis, so the decoy looks like the target a little nearer. Then it
// leaves straight on at the target's velocity, where a filter coasting on the target
// expects the target to be. Cycle:
//   roam      toward random points in the room at 0.8 m/s, for 3-5 s (the first one 5-7 s)
//   approach  toward its escort spot at the target's speed + 1.5 m/s (at most 6 m/s), until
//             within 0.3 m of it (or 5 s pass: back to roam)
//   escort    on the spot (eased in), for escortMs
//   leave     straight on at the target's velocity at the moment of parting, for leaveMs
// A second camera sees the two apart. Its random draws come from their own stream, so the
// target's path is unchanged.

import { streamFor } from './rng.js';

export const DECOY3D_DEFAULTS = { offsetM: 1.0, escortMs: 1200, leaveMs: 2500 };

/**
 * @param {object} cfg   the world config (world.width/height/depth, camera3d.pos)
 * @param {number} seed
 * step(dtMs, target) with the target's state ({x,y,z,vx,vy,vz}) at the same tick.
 */
export function createDecoy3d(cfg, seed, opts = {}) {
  const o = { ...DECOY3D_DEFAULTS, ...opts };
  const W = cfg.world.width, H = cfg.world.height, D = cfg.world.depth;
  const cam = cfg.world.camera3d?.pos ?? [W / 2, -1, 4];
  const rng = streamFor(seed, 'decoy3d');
  const pick = () => [1 + rng.next() * (W - 2), 1 + rng.next() * (H - 2), 0.5 + rng.next() * (D - 1.5)];
  const s = { x: 2 + rng.next() * (W - 4), y: 1.5 + rng.next() * (H - 3), z: 1 + rng.next() * 2, vx: 0, vy: 0, vz: 0 };
  let goal = pick(), phase = 'roam', left = 5000 + rng.next() * 2000, v0 = null;
  const counts = { approaches: 0, escorts: 0, timeouts: 0 };

  /** Where it rides: offsetM in front of the target on camera 1's line of sight. */
  const spot = (t) => {
    const d = [t.x - cam[0], t.y - cam[1], t.z - cam[2]], n = Math.hypot(...d) || 1;
    return [t.x - (o.offsetM * d[0]) / n, t.y - (o.offsetM * d[1]) / n, t.z - (o.offsetM * d[2]) / n];
  };
  const toward = (p, speed, dt) => {
    const d = [p[0] - s.x, p[1] - s.y, p[2] - s.z], n = Math.hypot(...d);
    const k = n > 1e-9 ? Math.min(speed, n / dt) / n : 0;
    s.vx = d[0] * k; s.vy = d[1] * k; s.vz = d[2] * k;
    s.x += s.vx * dt; s.y += s.vy * dt; s.z += s.vz * dt;
    return n;
  };
  const clamp = () => {
    s.x = Math.min(W - 0.3, Math.max(0.3, s.x)); s.y = Math.min(H - 0.3, Math.max(0.3, s.y));
    s.z = Math.min(D - 0.2, Math.max(0.11, s.z));
  };

  return {
    step(dtMs, target) {
      const dt = dtMs / 1000;
      left -= dtMs;
      if (phase === 'roam') {
        if (toward(goal, 0.8, dt) < 0.3) goal = pick();
        if (left <= 0 && target) { phase = 'approach'; left = 5000; counts.approaches++; }
      } else if (phase === 'approach') {
        const vt = Math.hypot(target.vx, target.vy, target.vz ?? 0);
        if (toward(spot(target), Math.min(6, vt + 1.5), dt) < 0.3) { phase = 'escort'; left = o.escortMs; counts.escorts++; }
        else if (left <= 0) { phase = 'roam'; left = 3000 + rng.next() * 2000; counts.timeouts++; }
      } else if (phase === 'escort') {
        // Move with the target, then ease onto the spot, so it neither jumps nor trails behind.
        s.x += target.vx * dt; s.y += target.vy * dt; s.z += (target.vz ?? 0) * dt;
        const p = spot(target), k = Math.min(1, dt / 0.1);
        s.x += (p[0] - s.x) * k; s.y += (p[1] - s.y) * k; s.z += (p[2] - s.z) * k;
        s.vx = target.vx; s.vy = target.vy; s.vz = target.vz ?? 0;
        if (left <= 0) { phase = 'leave'; left = o.leaveMs; v0 = [target.vx, target.vy, target.vz ?? 0]; }
      } else { // leave
        s.vx = v0[0]; s.vy = v0[1]; s.vz = v0[2];
        s.x += s.vx * dt; s.y += s.vy * dt; s.z += s.vz * dt;
        if (left <= 0) { phase = 'roam'; left = 3000 + rng.next() * 2000; goal = pick(); }
      }
      clamp();
    },
    state: () => ({ x: s.x, y: s.y, z: s.z, vx: s.vx, vy: s.vy, vz: s.vz }),
    phase: () => phase,
    stats: () => ({ ...counts }),
  };
}
