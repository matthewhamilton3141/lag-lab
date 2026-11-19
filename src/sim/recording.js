// Recordings: save exactly what the estimators saw during a run, so it can be replayed
// later (src/sim/replay.js) with different settings, on the SAME data.
//
// A live run is never repeatable: network timing, the GPU and the local detector's
// lock-on all change from run to run, so two 60 s runs with identical settings can
// disagree by a factor of six. Comparing two settings on two different runs mostly
// measures that luck. Comparing them on one recording measures the settings.
//
// Recording format (plain JSON, version 1):
//   {
//     format: 'lag-lab-recording', version: 1,
//     meta: { seed, motion, durationMs, tickMs, gate, hint, url, model, date, configPatch, ... },
//     truth: [[t, x, y], ...],          // the true target, once per world tick (t in ms, x/y in m)
//     measurements: [                   // every measurement, in the order the world delivered it
//       { id, sensor, tCapture, tArrive, x, y, sigma }, ...
//     ],
//   }
// meta.configPatch is the config patch the world was created with (a patch over
// DEFAULTS in src/contracts.js); replay starts from it. Positions and sigma are rounded
// to `decimals` places (default 4, i.e. 0.1 mm), which keeps a 60 s run well under a
// megabyte and changes errors by far less than a millimeter.

import { TICK_MS } from '../contracts.js';

export const RECORDING_FORMAT = 'lag-lab-recording';
export const RECORDING_VERSION = 1;

/**
 * Start recording a world from its next step on. Attach it before the first step to
 * get the whole run.
 * @param {object} world          a world from createWorld()
 * @param {object} [opts]
 * @param {number|null} [opts.decimals]  decimal places kept for x, y, sigma (null = all)
 * @returns {{ stop(): void, result(meta?: object): object }}
 *   result(meta) returns the recording; meta.durationMs defaults to the recorded length.
 */
export function createRecorder(world, { decimals = 4 } = {}) {
  const round = decimals == null ? (v) => v : roundTo(decimals);
  const truth = [];
  const measurements = [];
  const untap = world.tap({
    onDeliver(m) {
      measurements.push({
        id: m.id, sensor: m.sensor, tCapture: m.tCapture, tArrive: m.tArrive,
        x: round(m.x), y: round(m.y), sigma: round(m.sigma),
      });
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
