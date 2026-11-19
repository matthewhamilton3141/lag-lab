// npm run bench — score every estimator on identical data, then sweep the remote
// model's latency. Optional: node scripts/bench.mjs [motion]   (wander|loop|zigzag)
import { runBench, runSweep } from '../src/sim/bench.js';
import { ESTIMATORS } from '../src/contracts.js';

const motion = process.argv[2];
const config = motion ? { target: { motion } } : {};
const label = motion ?? 'defaults (wander)';

const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);
const cm = (m) => (Number.isFinite(m) ? (m * 100).toFixed(1) : '—');

console.log(`\nLag Lab bench — ${label}, 5 seeds × 60 s, errors in cm\n`);
const rows = runBench({ config }).sort((a, b) => a.rmse - b.rmse);
console.log(`${pad('estimator', 20)}${lpad('rmse', 8)}${lpad('p95', 8)}${lpad('chase', 8)}`);
console.log('-'.repeat(44));
for (const r of rows) console.log(`${pad(r.label, 20)}${lpad(cm(r.rmse), 8)}${lpad(cm(r.p95), 8)}${lpad(cm(r.chaseRmse), 8)}`);

const values = [0, 50, 100, 200, 300, 500, 800];
console.log(`\nSweep: remote model latency (ms) → estimate rmse (cm), 3 seeds × 30 s\n`);
const sw = runSweep({ param: 'sensors.slow.latencyMs', values, config });
console.log(pad('estimator', 20) + values.map((v) => lpad(v, 7)).join(''));
console.log('-'.repeat(20 + 7 * values.length));
for (const e of ESTIMATORS) console.log(pad(e.label, 20) + sw.rows[e.id].map((v) => lpad(cm(v), 7)).join(''));
console.log('');
