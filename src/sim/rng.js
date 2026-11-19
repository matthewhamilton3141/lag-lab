// Seeded randomness. Every random draw in the sim goes through makeRng so a run is
// fully reproducible from (seed, config).

/** mulberry32: tiny, fast, good enough for simulation. */
export function makeRng(seed) {
  let a = (seed >>> 0) || 0x9e3779b9;
  let spare = null;

  /** Uniform in [0, 1). */
  function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Gaussian via Box-Muller (keeps the second value for the next call). */
  function normal(mean = 0, sd = 1) {
    let z;
    if (spare !== null) {
      z = spare;
      spare = null;
    } else {
      let u = 0;
      while (u === 0) u = next();
      const v = next();
      const r = Math.sqrt(-2 * Math.log(u));
      z = r * Math.cos(2 * Math.PI * v);
      spare = r * Math.sin(2 * Math.PI * v);
    }
    return mean + sd * z;
  }

  return { next, normal };
}

/**
 * Derive an independent seed for a named subsystem, so e.g. turning one sensor off
 * never changes the target's path. FNV-1a over the label, mixed with the seed.
 */
export function deriveSeed(seed, label) {
  let h = 0x811c9dc5 ^ (seed >>> 0);
  for (let i = 0; i < label.length; i++) {
    h ^= label.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  return h >>> 0;
}

/** Convenience: an rng stream for a named subsystem. */
export function streamFor(seed, label) {
  return makeRng(deriveSeed(seed, label));
}
