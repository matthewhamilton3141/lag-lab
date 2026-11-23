// The teaching story the playground and the reading rely on. If tuning breaks one
// of these, the explanation is wrong, not just the numbers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runBench, runSweep, pathPatch } from '../src/sim/bench.js';
import { createWorld } from '../src/sim/world.js';
import { ESTIMATOR_IDS } from '../src/contracts.js';

const byId = (rows) => Object.fromEntries(rows.map((r) => [r.id, r]));

test('at defaults over 5 seeds, rewind beats filter-on-arrival and newest-arrival clearly', () => {
  const r = byId(runBench());
  assert.ok(r.rewind.rmse < 0.75 * r['kf-arrival'].rmse, `${r.rewind.rmse} vs kf-arrival ${r['kf-arrival'].rmse}`);
  assert.ok(r.rewind.rmse < 0.75 * r.naive.rmse, `${r.rewind.rmse} vs naive ${r.naive.rmse}`);
  // Rewind beats the classic ladder. 'adaptive' is rewind plus a learned prediction gain:
  // on smooth motion it should match rewind, never fall behind it.
  for (const id of ESTIMATOR_IDS) if (id !== 'rewind' && id !== 'adaptive') assert.ok(r.rewind.rmse < r[id].rmse, `rewind vs ${id}`);
  assert.ok(r.adaptive.rmse <= r.rewind.rmse * 1.02, `adaptive ${r.adaptive.rmse} vs rewind ${r.rewind.rmse}`);
});

test('rewind wins on every single seed, not just on average', () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    const r = byId(runBench({ seeds: [seed], durationMs: 30000 }));
    for (const id of ['naive', 'kf-arrival', 'interp']) assert.ok(r.rewind.rmse < r[id].rmse, `seed ${seed}: rewind vs ${id}`);
  }
});

test('interpolation is the smoothest but lags by about its delay', () => {
  const w = createWorld();
  w.advance(2000);
  const rough = Object.fromEntries(ESTIMATOR_IDS.map((id) => [id, 0]));
  const p1 = {}, p2 = {};
  for (let i = 0; i < 3000; i++) {
    w.step();
    const v = w.view();
    for (const id of ESTIMATOR_IDS) {
      const e = v.est[id];
      if (p2[id]) rough[id] += (e.x - 2 * p1[id].x + p2[id].x) ** 2 + (e.y - 2 * p1[id].y + p2[id].y) ** 2;
      p2[id] = p1[id]; p1[id] = e;
    }
  }
  for (const id of ESTIMATOR_IDS) if (id !== 'interp') assert.ok(rough.interp < rough[id], `interp vs ${id}`);
  const r = byId(runBench({ seeds: [1, 2, 3], durationMs: 30000 }));
  // 300 ms behind a ~2.5 m/s target is ~0.75 m
  assert.ok(r.interp.rmse > 0.5 && r.interp.rmse > 2 * r.rewind.rmse, `interp ${r.interp.rmse}`);
});

test('dead reckoning overshoots at sharp turns when it has to project far', () => {
  const remoteOnly = { sensors: { fast: { enabled: false } } };
  const smooth = byId(runBench({ config: { ...remoteOnly, target: { motion: 'wander' } }, seeds: [1, 2, 3], durationMs: 40000 }));
  const sharp = byId(runBench({ config: { ...remoteOnly, target: { motion: 'zigzag' } }, seeds: [1, 2, 3], durationMs: 40000 }));
  assert.ok(sharp.extrap.p95 > 1.4 * smooth.extrap.p95, `p95 ${smooth.extrap.p95} -> ${sharp.extrap.p95}`);
});

test('filter-on-arrival falls apart as latency grows; rewind barely notices', () => {
  const sw = runSweep({ values: [0, 500], seeds: [1, 2], durationMs: 20000 });
  const [k0, k5] = sw.rows['kf-arrival'];
  const [r0, r5] = sw.rows.rewind;
  assert.ok(k5 > 3 * k0, `kf-arrival ${k0} -> ${k5}`);
  assert.ok(r5 < 2.5 * r0, `rewind ${r0} -> ${r5}`);
  assert.ok(r5 < k5 / 2);
});

test('runSweep / pathPatch shapes', () => {
  assert.deepEqual(pathPatch('a.b.c', 5), { a: { b: { c: 5 } } });
  const sw = runSweep({ values: [100, 200], seeds: [1], durationMs: 5000 });
  assert.equal(sw.param, 'sensors.slow.latencyMs');
  assert.deepEqual(sw.values, [100, 200]);
  for (const id of ESTIMATOR_IDS) assert.equal(sw.rows[id].length, 2);
  assert.throws(() => runSweep({ values: [] }));
});
