// lag-layer: a latency layer for robots that use slow or cloud AI perception as a late sensor.
//
//   const layer = createLagLayer({ authority: 'vlm', maxSpeedMps: 1.5 });
//   layer.push({ sensor: 'vlm', tCapture, x, y, sigma }, nowMs);   // whenever an answer arrives
//   layer.push({ sensor: 'cam', tCapture, x, y, sigma }, nowMs);   // a fast detector's reading
//   layer.estimate(nowMs);  // -> { x, y, vx, vy, sigma } where the target is NOW, or null
//
// With identity on, a fast detector hands over ALL its candidates instead of one reading,
// and the slow sensor's answers decide which candidate is the target:
//
//   const layer = createLagLayer({ authority: 'vlm', identity: { objectWidthM: 0.2 } });
//   const picked = layer.candidates('cam', tCapture, [{ x, y }, ...], { sigma: 0.03, nowMs });
//
// Readings may arrive in any order and arbitrarily late (up to the history). The answer
// depends only on what was captured when, not on the order things arrived in.
// See ../README.md for what each rule assumes and when to turn it on.

import { createRewind } from './rewind.js';
import { createAdaptive } from './adaptive.js';
import { createDelayed } from './delayed.js';
import { createIdentityTracker, IDENTITY_DEFAULTS } from './identity.js';
import { LAYER_DEFAULTS, IDENTITY_PER_WIDTH } from './defaults.js';
import { createPoseHistory } from './pose.js';

export { LAYER_DEFAULTS, IDENTITY_PER_WIDTH, IDENTITY_DEFAULTS, createIdentityTracker, createPoseHistory };

const ESTIMATORS = { rewind: createRewind, adaptive: createAdaptive, delayed: createDelayed };
const OPTION_KEYS = new Set([...Object.keys(LAYER_DEFAULTS), 'adaptive']);

/**
 * @param {object} [options]
 * @param {'adaptive'|'rewind'|'delayed'} [options.estimator='adaptive']
 *   adaptive: rewind & replay that predicts ahead only as far as it has recently paid off
 *   (the best all-round choice); rewind: always predicts; delayed: PX4-style fixed horizon.
 * @param {boolean|object} [options.identity=false]  track identity from late answers:
 *   true, or options over IDENTITY_DEFAULTS, plus `objectWidthM` to scale its distances.
 * @param {number} [options.gateM=Infinity]  candidates(): with no identity opinion, take the
 *   candidate nearest the estimate within this distance.
 *   Every other key is a filter option (LAYER_DEFAULTS), merged over the defaults.
 */
export function createLagLayer(options = {}) {
  const { estimator = 'adaptive', identity = false, gateM = Infinity, ...rest } = options;
  const make = ESTIMATORS[estimator];
  if (!make) throw new Error(`lag-layer: unknown estimator "${estimator}" (adaptive, rewind or delayed)`);
  for (const k of Object.keys(rest)) {
    if (!OPTION_KEYS.has(k)) throw new Error(`lag-layer: unknown option "${k}"`);
  }
  // (undefined means "the default", as if the key were absent; null turns a rule off)
  const given = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
  const config = { estimators: { ...structuredClone(LAYER_DEFAULTS), ...structuredClone(given) } };
  const est = make(() => config);
  const id = identity ? createIdentityTracker(identityOptions(identity, config.estimators.maxSpeedMps)) : null;
  let nextId = 1;
  let lastCandT = -Infinity;

  /** Feed one reading. nowMs = when it reached you (its arrival time). */
  function push(m, nowMs) {
    if (!Number.isFinite(m?.tCapture) || !Number.isFinite(m.x) || !Number.isFinite(m.y) || !(m.sigma >= 0)) {
      throw new Error('lag-layer: a reading needs finite tCapture, x, y and a sigma >= 0');
    }
    if (m.sensor == null) throw new Error('lag-layer: a reading needs a sensor name');
    if (!Number.isFinite(nowMs)) throw new Error('lag-layer: push(m, nowMs) needs the arrival time');
    const r = { ...m, id: nextId++, tArrive: m.tArrive ?? nowMs };
    if (id && r.sensor === config.estimators.authority) id.vote(r.tCapture, r.x, r.y, r.view);
    est.onMeasurement(r, nowMs);
  }

  /**
   * One frame of a fast detector: every candidate it found, best first. Returns the one it
   * used (also pushed as `sensor`'s reading), or null for none.
   *   - identity has an opinion: the target track's candidate, or none if the target is not
   *     among them (an unseen target gives no reading rather than the nearest other blob);
   *   - otherwise: the candidate nearest the current estimate (within gateM), or the first
   *     one if there is no estimate yet.
   * Frames must come in capture order (identity resets on a frame older than the last).
   */
  function candidates(sensor, tCapture, cands, { sigma, nowMs = tCapture } = {}) {
    if (!(sigma >= 0)) throw new Error('lag-layer: candidates() needs { sigma }');
    if (tCapture < lastCandT) throw new Error('lag-layer: candidates() frames must come in capture order');
    lastCandT = tCapture;
    let chosen = null;
    let k = null;
    if (id) {
      id.update(tCapture, cands);
      k = id.pick();
      if (k !== null) chosen = k >= 0 ? cands[k] : null;
    }
    if (k === null && cands.length) {
      // the usual rule, minus any candidate identity knows is not the target
      const okC = cands.filter((c, i) => !id || !id.rejected(i));
      const e = est.estimate(nowMs);
      if (!e) chosen = okC[0] ?? null;
      else {
        let bd = Infinity;
        for (const c of okC) {
          const d = Math.hypot(c.x - e.x, c.y - e.y);
          if (d <= gateM && d < bd) { bd = d; chosen = c; }
        }
      }
    }
    if (chosen) push({ sensor, tCapture, x: chosen.x, y: chosen.y, sigma: chosen.sigma ?? sigma }, nowMs);
    return chosen;
  }

  /**
   * The authority looked at the frame captured at tCapture and found no target. inside(p)
   * says whether a point was in that frame. Identity only: tracks that were inside get
   * votes against them. Returns false (and does nothing) without identity.
   */
  function absent(tCapture, inside) {
    if (!id) return false;
    id.absent(tCapture, inside);
    return true;
  }

  return {
    push,
    candidates,
    absent,
    /** Where the target is at nowMs: { x, y, vx, vy, sigma }, or null before any reading. */
    estimate: (nowMs) => est.estimate(nowMs),
    stats: () => ({ ...est.stats(), ...(id ? { identity: id.stats() } : {}) }),
    reset() {
      est.reset();
      id?.reset();
      lastCandT = -Infinity;
    },
    /** The options in use, defaults filled in (read-only). */
    options: () => structuredClone(config.estimators),
    /** For debugging: the identity tracker (null when off). */
    identity: () => id,
  };
}

/** Identity options: objectWidthM scales the distances; the filter's speed limit is shared. */
export function identityOptions(identity, maxSpeedMps) {
  const { objectWidthM, ...o } = identity === true ? {} : identity;
  const scaled = objectWidthM > 0
    ? Object.fromEntries(Object.entries(IDENTITY_PER_WIDTH).map(([k, f]) => [k, f * objectWidthM]))
    : {};
  return { ...(maxSpeedMps > 0 ? { maxSpeedMps } : {}), ...scaled, ...o };
}
