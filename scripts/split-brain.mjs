// Split brain, headless and in real time: the world runs on the wall clock, both
// sensors are live (the remote one is a real HTTP detector, the local one runs here),
// and the five estimators face real network + inference latency. Then the same seed is
// run fully simulated with the slow sensor's latency/jitter set to what was measured,
// so you can see how well the simulation predicts the real thing.
//
//   node scripts/split-brain.mjs [--url http://localhost:8765] [--seconds 60] [--motion wander]
//                                [--seed 1] [--remote-only] [--json out.json]
//                                [--gate 9.21] [--hint estimate|own] [--record run.json]
//                                [--patch '{"estimators":{"associate":false}}']
//
//   --gate <chi2>  outlier gate for the two Kalman filters (estimators.gateChi2);
//                  0 turns it off. Default: the contract's value. Applies to the sim twin too.
//   --hint <mode>  where the local detector looks (live.localHint):
//                  estimate = near the active estimator's estimate (default; a feedback loop),
//                  own      = near its own last hit (no feedback from the estimator).
//   --record <file> save the run as a recording (src/sim/recording.js): the truth every
//                  tick and every measurement exactly as the world delivered it. Replay it
//                  with node scripts/replay.mjs <file> [--ab] to compare settings on the
//                  SAME data, which a second live run can never give you. Remote
//                  readings keep the GPU's runner-up detections (alts) in the recording,
//                  so replay can compare data association on and off.
//   --twin <json>  a second, moving ball in the scene, drawn with this style (scene.js ball
//                  styles: '{}' identical, '{"ringGray":225,"ringFrom":0.9}' a thin white ring);
//                  same path as perception-bench's twin. The VLM is asked for the target as usual.
//   --twin-motion wander|swap  how the twin moves (src/sim/decoy.js): wander (default), or swap:
//                  it comes alongside the target and leaves along the target's path.
//   --patch <json> a config patch (over DEFAULTS in src/contracts.js) merged into the
//                  world config after every other flag, for the live run AND the sim
//                  twin, e.g. '{"estimators":{"maxSpeedMps":0}}' or '{"live":{"maxAlts":0}}'.
//                  The twin still simulates both sensors and uses the measured remote timing.
//
// The remote is usually the GPU box through an SSH tunnel (see protocol.js), or the
// mock: node scripts/mock-remote.mjs --port 8766, then --url http://localhost:8766.

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TICK_MS, ESTIMATORS, DEFAULTS, mergeConfig } from '../src/contracts.js';
import { PROTOCOL } from '../src/live/protocol.js';
import { createWorld } from '../src/sim/world.js';
import { runBench } from '../src/sim/bench.js';
import { createLiveDriver } from '../src/live/driver.js';
import { createRecorder } from '../src/sim/recording.js';
import { renderFrame, renderCameraFrame } from '../src/live/scene.js';
import { createDecoy } from '../src/sim/decoy.js';

const WARMUP_MS = 2000;

function parseArgs(argv) {
  const out = {
    url: PROTOCOL.defaultUrl, seconds: 60, motion: 'wander', seed: 1, remoteOnly: false, json: null,
    gate: DEFAULTS.estimators.gateChi2, hint: 'estimate', record: null, patch: {}, twin: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[i + 1];
    if (a === '--url') { out.url = v; i++; }
    else if (a === '--seconds') { out.seconds = Number(v); i++; }
    else if (a === '--motion') { out.motion = v; i++; }
    else if (a === '--seed') { out.seed = Number(v); i++; }
    else if (a === '--remote-only') out.remoteOnly = true;
    else if (a === '--json') { out.json = v; i++; }
    else if (a === '--gate') { out.gate = Number(v); i++; }
    else if (a === '--hint') { out.hint = v; i++; }
    else if (a === '--record') { out.record = v; i++; }
    else if (a === '--patch') { out.patch = parsePatch(v); i++; }
    else if (a === '--twin') { out.twin = v ? JSON.parse(v) : {}; i++; }
    else if (a === '--twin-motion') { out.twinMotion = v.startsWith('{') ? JSON.parse(v) : v; i++; }
    else if (a === '--help' || a === '-h') { console.log(HELP); process.exit(0); }
    else { console.error(`unknown flag ${a}\n${HELP}`); process.exit(2); }
  }
  if (!(out.seconds > WARMUP_MS / 1000)) throw new Error(`--seconds must be more than ${WARMUP_MS / 1000}`);
  if (!(out.gate >= 0)) throw new Error('--gate must be a number >= 0 (0 = off)');
  if (out.hint !== 'estimate' && out.hint !== 'own') throw new Error('--hint must be estimate or own');
  if (out.record === undefined || out.record === '') throw new Error('--record needs a file name');
  return out;
}

