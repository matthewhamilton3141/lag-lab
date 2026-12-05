// The world: one true target, two late/noisy sensors, five estimators each driving
// its own robot. Everything advances in fixed TICK_MS steps and is deterministic
// for a given (seed, config).
//
// One tick:
//   1. t += TICK_MS, the target moves (truth at t)
//   2. each enabled sensor may capture truth at t -> goes "in flight"
//      (a sensor with source 'live' captures nothing; measurements queued with
//      world.inject() since the last step are stamped tArrive = t and join here)
//   3. every in-flight measurement with tArrive <= t is delivered to EVERY estimator,
//      sorted by (tArrive, id) — all estimators see the identical stream
//   4. each robot steps toward its own estimator's estimate at t
//   5. errors are recorded

import { TICK_MS, DEFAULTS, ESTIMATOR_IDS, mergeConfig } from '../contracts.js';
import { streamFor } from './rng.js';
import { createTarget } from './target.js';
import { createTarget3d } from './target3d.js';
import { createSensor } from './sensors.js';
import { createEstimator } from './estimators/index.js';
import { createRobot } from './robot.js';

const TRAIL_MS = 3000;
const RECENT_MS = 1000;
const SERIES_EVERY_MS = 50;
const SENSOR_NAMES = ['fast', 'slow'];

