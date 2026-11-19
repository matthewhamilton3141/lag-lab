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
