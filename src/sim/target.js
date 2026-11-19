// The true target. It moves; the robot never sees this directly, only through sensors.

const MARGIN = 1.0; // meters from each wall

/**
 * @param {() => object} getConfig  returns the full world config (read live)
 * @param {{next:Function, normal:Function}} rng
 */
export function createTarget(getConfig, rng) {
  const cfg0 = getConfig();
  const W = cfg0.world.width;
  const H = cfg0.world.height;
  const motion = cfg0.target.motion;

  const s = { t: 0, x: W / 2, y: H / 2, vx: 0, vy: 0 };

  // --- wander: heading with an Ornstein-Uhlenbeck turn rate, OU speed factor.
  let heading = rng.next() * 2 * Math.PI;
  let turnRate = 0;
  let speedFactor = 1;

  // --- loop: figure-eight with phase integrated so speed changes stay smooth.
  const Ax = W / 2 - MARGIN - 1.5;
  const Ay = H / 2 - MARGIN - 1.0;
  const loopLength = lissajousLength(Ax, Ay);
  let phase = 0;

  // --- zigzag: straight legs, sharp turns.
  let legLeft = 0;

  if (motion === 'loop') placeLoop();

  function speed() {
    return Math.max(0, getConfig().target.speed);
  }

  function placeLoop() {
    s.x = W / 2 + Ax * Math.sin(phase);
    s.y = H / 2 + Ay * Math.sin(2 * phase);
    const w = (2 * Math.PI * speed()) / loopLength; // rad/s of phase
    s.vx = Ax * w * Math.cos(phase);
    s.vy = 2 * Ay * w * Math.cos(2 * phase);
  }

  function bounce() {
    if (s.x < MARGIN) { s.x = MARGIN; if (s.vx < 0) s.vx = -s.vx; }
    if (s.x > W - MARGIN) { s.x = W - MARGIN; if (s.vx > 0) s.vx = -s.vx; }
    if (s.y < MARGIN) { s.y = MARGIN; if (s.vy < 0) s.vy = -s.vy; }
    if (s.y > H - MARGIN) { s.y = H - MARGIN; if (s.vy > 0) s.vy = -s.vy; }
  }

  function stepWander(dt) {
    const tau = 0.8;      // s, turn-rate correlation time
    const sdTurn = 1.2;   // rad/s, stationary std of turn rate
    const sigma = sdTurn * Math.sqrt(2 / tau);
    turnRate += (-turnRate / tau) * dt + sigma * Math.sqrt(dt) * rng.normal();
    const tauS = 2.0, sdS = 0.15;
    speedFactor += (-(speedFactor - 1) / tauS) * dt + sdS * Math.sqrt(2 / tauS) * Math.sqrt(dt) * rng.normal();
    // Keep the top speed (1.3 x 2.5 = 3.25 m/s at defaults) under the robot's 3.5 m/s cap.
    speedFactor = Math.min(1.3, Math.max(0.5, speedFactor));
    // Steer smoothly away from walls (no hard bounces — those belong to 'zigzag').
    const avoid = 2.5;
    const px = s.x < MARGIN + avoid ? MARGIN + avoid - s.x : s.x > W - MARGIN - avoid ? W - MARGIN - avoid - s.x : 0;
    const py = s.y < MARGIN + avoid ? MARGIN + avoid - s.y : s.y > H - MARGIN - avoid ? H - MARGIN - avoid - s.y : 0;
    if (px !== 0 || py !== 0) {
      const want = Math.atan2(py, px);
      let d = want - heading;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      const push = Math.min(1, Math.hypot(px, py) / avoid);
      heading += Math.sign(d) * Math.min(Math.abs(d), 2.5 * push * dt);
    }
    heading += turnRate * dt;
    const v = speed() * speedFactor;
    s.vx = v * Math.cos(heading);
    s.vy = v * Math.sin(heading);
    s.x += s.vx * dt;
    s.y += s.vy * dt;
    const before = [s.vx, s.vy];
    bounce();
    if (s.vx !== before[0] || s.vy !== before[1]) heading = Math.atan2(s.vy, s.vx);
  }

  function stepLoop(dt) {
    const w = (2 * Math.PI * speed()) / loopLength;
    phase += w * dt;
    if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
    placeLoop();
  }

  function stepZigzag(dt) {
    if (legLeft <= 0) {
      legLeft = 1.5 + (rng.next() - 0.5) * 0.6; // 1.2..1.8 s
      const turn = ((90 + rng.next() * 30) * Math.PI) / 180;
      const pick = rng.next() < 0.5 ? 1 : -1;
      // Prefer the turn direction whose leg ends inside the box.
      const v = speed();
      const opts = [pick, -pick].map((sign) => {
        const h = heading + sign * turn;
        const ex = s.x + Math.cos(h) * v * legLeft;
        const ey = s.y + Math.sin(h) * v * legLeft;
        const inside = ex > MARGIN && ex < W - MARGIN && ey > MARGIN && ey < H - MARGIN;
        return { h, inside };
      });
      const chosen = opts.find((o) => o.inside);
      if (chosen) heading = chosen.h;
      else heading = Math.atan2(H / 2 - s.y, W / 2 - s.x) + (rng.next() - 0.5) * 0.8;
    }
    legLeft -= dt;
    const v = speed();
    s.vx = v * Math.cos(heading);
    s.vy = v * Math.sin(heading);
    s.x += s.vx * dt;
    s.y += s.vy * dt;
    const bx = s.vx, by = s.vy;
    bounce();
    if (s.vx !== bx || s.vy !== by) heading = Math.atan2(s.vy, s.vx);
  }

  function stepPointer(dt, pointer) {
    const vmax = Math.max(speed() * 1.5, 0.5);
    const amax = 20;
    let dvx, dvy;
    if (pointer) {
      let wx = (pointer.x - s.x) * 4;
      let wy = (pointer.y - s.y) * 4;
      const m = Math.hypot(wx, wy);
      if (m > vmax) { wx *= vmax / m; wy *= vmax / m; }
      dvx = wx - s.vx; dvy = wy - s.vy;
    } else {
      dvx = -s.vx; dvy = -s.vy;
    }
    const dm = Math.hypot(dvx, dvy);
    const lim = amax * dt;
    if (dm > lim) { dvx *= lim / dm; dvy *= lim / dm; }
    s.vx += dvx; s.vy += dvy;
    s.x += s.vx * dt;
    s.y += s.vy * dt;
    bounce();
  }

  return {
    /** Advance dtMs. pointer is only used in 'pointer' mode. */
    step(dtMs, pointer) {
      const dt = dtMs / 1000;
      s.t += dtMs;
      if (motion === 'loop') stepLoop(dt);
      else if (motion === 'zigzag') stepZigzag(dt);
      else if (motion === 'pointer') stepPointer(dt, pointer);
      else stepWander(dt);
    },
    state() {
      return { t: s.t, x: s.x, y: s.y, vx: s.vx, vy: s.vy };
    },
  };
}

function lissajousLength(Ax, Ay) {
  const N = 2000;
  let L = 0, px = 0, py = 0;
  for (let i = 0; i <= N; i++) {
    const p = (i / N) * 2 * Math.PI;
    const x = Ax * Math.sin(p), y = Ay * Math.sin(2 * p);
    if (i > 0) L += Math.hypot(x - px, y - py);
    px = x; py = y;
  }
  return L;
}
