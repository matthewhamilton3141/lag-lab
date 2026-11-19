// Live results: runs the real sim (src/sim/bench.js) in the browser and draws a table + chart,
// then replays two recorded live runs (src/sim/replay.js) under three outlier rules (section 9).
// Contract (src/contracts.js):
//   runBench({ config?, durationMs, seeds }) -> [{ id, label, rmse, p95, chaseRmse, rewinds, dropped }]
//   runSweep({ path, values, config?, durationMs, seeds }) -> { path, values, rmse: { [id]: number[] } }
import { DEFAULTS, ESTIMATORS, mergeConfig } from '../src/contracts.js';

const BENCH = { durationMs: 15000, seeds: [1, 2] };
const SWEEP = { path: 'sensors.slow.latencyMs', param: 'sensors.slow.latencyMs', values: [0, 100, 200, 300, 400, 500, 600, 800], durationMs: 10000, seeds: [1, 2] };
// One dash pattern per estimator (no colour). Rewind & replay is the thick solid line.
const STYLE = {
  naive: { dash: '1.5 4.5', width: 2 },
  interp: { dash: '9 5', width: 1.8 },
  extrap: { dash: '3 3', width: 1.8 },
  'kf-arrival': { dash: '13 4 3 4', width: 1.8 },
  rewind: { dash: '', width: 3 },
};
const label = (id) => ESTIMATORS.find((e) => e.id === id)?.label ?? id;
const fmt = (v, d = 2) => (v == null || !Number.isFinite(v) ? '–' : v.toFixed(d));
const yieldFrame = () => new Promise((r) => setTimeout(r, 30));

const status = document.getElementById('results-status');
const tableEl = document.getElementById('bench-table');
const chartEl = document.getElementById('chart');
const sweepTable = document.getElementById('sweep-table');
const summary = document.getElementById('results-summary');

function fail(msg, err) {
  window.__laglabResults = 'failed';
  if (err) console.error(err);
  status.innerHTML = msg;
}

function renderTable(rows) {
  const best = Math.min(...rows.map((r) => (Number.isFinite(r.rmse) ? r.rmse : Infinity)));
  const extra = rows.some((r) => r.rewinds != null);
  const tr = rows.map((r) => `<tr${r.rmse === best ? ' class="best"' : ''}>
      <td>${r.label ?? label(r.id)}</td>
      <td class="num">${fmt(r.rmse)} m</td>
      <td class="num">${fmt(r.p95)} m</td>
      <td class="num">${fmt(r.chaseRmse)} m</td>${extra ? `
      <td class="num">${r.rewinds ?? '–'}</td>
      <td class="num">${r.dropped ?? '–'}</td>` : ''}</tr>`).join('');
  tableEl.innerHTML = `<div class="tablewrap"><table>
    <thead><tr><th>Strategy</th><th class="num">Error RMSE</th><th class="num">Error p95</th><th class="num">Robot chase RMSE</th>${extra ? '<th class="num">Rewinds</th><th class="num">Dropped</th>' : ''}</tr></thead>
    <tbody>${tr}</tbody></table></div>`;

  const get = (id) => rows.find((r) => r.id === id);
  const rw = get('rewind'), nv = get('naive'), ka = get('kf-arrival');
  if (rw && nv && ka && rw.rmse > 0) {
    summary.textContent = `At the default settings, Rewind & replay’s position error is ${fmt(rw.rmse)} m RMSE: ` +
      `${(nv.rmse / rw.rmse).toFixed(1)}× lower than Newest arrival (${fmt(nv.rmse)} m) and ` +
      `${(ka.rmse / rw.rmse).toFixed(1)}× lower than the same filter run on arrival times (${fmt(ka.rmse)} m).`;
  }
}