const HELP = 'usage: node scripts/split-brain.mjs [--url U] [--seconds 60] [--motion wander|loop|zigzag] [--seed 1] [--remote-only] [--json file] [--gate 9.21] [--hint estimate|own] [--record file] [--patch \'{json}\']';

function parsePatch(text) {
  let p;
  try { p = JSON.parse(text); } catch (err) { throw new Error(`--patch is not valid JSON: ${err.message}`); }
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('--patch must be a JSON object, e.g. \'{"estimators":{"associate":false}}\'');
  return p;
}

/**
 * Real-time live run. Resolves with { health, stats, rows, maxBehindTicks, recording, effective }.
 * effective: the settings the run really used after --patch (effectiveOf), for headers and meta.
 * gate: estimators.gateChi2 (default: the contract's). hint: live.localHint ('estimate' | 'own').
 * record: true to also return a recording (src/sim/recording.js) of the run, else it is null.
 * date: stamped into the recording's meta as given (the CLI passes the current time).
 * patch: a config patch merged over everything the other options set (--patch).
 */
export async function runSplitBrain({
  url, seconds, motion, seed, remoteOnly, gate = DEFAULTS.estimators.gateChi2, hint = 'estimate',
  record = false, date = null, patch: userPatch = {}, twin = null, twinMotion = 'wander',
}) {
  const patch = mergeConfig({
    seed, target: { motion },
    sensors: { fast: { source: remoteOnly ? 'sim' : 'live' }, slow: { source: 'live' } },
    estimators: { gateChi2: gate },
    live: { url, localHint: hint },
  }, userPatch ?? {});
  const world = createWorld(patch);
  const liveCfg = world.peek().config.live;
  // What the run REALLY used. --patch is merged after the flags, so it can override any of
  // them (e.g. '{"estimators":{"gateChi2":0}}' turns the gate off even with --gate 9.21).
  // The header, the recording's meta and the sim twin all report these, never the flags.
  const effective = effectiveOf(world.peek().config);
  // Pin every estimator setting in the recording, so a replay months later still starts
  // from what this run used, even if DEFAULTS change in between.
  const configPatch = { ...patch, estimators: { ...world.peek().config.estimators } };
  const recorder = record ? createRecorder(world) : null;
  // --twin: perception-bench's twin path (src/sim/decoy.js, --twin-motion), drawn into every frame.
  let decoy = null, decoyNow = null, twinStats = null;
  if (twin) {
    decoy = createDecoy(world.peek().config, seed, { ...(typeof twinMotion === 'string' ? { mode: twinMotion } : twinMotion), tickMs: TICK_MS });
    decoyNow = decoy.state();
    twinStats = { onTwin: 0, onTarget: 0, slowOnTwin: 0, slowOnTarget: 0, absent: { targetInView: 0, twinOnly: 0, neither: 0 } };
  }
  // "Nothing here" answers (absentVotes): was the target in the frame the VLM saw?
  const onAbsent = twin ? (t, inside) => {
    const tr = truthAt.get(t), d = decoyAt.get(t);
    if (!tr) return;
    const a = twinStats.absent;
    if (inside(tr)) a.targetInView++;
    else if (d && inside(d)) a.twinOnly++;
    else a.neither++;
  } : null;
  const extras = () => (decoyNow ? [{ kind: 'ball', ...twin, x: decoyNow.x, y: decoyNow.y }] : null);
  const driver = createLiveDriver({ world, onAbsent, ...(twin ? {
    renderFrame: (o) => renderFrame({ ...o, extras: extras() }),
    renderCamera: (o) => renderCameraFrame({ ...o, extras: extras() }),
  } : {}) });
  // Which ball each reading was about (within 0.4 m), at its capture time.
  const decoyAt = new Map();
  if (twin) world.tap({ onDeliver(m) {
    const d = decoyAt.get(m.tCapture), tr = truthAt.get(m.tCapture);
    if (!d || !tr) return;
    const onT = Math.hypot(m.x - tr.x, m.y - tr.y) < 0.4, onD = Math.hypot(m.x - d.x, m.y - d.y) < 0.4;
    const k = m.sensor === 'slow' ? 'slow' : '';
    if (onD && !onT) twinStats[k ? 'slowOnTwin' : 'onTwin']++;
    else if (onT) twinStats[k ? 'slowOnTarget' : 'onTarget']++;
  } });
  const truthAt = new Map();
  const health = await driver.health();

  const total = Math.floor((seconds * 1000) / TICK_MS);
  const errs = Object.fromEntries(ESTIMATORS.map((e) => [e.id, []]));
  const chase2 = Object.fromEntries(ESTIMATORS.map((e) => [e.id, 0]));
  let n = 0, ticks = 0, maxBehind = 0;
  const start = performance.now();
  while (ticks < total) {
    // Catch up with the wall clock in whole ticks, then yield so responses can land.
    const due = Math.min(total, Math.floor((performance.now() - start) / TICK_MS));
    maxBehind = Math.max(maxBehind, due - ticks);
    while (ticks < due) {
      world.step();
      if (decoy) {
        const pk = world.peek();
        decoy.step(TICK_MS, pk.truth); decoyNow = decoy.state();
        const t = pk.t;
        decoyAt.set(t, { x: decoyNow.x, y: decoyNow.y }); decoyAt.delete(t - 5000);
        const tr = world.peek().truth; truthAt.set(t, { x: tr.x, y: tr.y }); truthAt.delete(t - 5000);
      }
      driver.tick();
      ticks++;
      const s = world.sample();
      if (s.t <= WARMUP_MS) continue;
      n++;
      for (const { id } of ESTIMATORS) {
        if (s.err[id] !== null) errs[id].push(s.err[id]);
        chase2[id] += s.chase[id] ** 2;
      }
    }
    await new Promise((r) => setTimeout(r, 2));
  }
  const stats = driver.stats();
  driver.stop();
  recorder?.stop();
  const view = world.view();
  const rows = ESTIMATORS.map(({ id, label }) => ({
    id, label, ...summarize(errs[id]), chaseRmse: n ? Math.sqrt(chase2[id] / n) : NaN,
    rewinds: view.stats[id].rewinds, dropped: view.stats[id].dropped, gated: view.stats[id].gated ?? 0,
    recoveries: view.stats[id].recoveries ?? 0,
    implausible: view.stats[id].implausible ?? 0, associated: view.stats[id].associated ?? 0,
  }));
  const recording = recorder ? recorder.result({
    ...effective, durationMs: total * TICK_MS,
    model: health.ok ? health.model : null, date, warmupMs: WARMUP_MS, configPatch,
    // How the GPU's runner-up detections were picked (they are in configPatch too, but
    // these are what you look for first when a recording shows no association).
    altMinScore: liveCfg.altMinScore, maxAlts: liveCfg.maxAlts,
    patch: userPatch ?? {},
  }) : null;
  return { health, stats, rows, maxBehindTicks: maxBehind, recording, effective, twin: twin ? { style: twin, motion: twinMotion, ...twinStats, decoy: decoy.stats() } : null, liveCfg: { altMinScore: liveCfg.altMinScore, maxAlts: liveCfg.maxAlts } };
}

