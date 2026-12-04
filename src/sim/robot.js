// A simple chasing robot: steer toward the estimate, plus the estimate's velocity
// (feed-forward), with speed and acceleration limits. It only knows the estimate.

/**
 * @param {() => object} getConfig full world config, read live
 */
export function createRobot(getConfig) {
  const { width, height, dims, depth } = getConfig().world;
  if (dims === 3) return createRobot3d(getConfig, width, height, depth);
  const s = { x: width / 2, y: height / 2, vx: 0, vy: 0 };

  return {
    /** @param {number} dtMs  @param {import('../contracts.js').Estimate|null} est */
    step(dtMs, est) {
      const dt = dtMs / 1000;
      const { maxSpeed, maxAccel, gain } = getConfig().robot;
      let dx = 0, dy = 0;
      if (est) {
        dx = gain * (est.x - s.x) + (est.vx || 0);
        dy = gain * (est.y - s.y) + (est.vy || 0);
        const m = Math.hypot(dx, dy);
        if (m > maxSpeed) { dx *= maxSpeed / m; dy *= maxSpeed / m; }
      } else {
        // No estimate yet: stay put.
        s.vx = 0; s.vy = 0;
        return;
      }
      let ax = dx - s.vx, ay = dy - s.vy;
      const am = Math.hypot(ax, ay), lim = maxAccel * dt;
      if (am > lim) { ax *= lim / am; ay *= lim / am; }
      s.vx += ax; s.vy += ay;
      s.x = clamp(s.x + s.vx * dt, 0, width);
      s.y = clamp(s.y + s.vy * dt, 0, height);
    },
    state() {
      return { x: s.x, y: s.y, vx: s.vx, vy: s.vy };
    },
  };
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/** The same chaser in 3D (world.dims 3): a drone, starting at mid-height. */
function createRobot3d(getConfig, width, height, depth) {
  const s = { x: width / 2, y: height / 2, z: depth / 2, vx: 0, vy: 0, vz: 0 };
  return {
    step(dtMs, est) {
      const dt = dtMs / 1000;
      const { maxSpeed, maxAccel, gain } = getConfig().robot;
      if (!est) { s.vx = 0; s.vy = 0; s.vz = 0; return; }
      const ez = est.z ?? s.z;
      let dx = gain * (est.x - s.x) + (est.vx || 0);
      let dy = gain * (est.y - s.y) + (est.vy || 0);
      let dz = gain * (ez - s.z) + (est.vz || 0);
      const m = Math.hypot(dx, dy, dz);
      if (m > maxSpeed) { dx *= maxSpeed / m; dy *= maxSpeed / m; dz *= maxSpeed / m; }
      let ax = dx - s.vx, ay = dy - s.vy, az = dz - s.vz;
      const am = Math.hypot(ax, ay, az), lim = maxAccel * dt;
      if (am > lim) { ax *= lim / am; ay *= lim / am; az *= lim / am; }
      s.vx += ax; s.vy += ay; s.vz += az;
      s.x = clamp(s.x + s.vx * dt, 0, width);
      s.y = clamp(s.y + s.vy * dt, 0, height);
      s.z = clamp(s.z + s.vz * dt, 0, depth);
    },
    state() {
      return { x: s.x, y: s.y, z: s.z, vx: s.vx, vy: s.vy, vz: s.vz };
    },
  };
}
