// Newest arrival: whatever measurement showed up last is "where the target is now".
// No notion of time at all. With two sensors it flickers between old and new data,
// and out-of-order arrivals make it jump backwards.

export function createNaive() {
  let last = null;
  return {
    id: 'naive',
    onMeasurement(m) {
      last = m;
    },
    estimate() {
      if (!last) return null;
      return { x: last.x, y: last.y, vx: 0, vy: 0, sigma: last.sigma, ...(last.z != null ? { z: last.z, vz: 0 } : {}) };
    },
    // No filter: nothing to gate, recover, rule implausible, or associate (alts are ignored).
    stats: () => ({ rewinds: 0, replayed: 0, dropped: 0, gated: 0, recoveries: 0, implausible: 0, associated: 0 }),
    reset() {
      last = null;
    },
  };
}