/** The settings a merged world config actually runs with, under the names the flags use. */
export function effectiveOf(c) {
  return {
    seed: c.seed, motion: c.target.motion, gate: c.estimators.gateChi2, hint: c.live.localHint,
    // "Remote only" means the local detector is not live (it is simulated, or switched off).
    remoteOnly: c.sensors.fast.source !== 'live', url: c.live.url,
  };
}

function summarize(arr) {
  if (!arr.length) return { rmse: NaN, p95: NaN };
  const s = Float64Array.from(arr).sort();
  return {
    rmse: Math.sqrt(s.reduce((a, v) => a + v * v, 0) / s.length),
    p95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))],
  };
}

/**
 * The all-sim twin: same seed and motion, slow sensor latency/jitter/loss from the live run.
 *
 * The latency comes from what the estimators really faced: capture -> arrival in the
 * world (remote.latencyMs). That includes PNG encoding and waiting for the next world
 * tick, which the wall-clock round trip (rttMs) leaves out.
 */
export function simTwin({ seconds, motion, seed, gate = DEFAULTS.estimators.gateChi2, patch: userPatch = {} }, remote) {
  const lag = remote.latencyMs ?? {};
  const iqr = lag.p75 != null && lag.p25 != null ? lag.p75 - lag.p25 : null;
  const captured = remote.sent + remote.dropped;
  const lost = remote.dropped + remote.skipped + remote.misses + remote.errors;
  const slow = {
    // The measured delays are already rounded UP to a whole tick, and the sim rounds up to
    // the next tick again on delivery, so take half a tick off to avoid counting it twice.
    latencyMs: lag.p50 != null ? Math.max(0, Math.round(lag.p50 - TICK_MS / 2)) : 220,
    // jitterMs is a gaussian sd; an IQR of a gaussian is 1.349 sd.
    jitterMs: Math.round(iqr != null ? iqr / 1.349 : 90),
    dropRate: captured ? Math.min(0.95, lost / captured) : 0.05,
  };
  // The user's --patch goes in like in the live run, but the twin is the SIMULATED
  // version of that run: both sensors stay 'sim' and the slow one keeps the measured timing.
  const config = mergeConfig(
    mergeConfig({ target: { motion }, estimators: { gateChi2: gate } }, userPatch ?? {}),
    { sensors: { fast: { source: 'sim' }, slow: { ...slow, source: 'sim' } } },
  );
  const rows = runBench({ config, durationMs: seconds * 1000, seeds: [seed], warmupMs: WARMUP_MS });
  return { slow, rows };
}