function niceMax(v) {
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

function renderChart(sweep) {
  sweep = { ...sweep, rmse: sweep.rmse ?? sweep.rows };
  const ids = ESTIMATORS.map((e) => e.id).filter((id) => Array.isArray(sweep.rmse?.[id]));
  const xs = sweep.values;
  const W = 680, H = 340, L = 58, R = 150, T = 18, B = 52;
  const xMin = xs[0], xMax = xs[xs.length - 1];
  const all = ids.flatMap((id) => sweep.rmse[id]).filter(Number.isFinite);
  const yMax = niceMax(Math.max(...all) * 1.05);
  const sx = (v) => L + ((v - xMin) / (xMax - xMin)) * (W - L - R);
  const sy = (v) => H - B - (v / yMax) * (H - T - B);

  let s = '';
  const yTicks = 5;
  for (let i = 0; i <= yTicks; i++) {
    const v = (yMax * i) / yTicks, y = sy(v);
    s += `<line x1="${L}" y1="${y}" x2="${W - R}" y2="${y}" class="grid"/>`;
    s += `<text x="${L - 8}" y="${y + 4}" text-anchor="end" class="m s">${v.toFixed(yMax < 1 ? 2 : 1)}</text>`;
  }
  for (const v of xs) s += `<text x="${sx(v)}" y="${H - B + 18}" text-anchor="middle" class="m s">${v}</text>`;
  s += `<line x1="${L}" y1="${H - B}" x2="${W - R}" y2="${H - B}" class="mu"/>`;
  s += `<text x="${(L + W - R) / 2}" y="${H - 10}" text-anchor="middle" class="s">Remote model latency (ms)</text>`;
  s += `<text x="16" y="${(T + H - B) / 2}" text-anchor="middle" class="s" transform="rotate(-90 16 ${(T + H - B) / 2})">Position error RMSE (m)</text>`;
  // default marker
  const d = 220;
  if (d >= xMin && d <= xMax) s += `<line x1="${sx(d)}" y1="${T}" x2="${sx(d)}" y2="${H - B}" class="mu dash"/><text x="${sx(d) + 5}" y="${T + 10}" class="m s">default</text>`;

  // lines
  const ends = [];
  for (const id of ids) {
    const st = STYLE[id] ?? { dash: '', width: 1.6 };
    const pts = xs.map((v, i) => [sx(v), sy(sweep.rmse[id][i])]).filter(([, y]) => Number.isFinite(y));
    s += `<polyline points="${pts.map((p) => p.map((n) => n.toFixed(1)).join(',')).join(' ')}" fill="none" stroke="currentColor" stroke-width="${st.width}" stroke-dasharray="${st.dash}" stroke-linecap="round" stroke-linejoin="round"><title>${label(id)}</title></polyline>`;
    for (const [x, y] of pts) s += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2.6" class="hollow"/>`;
    const last = pts[pts.length - 1];
    if (last) ends.push({ id, x: last[0], y: last[1] });
  }
  // direct labels at line ends, pushed apart so they never overlap
  ends.sort((a, b) => a.y - b.y);
  const gap = 15;
  let prev = -Infinity;
  for (const e of ends) {
    const ly = Math.max(e.y, prev + gap);
    prev = ly;
    s += `<line x1="${e.x + 4}" y1="${e.y}" x2="${e.x + 14}" y2="${ly}" class="mu"/>`;
    s += `<text x="${e.x + 18}" y="${ly + 4}" class="s"${e.id === 'rewind' ? ' font-weight="650"' : ''}>${label(e.id)}</text>`;
  }
  chartEl.innerHTML = `<div class="scroll"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Position error RMSE versus remote model latency, one line per strategy">${s}</svg></div>`;

  sweepTable.innerHTML = `<div class="tablewrap"><table><thead><tr><th>Latency (ms)</th>${ids.map((id) => `<th class="num">${label(id)}</th>`).join('')}</tr></thead><tbody>` +
    xs.map((v, i) => `<tr><td>${v}</td>${ids.map((id) => `<td class="num">${fmt(sweep.rmse[id][i])}</td>`).join('')}</tr>`).join('') +
    '</tbody></table></div>';
}

async function main() {
  let bench;
  try {
    bench = await import('../src/sim/bench.js');
  } catch (err) {
    fail('Couldn’t load <code>src/sim/bench.js</code>. If you opened this file directly, start the server with <code>npm start</code> and open <a href="http://localhost:5190/reading.html">localhost:5190/reading.html</a>. Otherwise the sim may not be built yet; refresh once it is.', err);
    return;
  }
  try {
    status.textContent = `Computing… ${BENCH.seeds.length} seeds × ${BENCH.durationMs / 1000} s of simulated time, all five strategies.`;
    await yieldFrame();
    const t0 = performance.now();
    const rows = await bench.runBench(BENCH);
    renderTable(rows);
    status.textContent = `Computing the latency sweep (${SWEEP.values.length} latencies × ${SWEEP.seeds.length} seeds)…`;
    await yieldFrame();
    const sweep = await bench.runSweep(SWEEP);
    renderChart(sweep);
    const ms = Math.round(performance.now() - t0);
    status.textContent = `Computed live in ${ms} ms from the same code the playground runs. Bench: seeds ${BENCH.seeds.join(', ')}, ${BENCH.durationMs / 1000} s each. Sweep: seeds ${SWEEP.seeds.join(', ')}, ${SWEEP.durationMs / 1000} s each.`;
    window.__laglabResults = 'ok';
    document.body.dataset.results = 'ok';
  } catch (err) {
    fail(`The sim loaded but the benchmark threw: <code>${String(err?.message ?? err).replace(/</g, '&lt;')}</code>. Check the console.`, err);
    document.body.dataset.results = 'error';
  }
}

// ---- Section 9: the A/B, replayed live ------------------------------------------------
// Two recordings from data/recordings/, fetched relative to this page. Each is replayed three
// times with the same rules scripts/replay.mjs --ab uses: the contract's gate first, then the rule.
const RECORDINGS = [
  { file: 'estimate-wander-s4.json', label: 'wander, seed 4', note: 'short streaks of GPU mistakes' },
  { file: 'estimate-wander-s5.json', label: 'wander, seed 5', note: 'the runaway' },
];
const RULES = [
  { key: 'old', label: 'First rule', patch: { estimators: { authorityRecover: 0 } } },
  { key: 'new', label: 'New rule', patch: { estimators: { authorityRecover: 3 } } },
  { key: 'off', label: 'No gate', patch: { estimators: { gateChi2: 0 } } },
];
// What node scripts/replay.mjs --ab printed for rewind & replay's RMSE (cm), to check against.
const EXPECTED = {
  'estimate-wander-s4.json': { old: 140.8, new: 11.2, off: 83.5 },
  'estimate-wander-s5.json': { old: 187.2, new: 263.1, off: 124.9 },
};

async function replayAB() {
  const rStatus = document.getElementById('replay-status');
  const rTable = document.getElementById('replay-table');
  const rSummary = document.getElementById('replay-summary');
  if (!rStatus || !rTable) return;
  const replayFail = (msg, err) => {
    if (err) console.error(err);
    document.body.dataset.replay = 'failed';
    rStatus.innerHTML = msg + ' The tables above came from <code>node scripts/replay.mjs data/recordings/*.json --ab</code> and don’t need this.';
  };
  let replay;
  try {
    replay = await import('../src/sim/replay.js');
  } catch (err) {
    replayFail('Couldn’t load <code>src/sim/replay.js</code>, so the live replay is off.', err);
    return;
  }
  const recs = [];
  try {
    rStatus.textContent = `Downloading ${RECORDINGS.length} recordings…`;
    for (const r of RECORDINGS) {
      const res = await fetch(new URL(`../data/recordings/${r.file}`, import.meta.url));
      if (!res.ok) throw new Error(`${r.file}: HTTP ${res.status}`);
      recs.push({ ...r, rec: await res.json() });
    }
  } catch (err) {
    replayFail(`Couldn’t download the recordings (<code>data/recordings/</code>, next to this page): <code>${String(err?.message ?? err).replace(/</g, '&lt;')}</code>. They live in the project folder, so serve it with <code>npm start</code>.`, err);
    return;
  }
  try {
    rStatus.textContent = `Replaying ${recs.length} recordings × ${RULES.length} rules…`;
    await yieldFrame();
    const t0 = performance.now();
    const base = { estimators: { gateChi2: DEFAULTS.estimators.gateChi2 } };
    const rows = [];
    let matches = 0, checked = 0;
    for (const r of recs) {
      for (const rule of RULES) {
        const out = replay.replayRecording(r.rec, mergeConfig(base, rule.patch), { warmupMs: r.rec.meta?.warmupMs ?? 2000 });
        const by = Object.fromEntries(out.map((o) => [o.id, o]));
        rows.push({ r, rule, rw: by.rewind, ka: by['kf-arrival'] });
        const want = EXPECTED[r.file]?.[rule.key];
        if (want != null) { checked++; if (Math.abs(by.rewind.rmse * 100 - want) < 0.051) matches++; }
        await yieldFrame();
      }
    }
    const ms = Math.round(performance.now() - t0);
    const cell = (o) => `${fmt(o.rmse * 100, 1)} cm / ${fmt(o.max, 1)} m`;
    const bestOf = (r) => Math.min(...rows.filter((x) => x.r === r).map((x) => x.rw.rmse));
    rTable.innerHTML = `<div class="tablewrap"><table>
      <thead><tr><th>Rule</th><th class="num">Rewind &amp; replay</th><th class="num">Resets</th><th class="num">Filter on arrival</th><th class="num">Resets</th></tr></thead>
      <tbody>${rows.map((x, i) => `${i % RULES.length === 0 ? `<tr><td colspan="5"><strong>${x.r.label}</strong> <span class="aside">· ${x.r.note}</span></td></tr>` : ''}
        <tr${x.rw.rmse === bestOf(x.r) ? ' class="best"' : ''}>
        <td>${x.rule.label}</td>
        <td class="num">${cell(x.rw)}</td><td class="num">${x.rw.recoveries}</td>
        <td class="num">${cell(x.ka)}</td><td class="num">${x.ka.recoveries}</td></tr>`).join('')}</tbody></table></div>`;
    rStatus.textContent = `Replayed live in ${ms} ms: ${recs.length} recordings × ${RULES.length} rules, error RMSE / largest error, after a 2 s warm-up. First rule: never gate the GPU. New rule: 3 in a row. Bold: the best rule for rewind & replay on each recording.`;
    rSummary.textContent = checked && matches === checked
      ? `Rewind & replay’s ${checked} RMSE numbers match what node scripts/replay.mjs printed, to 0.1 cm: same recording, same code, same answer.`
      : `Only ${matches} of ${checked} of rewind & replay’s RMSE numbers match what node scripts/replay.mjs printed. The code may have changed since the tables above were made.`;
    document.body.dataset.replay = 'ok';
  } catch (err) {
    replayFail(`The recordings loaded but the replay threw: <code>${String(err?.message ?? err).replace(/</g, '&lt;')}</code>. Check the console.`, err);
  }
}

main().finally(replayAB);