export function createWorld(patch) {
  let config = mergeConfig(DEFAULTS, patch ?? {});
  const getConfig = () => config;
  let pointer = null;
  const taps = new Set(); // world.tap() listeners, kept across restarts

  let t, target, sensors, estimators, robots, inFlight, recent, trail, injected;
  let ids, winQ, winHead, winSum, winCount, series, lastErr, lastChase, lastEst;
  let hold = false;       // setHold(): robots stay put (the live driver's moving camera)
  let goal = null;        // setGoal(): robots drive here instead of chasing their estimates

  function build() {
    t = 0;
    hold = false;
    goal = null;
    const seed = config.seed;
    target = config.world.dims === 3
      ? createTarget3d(getConfig, streamFor(seed, 'target'), streamFor(seed, 'target:z'))
      : createTarget(getConfig, streamFor(seed, 'target'));
    ids = { value: 0 };
    sensors = SENSOR_NAMES.map((n) => createSensor(n, getConfig, streamFor(seed, `sensor:${n}`), ids));
    estimators = {};
    robots = {};
    for (const id of ESTIMATOR_IDS) {
      estimators[id] = createEstimator(id, getConfig);
      robots[id] = createRobot(getConfig);
    }
    inFlight = [];
    injected = [];        // world.inject() since the last step, delivered on the next one
    recent = [];
    trail = [];
    winQ = [];            // per tick: { t, e2: {id: number|null} }
    winHead = 0;
    winSum = {};
    winCount = {};
    lastErr = {};
    lastChase = {};
    lastEst = {};
    for (const id of ESTIMATOR_IDS) {
      winSum[id] = 0;
      winCount[id] = 0;
      lastErr[id] = null;
      lastEst[id] = null;
      lastChase[id] = dist(robots[id].state(), target.state());
    }
    series = { t: [], err: Object.fromEntries(ESTIMATOR_IDS.map((id) => [id, []])) };
  }

  function step() {
    t += TICK_MS;
    target.step(TICK_MS, pointer);
    const truth = target.state();
    trail.push(truth.z != null ? { t, x: truth.x, y: truth.y, z: truth.z } : { t, x: truth.x, y: truth.y });
    while (trail.length && trail[0].t < t - TRAIL_MS) trail.shift();

    for (const s of sensors) {
      const m = s.capture(t, truth);
      if (m) inFlight.push(m);
    }
    if (injected.length) {
      for (const m of injected) inFlight.push({ ...m, tArrive: t });
      injected = [];
    }

    // Deliver arrivals in (tArrive, id) order.
    const arrived = [];
    const still = [];
    for (const m of inFlight) (m.tArrive <= t ? arrived : still).push(m);
    inFlight = still;
    arrived.sort((a, b) => a.tArrive - b.tArrive || a.id - b.id);
    for (const m of arrived) {
      for (const id of ESTIMATOR_IDS) estimators[id].onMeasurement(m, t);
      recent.push(m);
      for (const l of taps) l.onDeliver?.(copyMeasurement(m), t);
    }
    while (recent.length && recent[0].tArrive < t - RECENT_MS) recent.shift();

    const e2 = {};
    for (const id of ESTIMATOR_IDS) {
      const est = estimators[id].estimate(t);
      lastEst[id] = est;
      robots[id].step(TICK_MS, hold ? null : goal ? { x: goal.x, y: goal.y, vx: 0, vy: 0 } : est);
      const e = est ? dist(est, truth) : null;
      lastErr[id] = e;
      lastChase[id] = dist(robots[id].state(), truth);
      e2[id] = e === null ? null : e * e;
      if (e !== null) { winSum[id] += e * e; winCount[id]++; }
    }
    winQ.push({ t, e2 });
    const from = t - config.chartWindowMs;
    while (winHead < winQ.length && winQ[winHead].t <= from) {
      const old = winQ[winHead++].e2;
      for (const id of ESTIMATOR_IDS) if (old[id] !== null) { winSum[id] -= old[id]; winCount[id]--; }
    }
    if (winHead > 4096) { winQ = winQ.slice(winHead); winHead = 0; }

    for (const l of taps) l.onStep?.(t, truth.z != null ? { x: truth.x, y: truth.y, z: truth.z } : { x: truth.x, y: truth.y });

    if (t % SERIES_EVERY_MS === 0) {
      series.t.push(t);
      for (const id of ESTIMATOR_IDS) series.err[id].push(lastErr[id]);
      while (series.t.length && series.t[0] <= from) {
        series.t.shift();
        for (const id of ESTIMATOR_IDS) series.err[id].shift();
      }
    }
  }

  function rmseOf(id) {
    return winCount[id] > 0 ? Math.sqrt(Math.max(0, winSum[id]) / winCount[id]) : null;
  }

  build();

  return {
    step,
    /** Advance by ms (rounded down to whole ticks). */
    advance(ms) {
      const n = Math.floor(ms / TICK_MS);
      for (let i = 0; i < n; i++) step();
    },
    /** A plain-data WorldView (see contracts.js). Safe to call every frame. */
    view() {
      const est = {}, robotsOut = {}, err = {}, rmse = {}, chase = {}, stats = {};
      for (const id of ESTIMATOR_IDS) {
        est[id] = lastEst[id] ? { ...lastEst[id] } : null;
        robotsOut[id] = robots[id].state();
        err[id] = lastErr[id];
        rmse[id] = rmseOf(id);
        chase[id] = lastChase[id];
        stats[id] = estimators[id].stats();
      }
      return {
        t,
        config: structuredClone(config),
        truth: target.state(),
        trail: trail.map((p) => ({ ...p })),
        inFlight: inFlight.map(copyMeasurement),
        recent: recent.map(copyMeasurement),
        est,
        robots: robotsOut,
        err,
        rmse,
        chase,
        stats,
        series: {
          t: series.t.slice(),
          err: Object.fromEntries(ESTIMATOR_IDS.map((id) => [id, series.err[id].slice()])),
        },
      };
    },
    /**
     * Change config live. Sensor, robot, estimator, target.speed and chartWindowMs
     * changes apply immediately; a seed or target.motion change restarts the run.
     */
    setConfig(p) {
      const next = mergeConfig(config, p ?? {});
      const restart = next.seed !== config.seed || next.target.motion !== config.target.motion
        || next.world.width !== config.world.width || next.world.height !== config.world.height
        || next.world.dims !== config.world.dims || next.world.depth !== config.world.depth;
      config = next;
      if (restart) build();
    },
    /** Pointer position in meters for 'pointer' motion, or null. */
    setPointer(p) {
      pointer = p ? { x: p.x, y: p.y } : null;
    },
    /** Restart from t = 0, optionally with a new seed. */
    reset(seed) {
      if (seed !== undefined) config = mergeConfig(config, { seed });
      build();
    },
    /** Cheap per-tick numbers for benchmarks (not part of the UI contract). */
    sample() {
      return { t, err: { ...lastErr }, chase: { ...lastChase } };
    },
    /**
     * Queue a measurement taken at tCapture (world ms, <= t) by a live sensor
     * (src/live/protocol.js). The world assigns its id now and delivers it to every
     * estimator on the NEXT step(), with tArrive = that step's t. Returns the id.
     * Throws on a capture time in the future or a malformed measurement.
     *
     * alts (optional): the detector's other candidates from the same frame, best first
     * (Measurement.alts in contracts.js), e.g. a pale ball the GPU ranked above the real
     * one. They are copied (so the caller can't change them later) and cleaned with
     * cleanAlts(): `alts` that is not an array throws like a bad x would, but a single
     * bad entry (a NaN coordinate, a missing score) is just dropped, because the primary
     * reading is still good and one broken candidate shouldn't throw the frame away.
     * No usable alts = the measurement has no `alts` key at all, exactly like a simulated one.
     * z and cov (optional, 3D): the reading's height and its 3x3 covariance (Measurement.z, .cov).
     */
    inject({ sensor, tCapture, x, y, z, cov, sigma, alts, view } = {}) {
      if (!SENSOR_NAMES.includes(sensor)) throw new Error(`inject: unknown sensor "${sensor}"`);
      if (!Number.isFinite(tCapture)) throw new Error('inject: tCapture must be a number');
      if (tCapture > t) throw new Error(`inject: tCapture ${tCapture} is after world t ${t}`);
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('inject: x and y must be numbers');
      if (alts != null && !Array.isArray(alts)) throw new Error('inject: alts must be an array of {x, y, score}');
      const s = Number.isFinite(sigma) && sigma > 0 ? sigma : defaultSigma(config, sensor);
      const id = ++ids.value;
      const m = { id, sensor, tCapture, tArrive: null, x, y, sigma: s };
      const clean = cleanAlts(alts);
      if (clean.length) m.alts = clean;
      if (Number.isInteger(view)) m.view = view; // which view of the frame (live.remoteMirror)
      if (Number.isFinite(z)) {
        m.z = z;
        if (Array.isArray(cov) && cov.length === 3) m.cov = cov.map((r) => r.slice());
      }
      injected.push(m);
      return id;
    },
    /**
     * Listen to the world without changing it (for recordings, src/sim/recording.js).
     *   listener.onDeliver(m, t)   each measurement as it is handed to the estimators,
     *                              in delivery order (a copy; t = this step's time)
     *   listener.onStep(t, truth)  once per step, after delivery, truth = { x, y } at t
     * Both are optional. Returns a function that removes the listener.
     */
    tap(listener) {
      taps.add(listener);
      return () => taps.delete(listener);
    },
    /**
     * Cheap per-tick read for the live driver (not part of the UI contract):
     * t, truth now, the active estimator's estimate (or null), the active estimator's robot
     * (true pose: a camera riding on it, see live.camera) and a config copy.
     */
    /**
     * Hold every robot where it is (true) or let them chase their estimates again (false).
     * The estimators are not affected. Not part of the UI contract: the live driver uses it
     * to keep a moving camera still while the target's identity is unsettled.
     */
    setHold(flag) {
      hold = Boolean(flag);
    },
    /**
     * Drive every robot to {x, y} instead of its estimate (a search), or null to chase the
     * estimates again. setHold() wins over it. Not part of the UI contract, like setHold().
     */
    setGoal(g) {
      goal = g && Number.isFinite(g.x) && Number.isFinite(g.y) ? { x: g.x, y: g.y } : null;
    },
    peek() {
      const est = lastEst[config.active] ?? null;
      const robot = robots[config.active]?.state() ?? null;
      return { t, truth: target.state(), est: est ? { ...est } : null, robot, config: structuredClone(config) };
    },
  };
}

