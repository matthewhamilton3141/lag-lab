// Recordings: save exactly what the estimators saw during a run, so it can be replayed
// later (src/sim/replay.js) with different settings, on the SAME data.
//
// A live run is never repeatable: network timing, the GPU and the local detector's
// lock-on all change from run to run, so two 60 s runs with identical settings can
// disagree by a factor of six. Comparing two settings on two different runs mostly
// measures that luck. Comparing them on one recording measures the settings.
//
// Recording format (plain JSON, version 2):
//   {
//     format: 'lag-lab-recording', version: 2,
//     meta: { seed, motion, durationMs, tickMs, gate, hint, url, model, date, configPatch, ... },
//     truth: [[t, x, y], ...],          // the true target, once per world tick (t in ms, x/y in m)
//     measurements: [                   // every measurement, in the order the world delivered it
//       { id, sensor, tCapture, tArrive, x, y, sigma, alts? }, ...
//     ],
//   }
// meta.configPatch is the config patch the world was created with (a patch over
// DEFAULTS in src/contracts.js); replay starts from it. Positions and sigma are rounded
// to `decimals` places (default 4, i.e. 0.1 mm), which keeps a 60 s run well under a
// megabyte and changes errors by far less than a millimeter.
//
// Version 2 adds one optional field: `alts`, the detector's other candidates from the
// same frame ([{ x, y, score }, ...], best first, Measurement.alts in contracts.js),
// rounded like x and y. It is only written when a measurement has alts (live GPU
// answers do, simulated sensors never), so a sim-only version-2 recording looks exactly
// like a version-1 one apart from the number. Everything version 1 had is still there
// with the same meaning, so a reader that ignores `alts` reads a version-2 file
// correctly. A version-1 file simply has no alts: replaying it can never show data
// association (estimators.associate), because there were no candidates to choose from.

import { TICK_MS } from '../contracts.js';

export const RECORDING_FORMAT = 'lag-lab-recording';
export const RECORDING_VERSION = 2;

/**
 * Start recording a world from its next step on. Attach it before the first step to
 * get the whole run.
 * @param {object} world          a world from createWorld()
 * @param {object} [opts]
 * @param {number|null} [opts.decimals]  decimal places kept for x, y, sigma and alts (null = all)
 * @returns {{ stop(): void, result(meta?: object): object }}
 *   result(meta) returns the recording; meta.durationMs defaults to the recorded length.
 */
export function createRecorder(world, { decimals = 4 } = {}) {
  const round = decimals == null ? (v) => v : roundTo(decimals);
  const truth = [];
  const measurements = [];
  const untap = world.tap({
    onDeliver(m) {
      const r = {
        id: m.id, sensor: m.sensor, tCapture: m.tCapture, tArrive: m.tArrive,
        x: round(m.x), y: round(m.y), sigma: round(m.sigma),
      };
      if (m.alts?.length) r.alts = m.alts.map((a) => ({ x: round(a.x), y: round(a.y), score: round(a.score) }));
      measurements.push(r);
    },
    onStep(t, p) {
      truth.push([t, round(p.x), round(p.y)]);
    },
  });
  return {
    stop: untap,
    result(meta = {}) {
      const durationMs = truth.length ? truth[truth.length - 1][0] : 0;
      return {
        format: RECORDING_FORMAT,
        version: RECORDING_VERSION,
        meta: { durationMs, tickMs: TICK_MS, ...meta },
        truth: truth.slice(),
        measurements: measurements.slice(),
      };
    },
  };
}

function roundTo(decimals) {
  const k = 10 ** decimals;
  return (v) => Math.round(v * k) / k;
}
