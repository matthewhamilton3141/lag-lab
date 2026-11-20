// Replay a recording (src/sim/recording.js): run the five estimators again on exactly
// the measurements a run delivered, at the moments it delivered them, and score them
// against the recorded truth. Pure: runs in node and the browser.
//
// "Open loop": the measurements are fixed. In a live run the local detector searches
// near the active estimator's estimate, so a different setting could have changed
// what the local detector saw next. Replay can't know that. It answers a narrower,
// sharper question: given these exact readings, which estimator settings do best?
//
// Replaying a recording of a simulated world with the settings it was recorded with
// reproduces that world's errors exactly (test/replay.test.js), because the world
// does the same thing: hand each tick's arrivals to every estimator in order, then
// ask each one for an estimate at that tick.

import { DEFAULTS, ESTIMATORS, TICK_MS, mergeConfig } from '../contracts.js';
import { createEstimator } from './estimators/index.js';
import { createRobot } from './robot.js';
import { cleanAlts } from './world.js';
import { RECORDING_VERSION } from './recording.js';

const BAD_M = 1; // msOver1m counts the time an estimate was more than this far off

/** The config a replay runs with: DEFAULTS, then the recording's own patch, then `configPatch`. */
export function replayConfig(rec, configPatch) {
  return mergeConfig(mergeConfig(DEFAULTS, rec?.meta?.configPatch ?? {}), configPatch ?? {});
}

/**
 * Replay tick by tick. Returns everything, per tick:
 *   { t: number[], err: {id: (number|null)[]}, chase: {id: number[]}, stats: {id: stats()}, config }
 * err is |estimate - truth| in meters (null before an estimator has any data).
 */
export function replaySeries(rec, configPatch) {
  checkRecording(rec);
  const config = replayConfig(rec, configPatch);
  const getConfig = () => config;
  const dtMs = rec.meta?.tickMs ?? TICK_MS;
  const ids = ESTIMATORS.map((e) => e.id);
  const est = Object.fromEntries(ids.map((id) => [id, createEstimator(id, getConfig)]));
  const robots = Object.fromEntries(ids.map((id) => [id, createRobot(getConfig)]));
  const ms = recordingMeasurements(rec);
  const out = { t: [], err: {}, chase: {}, stats: {}, config };
  for (const id of ids) { out.err[id] = []; out.chase[id] = []; }

  let next = 0;
  for (const [t, x, y] of rec.truth) {
    // Everything the world delivered on this tick, in the order it delivered it.
    while (next < ms.length && ms[next].tArrive <= t) {
      const m = ms[next++];
      for (const id of ids) est[id].onMeasurement(m, t);
    }
    out.t.push(t);
    for (const id of ids) {
      const e = est[id].estimate(t);
      robots[id].step(dtMs, e);
      const r = robots[id].state();
      out.err[id].push(e ? Math.hypot(e.x - x, e.y - y) : null);
      out.chase[id].push(Math.hypot(r.x - x, r.y - y));
    }
  }
  for (const id of ids) out.stats[id] = est[id].stats();
  return out;
}

/**
 * The measurements a replay feeds the estimators, in delivery order: copies (the
 * recording itself is never changed), id filled in from the position if a hand-made
 * file left it out, and `alts` cleaned like world.inject cleans them (bad entries
 * dropped; none left = no `alts` key). A version-1 recording has no alts, so its
 * measurements come out exactly as before version 2 existed.
 */
export function recordingMeasurements(rec) {
  checkRecording(rec);
  return rec.measurements.map((m, i) => {
    const { alts, ...rest } = m;
    const out = { ...rest, id: m.id ?? i + 1 };
    const clean = cleanAlts(alts);
    if (clean.length) out.alts = clean;
    return out;
  });
}

/** How many of a recording's measurements carry at least one usable alt. */
export function countWithAlts(rec) {
  return recordingMeasurements(rec).filter((m) => m.alts).length;
}

/**
 * Score a recording like runBench (src/sim/bench.js) scores a simulated run.
 * @param {object} rec            a recording
 * @param {object} [configPatch]  applied over the recording's own config
 * @param {{warmupMs?: number}} [opts]  ticks at or before warmupMs are not scored (default 2000)
 * @returns {{id, label, rmse, p95, max, msOver1m, chaseRmse, gated, recoveries, implausible, associated, rewinds, dropped, n}[]}
 *   rmse/p95/max: |estimate - truth| in meters; msOver1m: time with that error above 1 m.
 *   implausible: GPU readings too far away to be reachable (estimators.maxSpeedMps);
 *   associated: frames where a filter used one of the alts instead of the top pick.
 */
export function replayRecording(rec, configPatch, { warmupMs = 2000 } = {}) {
  const s = replaySeries(rec, configPatch);
  const dtMs = rec.meta?.tickMs ?? TICK_MS;
  return ESTIMATORS.map(({ id, label }) => {
    const errs = [];
    let c2 = 0, n = 0, bad = 0;
    s.t.forEach((t, i) => {
      if (t <= warmupMs) return;
      const e = s.err[id][i];
      if (e !== null) { errs.push(e); if (e > BAD_M) bad++; }
      c2 += s.chase[id][i] ** 2;
      n++;
    });
    const sorted = Float64Array.from(errs).sort();
    const st = s.stats[id];
    return {
      id, label,
      rmse: sorted.length ? Math.sqrt(sorted.reduce((a, v) => a + v * v, 0) / sorted.length) : NaN,
      p95: sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : NaN,
      max: sorted.length ? sorted[sorted.length - 1] : NaN,
      msOver1m: bad * dtMs,
      chaseRmse: n ? Math.sqrt(c2 / n) : NaN,
      gated: st.gated ?? 0,
      recoveries: st.recoveries ?? 0,
      implausible: st.implausible ?? 0,
      associated: st.associated ?? 0,
      rewinds: st.rewinds ?? 0,
      dropped: st.dropped ?? 0,
      n: sorted.length,
    };
  });
}

function checkRecording(rec) {
  if (!rec || !Array.isArray(rec.truth) || !Array.isArray(rec.measurements)) {
    throw new Error('not a recording: expected { meta, truth: [...], measurements: [...] }');
  }
  // Version 1 (no alts) and 2 (optional alts) both replay; see src/sim/recording.js.
  if (rec.version != null && rec.version > RECORDING_VERSION) throw new Error(`recording version ${rec.version} is newer than this code`);
}
