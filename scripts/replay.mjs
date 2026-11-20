// Replay recordings made with scripts/split-brain.mjs --record (format: src/sim/recording.js).
// The five estimators run again on exactly the measurements each run delivered, so
// different settings can be compared on the SAME data instead of on two noisy live runs.
//
//   node scripts/replay.mjs <files...> [--patch '{"estimators":{"gateChi2":12}}'] [--ab]
//
//   --patch <json>  a config patch applied over each recording's own settings
//   --ab            also compare five rules on every file, paired. All five use the gate
//                   at 9.21 and authorityRecover 3 (the GPU is gated, 3 rejections in a
//                   row reset onto it), even on a recording made with other settings,
//                   unless --patch sets those two. The first four have the cross-check
//                   (estimators.localCheck) off, unless --patch turns it on:
//                     persist  maxSpeedMps 0, associate off: last round's rule, persistence only
//                     speed    maxSpeedMps 6: a teleport (a GPU answer too far away to be
//                              reachable) doesn't count toward a recovery, velocities capped
//                     assoc    associate on: the filter may take one of the GPU's runner-up
//                              detections (alts) when the top pick doesn't fit
//                     both     speed limit and association together
//                     check    both, plus the cross-check: at every GPU answer, compare
//                              it with the local reading from the same moment; if they
//                              disagree, mute the local detector until they agree again,
//                              and believe that GPU answer (the current defaults)
//                   then the median and the worst file for each, and on how many files
//                   'both' beat 'persist' and 'check' beat 'both'. Association needs alts in the recording, which
//                   only version-2 recordings of live GPU runs have; on a file without
//                   them 'assoc' scores exactly like 'persist' and 'both' like 'speed'.
//
// Replay is open loop: the readings are fixed. In a live run the local detector searches
// near the estimate, so a different rule could have changed what it saw next. Replay
// can't model that; it compares rules on identical readings.

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, ESTIMATORS, mergeConfig } from '../src/contracts.js';
import { replayRecording, countWithAlts } from '../src/sim/replay.js';

const HELP = 'usage: node scripts/replay.mjs <recording.json ...> [--patch \'{json}\'] [--ab]';
// The A/B table: the two Kalman filters (gate, recovery, speed limit, association) and
// dead reckoning (only the speed limit's velocity cap, rule 3, touches it).
const AB_IDS = ['rewind', 'kf-arrival', 'extrap'];

// Pinned, not read from DEFAULTS: the A/B compares these exact rules, whatever a
// recording (or a later change to DEFAULTS) says. --patch can still override them.
const AB_BASE = { gateChi2: 9.21, authorityRecover: 3, localCheck: null };
const CHECK = DEFAULTS.estimators.localCheck; // the contract's cross-check, whatever its current settings

export const VARIANTS = [
  { key: 'persist', label: 'persist', patch: { estimators: { maxSpeedMps: 0, associate: false } } },
  { key: 'speed', label: 'speed', patch: { estimators: { maxSpeedMps: 6, associate: false } } },
  { key: 'assoc', label: 'assoc', patch: { estimators: { maxSpeedMps: 0, associate: true } } },
  { key: 'both', label: 'both', patch: { estimators: { maxSpeedMps: 6, associate: true } } },
  { key: 'check', label: 'check', patch: { estimators: { maxSpeedMps: 6, associate: true, localCheck: CHECK } } },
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
 *   [{ name, rec, withAlts, rows: { persist: rows, speed: rows, assoc: rows, both: rows, check: rows } }]
 * withAlts: how many of the file's readings carry alts (0 = association can't change anything).
 * Order: the recording's own settings, then AB_BASE (gate 9.21, authorityRecover 3),
 * then `patch`, then the variant.
 */
