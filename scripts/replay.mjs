// Replay recordings made with scripts/split-brain.mjs --record (format: src/sim/recording.js).
// The five estimators run again on exactly the measurements each run delivered, so
// different settings can be compared on the SAME data instead of on two noisy live runs.
//
//   node scripts/replay.mjs <files...> [--patch '{"estimators":{"gateChi2":12}}'] [--ab]
//
//   --patch <json>  a config patch applied over each recording's own settings
//   --ab            also compare three outlier rules on every file, paired:
//                     old rule  authorityRecover 0: the remote model is never gated
//                     new rule  authorityRecover 3: gated, but 3 rejections in a row reset onto it
//                     no gate   gateChi2 0: every reading goes in
//                   then the median and the worst file for each. The old and new rules use
//                   the contract's gate (9.21) even on a recording made with --gate 0,
//                   unless --patch sets gateChi2.
//
// Replay is open loop: the readings are fixed. In a live run the local detector searches
// near the estimate, so a different rule could have changed what it saw next. Replay
// can't model that; it compares rules on identical readings.

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, ESTIMATORS, mergeConfig } from '../src/contracts.js';
import { replayRecording } from '../src/sim/replay.js';

const HELP = 'usage: node scripts/replay.mjs <recording.json ...> [--patch \'{json}\'] [--ab]';
const FILTERS = ['rewind', 'kf-arrival']; // the only two that gate, so the only two the A/B changes

export const VARIANTS = [
  { key: 'old', label: 'old rule (0)', patch: { estimators: { authorityRecover: 0 } } },
  { key: 'new', label: 'new rule (3)', patch: { estimators: { authorityRecover: 3 } } },
  { key: 'off', label: 'no gate', patch: { estimators: { gateChi2: 0 } } },
];

function parseArgs(argv) {
  const out = { files: [], patch: {}, ab: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--patch') {
      try { out.patch = JSON.parse(argv[++i]); } catch (err) { throw new Error(`--patch is not valid JSON: ${err.message}`); }
    } else if (a === '--ab') out.ab = true;
    else if (a === '--help' || a === '-h') { console.log(HELP); process.exit(0); }
    else if (a.startsWith('--')) { console.error(`unknown flag ${a}\n${HELP}`); process.exit(2); }
    else out.files.push(a);
  }
  if (!out.files.length) { console.error(HELP); process.exit(2); }
  return out;
}

/**
 * The A/B on a list of recordings. Returns, per file, the rows of each variant:
 *   [{ name, rec, rows: { old: rows, new: rows, off: rows } }]
 * The gate is switched on at the contract's value first (unless `patch` sets it), then
 * `patch`, then the variant.
 */
export function runAB(recs, patch = {}) {
  const base = mergeConfig({ estimators: { gateChi2: DEFAULTS.estimators.gateChi2 } }, patch);
  return recs.map(({ name, rec }) => ({
    name, rec,
    rows: Object.fromEntries(VARIANTS.map((v) => [v.key, byId(replayRecording(rec, mergeConfig(base, v.patch), warm(rec)))])),
  }));
}

/** Median and worst (largest) of a list of numbers. */
export function medianWorst(values) {
  const s = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return { median: NaN, worst: NaN };
  const mid = s.length >> 1;
  return { median: s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2, worst: s[s.length - 1] };
}

const warm = (rec) => ({ warmupMs: rec.meta?.warmupMs ?? 2000 });
const byId = (rows) => Object.fromEntries(rows.map((r) => [r.id, r]));
const cm = (m) => (Number.isFinite(m) ? (m * 100).toFixed(1) : '-');
const sec = (ms) => (Number.isFinite(ms) ? (ms / 1000).toFixed(1) : '-');
const pad = (s, k) => String(s).padEnd(k);
const lpad = (s, k) => String(s).padStart(k);
const labelOf = Object.fromEntries(ESTIMATORS.map((e) => [e.id, e.label]));

