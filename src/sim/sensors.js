// A camera/detector that captures the target at a fixed rate and delivers each
// measurement after a random per-message latency. Per-message latency is what
// makes out-of-order arrival possible.

// A sensor whose source is 'live' captures nothing here: the live driver
// (src/live/driver.js) renders real frames on the same schedule and feeds the
// results back with world.inject().

export const PHASE_MS = { fast: 0, slow: 5 };

/**
 * The fixed-phase capture clock shared by simulated and live sensors.
 * due(tMs, rateHz, enabled) is called once per tick and says whether a capture
 * happens this tick. Same arithmetic for both, so a live sensor at 10 Hz captures
 * on exactly the ticks the simulated one would.
 */
export function createSchedule(name) {
  let nextCapture = PHASE_MS[name] ?? 0;
  return {
    due(tMs, rateHz, enabled = true) {
      const period = 1000 / Math.max(0.1, rateHz);
      if (!enabled) {
        nextCapture = tMs + period;
        return false;
      }
      if (nextCapture > tMs + period) nextCapture = tMs + period; // rate raised live
      if (tMs < nextCapture) return false;
      nextCapture += period;
      if (nextCapture <= tMs) nextCapture = tMs + period; // fell far behind (rate change)
      return true;
    },
  };
}

/**
 * @param {'fast'|'slow'} name
 * @param {() => object} getConfig  full world config, read live
 * @param {{next:Function, normal:Function}} rng   this sensor's own stream
 * @param {{value:number}} idCounter  shared across sensors so ids increase in capture order
 */
export function createSensor(name, getConfig, rng, idCounter) {
  const clock = createSchedule(name);
  const spec = () => getConfig().sensors[name];

  return {
    name,
    /**
     * Called once per tick after the target has moved. Returns the measurement
     * captured this tick, or null (not due, disabled, live, or dropped).
     */
    capture(tMs, truth) {
      const sp = spec();
      // A live sensor is captured by the driver, so here it behaves like a disabled one.
      if (!clock.due(tMs, sp.rateHz, sp.enabled && sp.source !== 'live')) return null;

      // Always draw the same numbers in the same order, so changing dropRate or
      // noise doesn't reshuffle every later draw.
      const uDrop = rng.next();
      const zLat = rng.normal();
      const zx = rng.normal();
      const zy = rng.normal();
      const id = ++idCounter.value; // dropped captures still consume an id slot
      if (uDrop < sp.dropRate) return null;

      const latency = Math.max(0, Math.round(sp.latencyMs + sp.jitterMs * zLat));
      if (truth.z != null) {
        // 3D (world.dims 3): one more draw, after the 2D ones.
        const zz = rng.normal();
        return { id, sensor: name, tCapture: tMs, tArrive: tMs + latency, ...measure3d(truth, sp, getConfig().world, zx, zy, zz) };
      }
      return {
        id,
        sensor: name,
        tCapture: tMs,
        tArrive: tMs + latency,
        x: truth.x + sp.noiseM * zx,
        y: truth.y + sp.noiseM * zy,
        sigma: sp.noiseM,
      };
    },
  };
}

/**
 * A 3D reading from a camera at sensors.<name>.pos, or else world.camera3d.pos (default: the
 * middle of the near wall, 4 m up). Across the line of sight it is as good as in 2D (noiseM on each of the two
 * axes across the ray). Along it, depth is much worse and gets worse with distance, as it
 * does for stereo or for depth from apparent size: depthNoiseM at rangeRefM, times
 * (range / rangeRefM)^2. The reading carries its full covariance (cov, 3x3) and, as
 * sigma, the RMS of the three axes, for the rules that use one number.
 */
export function measure3d(truth, sp, world, n1, n2, n3) {
  const cam = sp.pos ?? world.camera3d?.pos ?? [world.width / 2, -1, 4]; // sensors.*.pos: a camera of its own
  const ref = world.camera3d?.rangeRefM ?? 8;
  let ux = truth.x - cam[0], uy = truth.y - cam[1], uz = truth.z - cam[2];
  const range = Math.hypot(ux, uy, uz) || 1;
  ux /= range; uy /= range; uz /= range;
  // Two unit vectors across the ray.
  let ax = -uy, ay = ux, az = 0;
  let an = Math.hypot(ax, ay);
  if (an < 1e-6) { ax = 1; ay = 0; an = 1; }
  ax /= an; ay /= an;
  const bx = uy * az - uz * ay, by = uz * ax - ux * az, bz = ux * ay - uy * ax;
  const sl = sp.noiseM;
  const sd = Math.max(sl, (sp.depthNoiseM ?? sl) * (range / ref) ** 2);
  const u = [ux, uy, uz];
  const cov = [0, 1, 2].map((i) => [0, 1, 2].map((j) => (i === j ? sl * sl : 0) + (sd * sd - sl * sl) * u[i] * u[j]));
  return {
    x: truth.x + sl * (n1 * ax + n2 * bx) + sd * n3 * ux,
    y: truth.y + sl * (n1 * ay + n2 * by) + sd * n3 * uy,
    z: truth.z + sl * (n1 * az + n2 * bz) + sd * n3 * uz,
    sigma: Math.sqrt((2 * sl * sl + sd * sd) / 3),
    // world.camera3d.cov false: send only sigma (round noise of the same RMS), to measure
    // what knowing that depth is worse buys the filter.
    ...(world.camera3d?.cov === false ? {} : { cov }),
  };
}
