// npm run bench — score every estimator on identical data, then sweep the remote
// model's latency. Optional: node scripts/bench.mjs [motion] [--3d] [--patch '{json}']
//   motion  wander|loop|zigzag (2D and 3D), throw (3D only: a ball under gravity)
//   --3d    world.dims 3: the target flies, readings and estimates have a height, and the
//           cameras see depth worse than direction (src/sim/sensors.js measure3d)
// "gated" is how many measurements a filter rejected as outliers (all 5 seeds together).
// "recov" is how many times a filter gave up on its own picture and reset onto the
// remote model (the authority), because the remote model disagreed 3 times in a row.
import { runBench, runSweep } from '../src/sim/bench.js';
import { ESTIMATORS } from '../src/contracts.js';

import { mergeConfig } from '../src/contracts.js';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const pi = args.indexOf('--patch');
const patch = pi >= 0 ? JSON.parse(args[pi + 1]) : {};
const motion = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--patch');
const is3d = flag('--3d') || motion === 'throw';
let config = motion ? { target: { motion } } : {};
if (is3d) config = mergeConfig(config, { world: { dims: 3 } });
// The thrown ball falls at up to ~9 m/s: the 2D world's 6 m/s speed limit would clip it.
if (motion === 'throw') config = mergeConfig(config, { estimators: { maxSpeedMps: 12 } });
config = mergeConfig(config, patch);
const label = `${motion ?? 'defaults (wander)'}${is3d ? ', 3D' : ''}${pi >= 0 ? `, patch ${JSON.stringify(patch)}` : ''}`;

const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);
const cm = (m) => (Number.isFinite(m) ? (m * 100).toFixed(1) : '—');

console.log(`\nLag Lab bench — ${label}, 5 seeds × 60 s, errors in cm\n`);
const rows = runBench({ config }).sort((a, b) => a.rmse - b.rmse);
console.log(`${pad('estimator', 20)}${lpad('rmse', 8)}${lpad('p95', 8)}${lpad('chase', 8)}${lpad('gated', 8)}${lpad('recov', 8)}`);
console.log('-'.repeat(60));
for (const r of rows) console.log(`${pad(r.label, 20)}${lpad(cm(r.rmse), 8)}${lpad(cm(r.p95), 8)}${lpad(cm(r.chaseRmse), 8)}${lpad(r.gated, 8)}${lpad(r.recoveries, 8)}`);

const values = [0, 50, 100, 200, 300, 500, 800];
console.log(`\nSweep: remote model latency (ms) → estimate rmse (cm), 3 seeds × 30 s\n`);
const sw = runSweep({ param: 'sensors.slow.latencyMs', values, config });
console.log(pad('estimator', 20) + values.map((v) => lpad(v, 7)).join(''));
console.log('-'.repeat(20 + 7 * values.length));
for (const e of ESTIMATORS) console.log(pad(e.label, 20) + sw.rows[e.id].map((v) => lpad(cm(v), 7)).join(''));
console.log('');