/**
 * Clean a list of alternative candidates (Measurement.alts): keep the entries whose x, y
 * and score are all finite numbers, as fresh { x, y, score } objects, in the order given
 * (the contract says best first; the live driver sends them sorted). Anything that is
 * not an array gives []. Used by world.inject and by replay (src/sim/replay.js), so a
 * hand-edited recording is held to the same rule as a live run.
 */
export function cleanAlts(alts) {
  if (!Array.isArray(alts)) return [];
  const out = [];
  for (const a of alts) {
    if (a && Number.isFinite(a.x) && Number.isFinite(a.y) && Number.isFinite(a.score)) {
      out.push({ x: a.x, y: a.y, score: a.score });
    }
  }
  return out;
}

/**
 * A copy of a measurement that shares nothing with the original, alts included, so a
 * view() reader or a tap listener can't reach into what the estimators hold.
 */
function copyMeasurement(m) {
  return m.alts ? { ...m, alts: m.alts.map((a) => ({ ...a })) } : { ...m };
}

function defaultSigma(config, sensor) {
  const live = config.live ?? {};
  const s = sensor === 'slow' ? live.remoteSigmaM : live.localSigmaM;
  return Number.isFinite(s) && s > 0 ? s : config.sensors[sensor].noiseM;
}

function dist(a, b) {
  return a.z != null && b.z != null ? Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) : Math.hypot(a.x - b.x, a.y - b.y);
}