function describe(name, rec) {
  const m = rec.meta ?? {};
  const live = m.remoteOnly ? 'remote live, local simulated' : 'remote + local live';
  const bits = [
    `seed ${m.seed ?? '?'}`, m.motion ?? '?', `${sec(m.durationMs)} s`, live,
    `gate ${m.gate > 0 ? m.gate : 'off'}`, `hint ${m.hint ?? '?'}`,
    `${rec.measurements.length} readings`,
  ];
  return `${name}: ${bits.join(', ')}${m.model ? `\n  model ${m.model}` : ''}${m.date ? `, recorded ${m.date}` : ''}`;
}

function printFile(name, rec, patch) {
  const rows = replayRecording(rec, patch, warm(rec)).sort((a, b) => a.rmse - b.rmse);
  console.log(`\n${describe(name, rec)}`);
  if (Object.keys(patch).length) console.log(`  patch ${JSON.stringify(patch)}`);
  console.log(`\n  ${pad('estimator', 20)}${lpad('rmse', 8)}${lpad('p95', 8)}${lpad('max', 8)}${lpad('>1 m s', 8)}${lpad('gated', 7)}${lpad('recov', 7)}`);
  console.log(`  ${'-'.repeat(66)}`);
  for (const r of rows) {
    console.log(`  ${pad(r.label, 20)}${lpad(cm(r.rmse), 8)}${lpad(cm(r.p95), 8)}${lpad(cm(r.max), 8)}${lpad(sec(r.msOver1m), 8)}${lpad(r.gated, 7)}${lpad(r.recoveries, 7)}`);
  }
}

function printAB(results, patch) {
  const n = results.length;
  console.log(`\nA/B: three outlier rules on the same ${n} recording${n === 1 ? '' : 's'}`);
  console.log(`  ${VARIANTS.map((v) => `${v.label} = ${JSON.stringify(v.patch.estimators)}`).join('; ')}`);
  if (Object.keys(patch).length) console.log(`  plus patch ${JSON.stringify(patch)}`);
  console.log('  Newest arrival, Interpolate and Dead reckoning take every reading, so they score the same under all three.');
  for (const id of FILTERS) {
    console.log(`\n  ${labelOf[id]}: rmse / max in cm, time more than 1 m off in s, recoveries`);
    console.log(`  ${pad('file', 28)}${VARIANTS.map((v) => lpad(v.label, 26)).join('')}`);
    console.log(`  ${'-'.repeat(28 + 26 * VARIANTS.length)}`);
    for (const f of results) {
      const cells = VARIANTS.map((v) => {
        const r = f.rows[v.key][id];
        return lpad(`${cm(r.rmse)} / ${cm(r.max)}  ${sec(r.msOver1m)}  ${r.recoveries}`, 26);
      });
      console.log(`  ${pad(f.name.slice(0, 27), 28)}${cells.join('')}`);
    }
    if (n > 1) {
      for (const [what, pick, fmt] of [['rmse cm', (r) => r.rmse, cm], ['max cm', (r) => r.max, cm], ['>1 m s', (r) => r.msOver1m, sec]]) {
        const cells = VARIANTS.map((v) => {
          const mw = medianWorst(results.map((f) => pick(f.rows[v.key][id])));
          return lpad(`${fmt(mw.median)} / ${fmt(mw.worst)}`, 26);
        });
        console.log(`  ${pad(`${what}: median / worst`, 28)}${cells.join('')}`);
      }
    }
    // Paired: on how many files did the new rule beat the old one?
    const better = results.filter((f) => f.rows.new[id].rmse < f.rows.old[id].rmse).length;
    const same = results.filter((f) => f.rows.new[id].rmse === f.rows.old[id].rmse).length;
    console.log(`  new rule vs old rule, rmse: better on ${better}, same on ${same}, worse on ${n - better - same} of ${n}`);
  }
  console.log('');
}

// ------------------------------------------------------------------- main
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const opts = parseArgs(process.argv.slice(2));
  const recs = opts.files.map((f) => ({ name: basename(f), rec: JSON.parse(readFileSync(f, 'utf8')) }));
  console.log(`\nReplay: errors vs the recorded truth, after each recording's warm-up (2 s). Errors in cm; ">1 m s" = seconds more than 1 m off.`);
  for (const { name, rec } of recs) printFile(name, rec, opts.patch);
  if (opts.ab) printAB(runAB(recs, opts.patch), opts.patch);
  else console.log('');
}
