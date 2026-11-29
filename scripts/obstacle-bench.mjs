// Obstacle bench: a safety-biased authority for disagreements between a fast local sensor
// and a slow remote one (src/sim/obstacles.js). Sim time only, deterministic per seed,
// about 14 s for both tables (50 seeds) on one core.
//
//   node scripts/obstacle-bench.mjs [--seeds 50] [--seconds 60] [--patch '{json}'] [--json out.json]
//
// The robot drives forward along a path; obstacles appear 1-10 m ahead of it (one every
// 4 s on average; 40% last 1-4 s, the rest 6-15 s) and it brakes when it believes one is
// within 1.5 m. Sensors (defaults in OBSTACLE_DEFAULTS, override with --patch):
//   fast   30 Hz, 40 +- 15 ms late, 8 m range, 15 cm noise, blind to 20% of obstacles,
//          misses 10% of frames, 0.3 ghosts/s lasting 0.1-0.6 s
//   remote 1 Hz, 1200 +- 300 ms late (VLM-like), 10 m range, 5 cm noise, blind to 2%,
//          misses 5% of frames, a one-off phantom in 3% of answers
// Every rule faces the same obstacles, ghosts, misses and latencies (common random numbers),
// placed relative to its own robot.
//
// Rules (first table): oracle (stops exactly when a real obstacle is within 1.5 m: the cost
// of stopping when you must), newest (newest arrival wins), fast, remote, or (newest fast
// OR newest remote), safety (believed until a newer trusted measurement rules it out; see
// src/sim/obstacles.js). The second table varies safety's clearing rule.
//
// Metrics, totals over all seeds unless noted:
//   met        obstacles that came within 1.5 m of the robot (a robot that stops more meets fewer)
//   coll       collisions (robot within 0.5 m of a real obstacle; it is then removed)
//   fstop      false stops: the robot came to a halt (< 0.05 m/s, after > 0.3 m/s) with no
//              real obstacle within 1.5 + 0.5 m ahead
//   fstop s    seconds told to stop with no real obstacle within 2 m ahead (includes waiting on
//              after an obstacle has gone, and brakes too short to halt)
//   stopped s  seconds at < 0.05 m/s, for any reason
//   progress   mean distance driven per run (m)
//   fs/avoid   false stops bought per collision avoided, against newest:
//              (fstop - fstop_newest) / (coll_newest - coll); "—" if none avoided
//   s/avoid    the same in false-stop seconds

import { writeFileSync } from 'node:fs';
import { runObstacleSim } from '../src/sim/obstacles.js';
import { mergeConfig } from '../src/contracts.js';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const nSeeds = Number(opt('seeds', 50));
const seconds = Number(opt('seconds', 60));
const basePatch = mergeConfig(JSON.parse(opt('patch', '{}')), { seconds });
const jsonOut = opt('json', null);

function total(rule, patch = {}) {
  const t = { collisions: 0, falseStops: 0, falseStopMs: 0, stoppedMs: 0, progressM: 0, encountered: 0, spawned: 0 };
  for (let seed = 1; seed <= nSeeds; seed++) {
    const m = runObstacleSim({ seed, rule, patch: mergeConfig(basePatch, patch) });
    for (const k of Object.keys(t)) t[k] += m[k];
  }
  t.progressM /= nSeeds;
  return t;
}

const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);
const header = `${pad('rule', 34)}${lpad('met', 6)}${lpad('coll', 6)}${lpad('fstop', 7)}${lpad('fstop s', 9)}${lpad('stopped s', 11)}${lpad('progress', 10)}${lpad('fs/avoid', 10)}${lpad('s/avoid', 9)}`;

function row(label, t, base) {
  const avoided = base.collisions - t.collisions;
  const per = (x) => (avoided > 0 ? (x / avoided).toFixed(1) : '—');
  return `${pad(label, 34)}${lpad(t.encountered, 6)}${lpad(t.collisions, 6)}${lpad(t.falseStops, 7)}${lpad((t.falseStopMs / 1000).toFixed(0), 9)}` +
    `${lpad((t.stoppedMs / 1000).toFixed(0), 11)}${lpad(t.progressM.toFixed(1), 10)}` +
    `${lpad(per(t.falseStops - base.falseStops), 10)}${lpad(per((t.falseStopMs - base.falseStopMs) / 1000), 9)}`;
}

const out = { seeds: nSeeds, seconds, patch: basePatch, rules: {}, clearing: {} };
console.log(`\nObstacle bench — ${nSeeds} seeds × ${seconds} s, totals over all seeds (progress: mean per run)\n`);
const base = total('newest');
const rules = [
  ['oracle', 'oracle (truth, for reference)'],
  ['newest', 'newest arrival (baseline)'],
  ['fast', 'fast only'],
  ['remote', 'remote only'],
  ['or', 'either says obstacle (OR)'],
  ['safety', 'safety-biased (defaults)'],
];
console.log(header);
console.log('-'.repeat(header.length));
for (const [rule, label] of rules) {
  const t = rule === 'newest' ? base : total(rule);
  out.rules[rule] = t;
  console.log(row(label, t, base));
}

console.log(`\nSafety-biased: who may clear a reported obstacle (fs/avoid against newest)\n`);
const variants = [
  ['fast clears anything, N=5', { belief: { fastClears: 'any' } }],
  ['fast clears own, N=1', { belief: { fastClearN: 1 } }],
  ['fast clears own, N=3', { belief: { fastClearN: 3 } }],
  ['fast clears own, N=5 (default)', {}],
  ['fast clears own, N=10', { belief: { fastClearN: 10 } }],
  ['fast clears own, N=5, 2 remote', { belief: { remoteClearN: 2 } }],
  ['only the remote clears', { belief: { fastClears: 'none' } }],
  ['only the remote clears, 2 remote', { belief: { fastClears: 'none', remoteClearN: 2 } }],
];
console.log(header);
console.log('-'.repeat(header.length));
for (const [label, patch] of variants) {
  const t = total('safety', patch);
  out.clearing[label] = { patch, ...t };
  console.log(row(label, t, base));
}
console.log('');
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(out, null, 2));