export function runAB(recs, patch = {}) {
  const base = mergeConfig({ estimators: AB_BASE }, patch);
  return recs.map(({ name, rec }) => ({
    name, rec, withAlts: countWithAlts(rec),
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
    `${rec.measurements.length} readings`, altsNote(rec),
  ];
  return `${name}: ${bits.join(', ')}${m.model ? `\n  model ${m.model}` : ''}${m.date ? `, recorded ${m.date}` : ''}`;
}

/** "N with alts", spelled out for files that can't have any (version 1). */
function altsNote(rec) {
  const n = countWithAlts(rec);
  const v = rec.version ?? 1;
  if (v < 2) return `0 with alts (version-1 recording: no alts, so association can't show here)`;
  return n ? `${n} with alts` : '0 with alts (association can\'t change anything here)';
}

function printFile(name, rec, patch) {
  const rows = replayRecording(rec, patch, warm(rec)).sort((a, b) => a.rmse - b.rmse);
  console.log(`\n${describe(name, rec)}`);
  if (Object.keys(patch).length) console.log(`  patch ${JSON.stringify(patch)}`);
  console.log(`\n  ${pad('estimator', 20)}${lpad('rmse', 8)}${lpad('p95', 8)}${lpad('max', 8)}${lpad('>1 m s', 8)}${lpad('gated', 7)}${lpad('recov', 7)}${lpad('implaus', 9)}${lpad('assoc', 7)}`);
  console.log(`  ${'-'.repeat(82)}`);
  for (const r of rows) {
    console.log(`  ${pad(r.label, 20)}${lpad(cm(r.rmse), 8)}${lpad(cm(r.p95), 8)}${lpad(cm(r.max), 8)}${lpad(sec(r.msOver1m), 8)}${lpad(r.gated, 7)}${lpad(r.recoveries, 7)}${lpad(r.implausible, 9)}${lpad(r.associated, 7)}`);
  }
}

function printAB(results, patch) {
  const n = results.length;
  const W = 25;
  console.log(`\nA/B: five rules on the same ${n} recording${n === 1 ? '' : 's'}, all with ${JSON.stringify(AB_BASE)}`);
  console.log(`  ${VARIANTS.map((v) => `${v.label} = ${JSON.stringify(v.patch.estimators)}`).join('; ')}`);
  if (Object.keys(patch).length) console.log(`  plus patch ${JSON.stringify(patch)}`);
  console.log('  Newest arrival and Interpolate take every reading and never project with a velocity, so their errors score the same under all five.');
  const noAlts = results.filter((f) => !f.withAlts).map((f) => f.name);
  if (noAlts.length) {
    console.log(`  No reading carries alts in ${noAlts.length === n ? 'any of these files' : noAlts.join(', ')}: there 'assoc' = 'persist' and 'both' = 'speed'.`);
    console.log('  (Version-1 recordings never have alts; record a new live run to see association.)');
  }
  for (const id of AB_IDS) {
    console.log(`\n  ${labelOf[id]}: rmse / max in cm, time more than 1 m off in s, recoveries`);
    console.log(`  ${pad('file', 28)}${VARIANTS.map((v) => lpad(v.label, W)).join('')}`);
    console.log(`  ${'-'.repeat(28 + W * VARIANTS.length)}`);
    for (const f of results) {
      const cells = VARIANTS.map((v) => {
        const r = f.rows[v.key][id];
        return lpad(`${cm(r.rmse)} / ${cm(r.max)}  ${sec(r.msOver1m)}  ${r.recoveries}`, W);
      });
      console.log(`  ${pad(f.name.slice(0, 27), 28)}${cells.join('')}`);
    }
    if (n > 1) {
      for (const [what, pick, fmt] of [['rmse cm', (r) => r.rmse, cm], ['max cm', (r) => r.max, cm], ['>1 m s', (r) => r.msOver1m, sec]]) {
        const cells = VARIANTS.map((v) => {
          const mw = medianWorst(results.map((f) => pick(f.rows[v.key][id])));
          return lpad(`${fmt(mw.median)} / ${fmt(mw.worst)}`, W);
        });
        console.log(`  ${pad(`${what}: median / worst`, 28)}${cells.join('')}`);
      }
    }
    // Paired: on how many files did both fixes together beat persistence alone, and
    // did the cross-check beat both?
    for (const [a, b] of [['both', 'persist'], ['check', 'both']]) {
      const p = pairedCount(results, id, a, b);
      console.log(`  ${a} vs ${b}, rmse: better on ${p.better}, same on ${p.same}, worse on ${p.worse} of ${n}`);
    }
  }
  console.log('');
}

/** Paired comparison of variant `a` against `b` on one estimator: files where a's rmse is lower / equal / higher. */
export function pairedCount(results, id, a, b) {
  const better = results.filter((f) => f.rows[a][id].rmse < f.rows[b][id].rmse).length;
  const same = results.filter((f) => f.rows[a][id].rmse === f.rows[b][id].rmse).length;
  return { better, same, worse: results.length - better - same };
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
