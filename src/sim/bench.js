// Headless benchmarks: run the world for a while over several seeds and score
// every estimator on identical data. Runs in node and in the browser.

import { ESTIMATORS, mergeConfig } from '../contracts.js';
import { createWorld } from './world.js';

/**
 * @param {object} [opts]
 * @param {object} [opts.config]      config patch over DEFAULTS
 * @param {number} [opts.durationMs]  per seed (default 60000)
 * @param {number[]} [opts.seeds]     default [1,2,3,4,5]
 * @param {number} [opts.warmupMs]    ignored at the start of each run (default 2000)
 * @returns {{id:string, label:string, rmse:number, p95:number, chaseRmse:number, rewinds:number, dropped:number, gated:number, recoveries:number}[]}
 *   rmse: estimate-vs-truth RMS error (m), p95: 95th percentile of that error,
 *   chaseRmse: robot-vs-truth RMS distance (m). Pooled over all seeds.
 *   rewinds/dropped/gated/recoveries: the estimator's stats() summed over seeds (gated = outliers
 *   rejected, recoveries = times a filter reset onto the authority after it kept disagreeing).
 */
export function runBench({ config = {}, durationMs = 60000, seeds = [1, 2, 3, 4, 5], warmupMs = 2000 } = {}) {
  const acc = Object.fromEntries(ESTIMATORS.map((e) => [e.id, { e: [], c2: 0, n: 0, rewinds: 0, dropped: 0, gated: 0, recoveries: 0 }]));
  for (const seed of seeds) {
    const w = createWorld(mergeConfig(config, { seed }));
    w.advance(warmupMs);
    const ticks = Math.floor((durationMs - warmupMs) / 10);
    for (let i = 0; i < ticks; i++) {
      w.step();
      const s = w.sample();
      for (const { id } of ESTIMATORS) {
        const a = acc[id];
        if (s.err[id] !== null) a.e.push(s.err[id]);
        a.c2 += s.chase[id] * s.chase[id];
        a.n++;
      }
    }
    const stats = w.view().stats;
    for (const { id } of ESTIMATORS) {
      acc[id].rewinds += stats[id]?.rewinds ?? 0;
      acc[id].dropped += stats[id]?.dropped ?? 0;
      acc[id].gated += stats[id]?.gated ?? 0;
      acc[id].recoveries += stats[id]?.recoveries ?? 0;
    }
  }
  return ESTIMATORS.map(({ id, label }) => {
    const a = acc[id];
    const sorted = Float64Array.from(a.e).sort();
    const rmse = sorted.length ? Math.sqrt(sorted.reduce((s, v) => s + v * v, 0) / sorted.length) : NaN;
    const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : NaN;
    return { id, label, rmse, p95, chaseRmse: a.n ? Math.sqrt(a.c2 / a.n) : NaN, rewinds: a.rewinds, dropped: a.dropped, gated: a.gated, recoveries: a.recoveries };
  });
}

/**
 * Sweep one config value and record a metric for every estimator.
 * @param {object} opts
 * @param {string} [opts.param]   dotted path, default 'sensors.slow.latencyMs' (alias: opts.path)
 * @param {number[]} opts.values
 * @param {object} [opts.config]  base patch
 * @param {number} [opts.durationMs]  per seed (default 30000)
 * @param {number[]} [opts.seeds]     default [1,2,3]
 * @param {'rmse'|'p95'|'chaseRmse'} [opts.metric]  default 'rmse'
 * @returns {{param:string, path:string, values:number[], metric:string, rows:Object<string, number[]>, rmse:Object<string, number[]>}}
 *   `path` and `rmse` are contract aliases of `param` and `rows` (`rmse` only equals `rows` when metric is 'rmse').
 */
export function runSweep({
  path, param = path ?? 'sensors.slow.latencyMs', values, config = {}, durationMs = 30000, seeds = [1, 2, 3], metric = 'rmse',
} = {}) {
  if (!Array.isArray(values) || values.length === 0) throw new Error('runSweep needs values');
  const rows = Object.fromEntries(ESTIMATORS.map((e) => [e.id, []]));
  for (const v of values) {
    const res = runBench({ config: mergeConfig(config, pathPatch(param, v)), durationMs, seeds });
    for (const r of res) rows[r.id].push(r[metric]);
  }
  return { param, path: param, values: values.slice(), metric, rows, rmse: rows };
}

/** 'a.b.c', 5 -> { a: { b: { c: 5 } } } */
export function pathPatch(path, value) {
  return path.split('.').reduceRight((acc, key) => ({ [key]: acc }), value);
}
