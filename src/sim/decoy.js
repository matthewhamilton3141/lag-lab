// The moving decoy (the twin) of perception-bench and split-brain --twin.
//
//   mode 'wander' (default): its own wander path at 0.5 m/s, pre-rolled 20 s. Exactly the
//     path both scripts used before this file existed. It rarely comes close to the target.
//   mode 'swap': it comes to the target, travels alongside it and leaves along the path the
//     target was on. While they are side by side the local detector sees one blob. When they
//     part, the decoy is where a constant-velocity filter expects the target to be, so a
//     detector that takes the blob nearest the estimate often follows the decoy. That is the
//     classic identity swap of two look-alike objects passing close. Cycle:
//       roam      wander at 0.5 m/s for 2-4 s (the first one 5-7 s, after the warm-up)
//       approach  head for where the target will be 0.5 s from now, at its speed + 1.5 m/s,
//                 until within 0.4 m (or 5 s pass: back to roam)
//       escort    alongside it, 0.3 m to one side, for 1.0 s (one blob: they overlap)
//       leave     straight on at the target's velocity at the moment of parting for 3 s,
//                 then roam again
//     Its random draws come from their own stream, so the target's path is unchanged.

import { createTarget } from './target.js';
import { streamFor } from './rng.js';

const MARGIN = 1.0;
export const DECOY_MODES = ['wander', 'swap'];

/**
 * @param {object} cfg   the world config (world.width/height, target.speed)
 * @param {number} seed
 * @param {{mode?:'wander'|'swap', tickMs?:number, offsetM?:number, escortMs?:number, leaveMs?:number, leaveTurnDeg?:number}} opts
 *   swap only: offsetM (0.3) how far to the side it rides, escortMs (1000) for how long,
 *   leaveMs (3000) how long it keeps the parting velocity, leaveTurnDeg (0) that velocity
 *   turned by this much away from its side (0: the target's own velocity, straight on),
 *   roamMs ([2000, 4000]) how long it roams between passes (uniform in that range).
 * step(dtMs, target) takes the target's state ({x,y,vx,vy}) at the same tick ('swap' needs it).
 */
export function createDecoy(cfg, seed, { mode = 'wander', tickMs = 10, offsetM = 0.3, escortMs = 1000, leaveMs = 3000, leaveTurnDeg = 0, roamMs = [2000, 4000] } = {}) {
  if (!DECOY_MODES.includes(mode)) throw new Error(`unknown decoy mode ${mode} (${DECOY_MODES.join(', ')})`);
  const dcfg = { ...cfg, target: { motion: 'wander', speed: 0.5 } };
  const base = createTarget(() => dcfg, streamFor(seed, 'perception-bench:decoy'));
  for (let k = 0; k < 2000; k++) base.step(tickMs, null);
  if (mode === 'wander') return { step: (dtMs) => base.step(dtMs, null), state: () => base.state(), phase: () => 'wander', stats: () => null };

  const W = cfg.world.width, H = cfg.world.height;
  const rng = streamFor(seed, 'perception-bench:decoy:swap');
  const b0 = base.state();
  const s = { t: 0, x: b0.x, y: b0.y, vx: b0.vx, vy: b0.vy };
  let heading = Math.atan2(b0.vy, b0.vx), turnRate = 0;
  let phase = 'roam', left = 5000 + rng.next() * 2000, side = 1, v0 = null;
  const counts = { approaches: 0, escorts: 0, timeouts: 0 };

  function clampBounce() {
    if (s.x < MARGIN) { s.x = MARGIN; s.vx = Math.abs(s.vx); }
    if (s.x > W - MARGIN) { s.x = W - MARGIN; s.vx = -Math.abs(s.vx); }
    if (s.y < MARGIN) { s.y = MARGIN; s.vy = Math.abs(s.vy); }
    if (s.y > H - MARGIN) { s.y = H - MARGIN; s.vy = -Math.abs(s.vy); }
  }
  function move(dt, speed) {
    s.vx = speed * Math.cos(heading); s.vy = speed * Math.sin(heading);
    s.x += s.vx * dt; s.y += s.vy * dt;
    const bx = s.vx, by = s.vy;
    clampBounce();
    if (bx !== s.vx || by !== s.vy) heading = Math.atan2(s.vy, s.vx);
  }
  function roam(dt, speed) {
    const tau = 0.8, sigma = 1.2 * Math.sqrt(2 / tau);
    turnRate += (-turnRate / tau) * dt + sigma * Math.sqrt(dt) * rng.normal();
    // Steer away from the walls, like the target's wander.
    const avoid = 2.0;
    const px = s.x < MARGIN + avoid ? MARGIN + avoid - s.x : s.x > W - MARGIN - avoid ? W - MARGIN - avoid - s.x : 0;
    const py = s.y < MARGIN + avoid ? MARGIN + avoid - s.y : s.y > H - MARGIN - avoid ? H - MARGIN - avoid - s.y : 0;
    if (px || py) {
      let d = Math.atan2(py, px) - heading;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      heading += Math.sign(d) * Math.min(Math.abs(d), 2.5 * Math.min(1, Math.hypot(px, py) / avoid) * dt);
    }
    heading += turnRate * dt;
    move(dt, speed);
  }

  return {
    step(dtMs, target) {
      const dt = dtMs / 1000;
      s.t += dtMs;
      left -= dtMs;
      if (phase === 'roam') {
        roam(dt, 0.5);
        if (left <= 0 && target) { phase = 'approach'; left = 5000; counts.approaches++; }
      } else if (phase === 'approach') {
        const vt = Math.hypot(target.vx, target.vy);
        const ax = target.x + target.vx * 0.5, ay = target.y + target.vy * 0.5;
        heading = Math.atan2(ay - s.y, ax - s.x);
        move(dt, Math.min(5, vt + 1.5));
        const dx = s.x - target.x, dy = s.y - target.y;
        if (Math.hypot(dx, dy) < 0.4) {
          // Stay on the side it arrived from (cross product with the target's heading).
          side = target.vx * dy - target.vy * dx >= 0 ? 1 : -1;
          phase = 'escort'; left = escortMs; counts.escorts++;
        } else if (left <= 0) { phase = 'roam'; left = roamMs[0] + rng.next() * (roamMs[1] - roamMs[0]); counts.timeouts++; }
      } else if (phase === 'escort') {
        const vt = Math.hypot(target.vx, target.vy) || 1;
        const nx = -target.vy / vt, ny = target.vx / vt;
        // Ease onto the 0.3 m offset so the decoy never jumps.
        const wx = target.x + side * offsetM * nx, wy = target.y + side * offsetM * ny;
        const k = Math.min(1, dt / 0.1);
        s.x += (wx - s.x) * k; s.y += (wy - s.y) * k;
        s.vx = target.vx; s.vy = target.vy;
        if (left <= 0) { phase = 'leave'; left = leaveMs; v0 = { vx: target.vx, vy: target.vy }; heading = Math.atan2(v0.vy, v0.vx) + side * (leaveTurnDeg * Math.PI) / 180; }
      } else { // leave
        move(dt, Math.hypot(v0.vx, v0.vy));
        if (left <= 0) { phase = 'roam'; left = roamMs[0] + rng.next() * (roamMs[1] - roamMs[0]); turnRate = 0; }
      }
    },
    state: () => ({ t: s.t, x: s.x, y: s.y, vx: s.vx, vy: s.vy }),
    phase: () => phase,
    stats: () => ({ ...counts }),
  };
}