// ------------------------------------------------------------------- printing
const cm = (m) => (Number.isFinite(m) ? (m * 100).toFixed(1) : '-');
const ms = (v) => (v == null || !Number.isFinite(v) ? '-' : `${Math.round(v)}`);
const pad = (s, k) => String(s).padEnd(k);
const lpad = (s, k) => String(s).padStart(k);

function print(opts, live, twin) {
  const { health, stats } = live;
  const r = stats.remote, l = stats.local;
  console.log(`\nSplit brain: ${opts.seconds} s real time, seed ${opts.seed}, ${opts.motion}, ${opts.remoteOnly ? 'remote live + local simulated' : 'remote + local live'}`);
  console.log(`gate chi2 ${opts.gate > 0 ? opts.gate : 'off'}${opts.remoteOnly ? '' : `, local hint: ${opts.hint}`}`);
  if (opts.patch && Object.keys(opts.patch).length) console.log(`patch ${JSON.stringify(opts.patch)}`);
  console.log(`remote ${opts.url}: ${health.ok ? `ok, ${health.model} on ${health.device} (${health.dtype}), query "${health.query}"` : `NOT OK: ${health.error}`}`);
  console.log('\nRemote model');
  console.log(`  sent ${r.sent}  answered ${r.received}  dropped ${r.dropped}  skipped ${r.skipped}  misses ${r.misses}  errors ${r.errors}${r.lastError ? `  (last: ${r.lastError})` : ''}`);
  console.log(`  rtt p50 ${ms(r.rttMs.p50)} ms  p95 ${ms(r.rttMs.p95)} ms  IQR ${ms(r.rttMs.p25)}-${ms(r.rttMs.p75)} ms`);
  console.log(`  infer p50 ${ms(r.inferMs.p50)} ms  queue p50 ${ms(r.queueMs.p50)} ms  png encode p50 ${ms(r.encodeMs?.p50)} ms  png ${r.pngBytes?.last ?? '-'} bytes`);
  console.log(`  capture -> arrival in the world p50 ${ms(r.latencyMs?.p50)} ms (IQR ${ms(r.latencyMs?.p25)}-${ms(r.latencyMs?.p75)})`);
  console.log(`  error vs truth p50 ${cm(r.errM.p50)} cm  rms ${cm(r.errM.rms)} cm`);
  const la = live.liveCfg ?? {};
  console.log(`  runner-up detections (alts, score >= ${la.altMinScore ?? '?'}, at most ${la.maxAlts ?? '?'}): on ${r.withAlts ?? 0} of ${r.received} answers`);
  if (!opts.remoteOnly) {
    console.log('\nLocal model');
    console.log(`  frames ${l.frames}  hits ${l.hits}  misses ${l.misses}  compute p50 ${l.computeMs.p50 == null ? '-' : l.computeMs.p50.toFixed(2)} ms`);
    console.log(`  error vs truth p50 ${cm(l.errM.p50)} cm  rms ${cm(l.errM.rms)} cm  outliers (>1 m) ${l.outliers}`);
  }
  if (live.twin) {
    const w = live.twin;
    console.log(`\nTwin ${JSON.stringify(w.style)}, ${JSON.stringify(w.motion)}${w.decoy ? ` (${w.decoy.escorts} passes)` : ''}: readings within 0.4 m of the target / of the twin`);
    console.log(`  local ${w.onTarget} / ${w.onTwin}   VLM ${w.slowOnTarget} / ${w.slowOnTwin}`);
    const a = w.absent;
    if (a && a.targetInView + a.twinOnly + a.neither > 0) console.log(`  "nothing here" answers: target in view ${a.targetInView}, only the twin ${a.twinOnly}, neither ${a.neither}`);
  }
  if (live.maxBehindTicks > 5) console.log(`\n  note: the loop fell up to ${live.maxBehindTicks} ticks behind the wall clock`);
  const s = twin.slow;
  console.log(`\nEstimators, error vs truth in cm (after ${WARMUP_MS / 1000} s warm-up)`);
  console.log(`  sim twin: slow latency ${s.latencyMs} ms, jitter ${s.jitterMs} ms (from capture -> arrival; IQR/1.349), drop ${(s.dropRate * 100).toFixed(1)}%${opts.remoteOnly ? '' : '; fast sensor at sim defaults'}`);
  console.log('  gated = measurements a Kalman filter rejected as outliers');
  console.log('  recov = times a filter reset onto the remote model after it disagreed 3 times in a row');
  console.log('  implaus = remote answers too far away to be reachable at the speed limit (not counted toward a recovery)');
  console.log('  assoc = remote frames where a filter took a runner-up detection over the top pick (live only: the sim has no alts)\n');
  const simBy = Object.fromEntries(twin.rows.map((x) => [x.id, x]));
  console.log(`  ${pad('estimator', 20)}${lpad('live rmse', 11)}${lpad('p95', 8)}${lpad('gated', 7)}${lpad('recov', 7)}${lpad('implaus', 9)}${lpad('assoc', 7)}${lpad('sim rmse', 10)}${lpad('p95', 8)}${lpad('gated', 7)}${lpad('recov', 7)}`);
  console.log(`  ${'-'.repeat(101)}`);
  for (const x of [...live.rows].sort((a, b) => a.rmse - b.rmse)) {
    const y = simBy[x.id];
    console.log(`  ${pad(x.label, 20)}${lpad(cm(x.rmse), 11)}${lpad(cm(x.p95), 8)}${lpad(x.gated, 7)}${lpad(x.recoveries, 7)}${lpad(x.implausible, 9)}${lpad(x.associated, 7)}${lpad(cm(y.rmse), 10)}${lpad(cm(y.p95), 8)}${lpad(y.gated, 7)}${lpad(y.recoveries, 7)}`);
  }
  console.log('');
}

// ------------------------------------------------------------------- main
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const opts = parseArgs(process.argv.slice(2));
  const live = await runSplitBrain({ ...opts, record: !!opts.record, date: new Date().toISOString() });
  // Report what ran, not what the flags said: --patch may have overridden some of them.
  const ran = { ...opts, ...live.effective };
  const twin = simTwin(ran, live.stats.remote);
  print(ran, live, twin);
  const { recording, ...summary } = live;
  if (opts.json) {
    writeFileSync(opts.json, JSON.stringify({ opts, ...summary, sim: twin }, null, 2));
    console.log(`wrote ${opts.json}`);
  }
  if (opts.record) {
    const text = JSON.stringify(recording);
    writeFileSync(opts.record, text);
    console.log(`recorded ${recording.truth.length} ticks and ${recording.measurements.length} measurements to ${opts.record} (${(text.length / 1e6).toFixed(2)} MB)`);
  }
  if (!live.health.ok) process.exitCode = 1;
}
