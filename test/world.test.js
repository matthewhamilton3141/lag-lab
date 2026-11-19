import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorld } from '../src/sim/world.js';
import { createRobot } from '../src/sim/robot.js';
import { ESTIMATOR_IDS, DEFAULTS, TICK_MS } from '../src/contracts.js';

test('same seed + config gives an identical run', () => {
  const a = createWorld({ seed: 5 }), b = createWorld({ seed: 5 }), c = createWorld({ seed: 6 });
  a.advance(8000); b.advance(8000); c.advance(8000);
  assert.deepEqual(a.view(), b.view());
  assert.notDeepEqual(a.view().truth, c.view().truth);
});

test('turning a sensor off does not change the target path', () => {
  const a = createWorld({ seed: 2 });
  const b = createWorld({ seed: 2, sensors: { fast: { enabled: false } } });
  a.advance(5000); b.advance(5000);
  assert.deepEqual(a.view().trail, b.view().trail);
  assert.ok(b.view().recent.every((m) => m.sensor === 'slow'));
});

test('view() matches the WorldView contract', () => {
  const w = createWorld();
  const v0 = w.view();
  assert.equal(v0.t, 0);
  for (const id of ESTIMATOR_IDS) assert.equal(v0.est[id], null);
  w.advance(12000);
  const v = w.view();
  assert.equal(v.t, 12000);
  assert.deepEqual(Object.keys(v).sort(), ['chase', 'config', 'err', 'est', 'inFlight', 'recent', 'rmse', 'robots', 'series', 'stats', 't', 'trail', 'truth'].sort());
  for (const k of ['t', 'x', 'y', 'vx', 'vy']) assert.equal(typeof v.truth[k], 'number');
  for (const key of ['est', 'robots', 'err', 'rmse', 'chase', 'stats']) assert.deepEqual(Object.keys(v[key]).sort(), [...ESTIMATOR_IDS].sort(), key);
  for (const id of ESTIMATOR_IDS) {
    for (const k of ['x', 'y', 'vx', 'vy', 'sigma']) assert.ok(Number.isFinite(v.est[id][k]), `${id}.${k}`);
    for (const k of ['x', 'y', 'vx', 'vy']) assert.ok(Number.isFinite(v.robots[id][k]));
    assert.ok(v.err[id] >= 0 && v.rmse[id] >= 0 && v.chase[id] >= 0);
  }
  assert.ok(v.trail.length > 0 && v.trail[0].t >= v.t - 3000 && v.trail.at(-1).t === v.t);
  assert.ok(v.inFlight.every((m) => m.tArrive > v.t && m.tCapture <= v.t));
  assert.ok(v.inFlight.length > 0, 'something should be in flight at defaults');
  assert.ok(v.recent.length > 0 && v.recent.every((m) => m.tArrive <= v.t && m.tArrive >= v.t - 1000));
  for (const m of [...v.inFlight, ...v.recent]) {
    assert.deepEqual(Object.keys(m).sort(), ['id', 'sensor', 'sigma', 'tArrive', 'tCapture', 'x', 'y']);
  }
  const { series } = v;
  assert.ok(series.t.length > 150 && series.t.length <= DEFAULTS.chartWindowMs / 50);
  assert.ok(series.t.every((t, i) => i === 0 || t - series.t[i - 1] === 50));
  assert.ok(series.t[0] > v.t - DEFAULTS.chartWindowMs);
  for (const id of ESTIMATOR_IDS) assert.equal(series.err[id].length, series.t.length);
  assert.deepEqual(v.config, structuredClone(v.config));
  v.truth.x = -1; v.series.t.length = 0; // mutating a view must not touch the world
  assert.notEqual(w.view().truth.x, -1);
  assert.ok(w.view().series.t.length > 0);
});

test('setConfig applies live; seed and motion changes restart', () => {
  const w = createWorld();
  w.advance(3000);
  w.setConfig({ sensors: { slow: { latencyMs: 500 } }, robot: { gain: 1 } });
  assert.equal(w.view().t, 3000);
  assert.equal(w.view().config.sensors.slow.latencyMs, 500);
  w.advance(2000);
  const lat = w.view().recent.filter((m) => m.sensor === 'slow' && m.tCapture > 3100).map((m) => m.tArrive - m.tCapture);
  assert.ok(lat.length > 0 && lat.reduce((a, b) => a + b, 0) / lat.length > 350);
  w.setConfig({ target: { motion: 'zigzag' } });
  assert.equal(w.view().t, 0);
  w.advance(1000);
  w.setConfig({ seed: 9 });
  assert.equal(w.view().t, 0);
  w.advance(1000);
  w.reset();
  assert.equal(w.view().t, 0);
  assert.equal(w.view().config.seed, 9);
  w.reset(4);
  assert.equal(w.view().config.seed, 4);
});

test('pointer motion follows the pointer', () => {
  const w = createWorld({ target: { motion: 'pointer' } });
  w.setPointer({ x: 15, y: 3 });
  w.advance(5000);
  const { truth } = w.view();
  assert.ok(Math.hypot(truth.x - 15, truth.y - 3) < 0.05, `${truth.x},${truth.y}`);
  w.setPointer(null);
  w.advance(1000);
  assert.ok(Math.hypot(w.view().truth.vx, w.view().truth.vy) < 1e-6);
});

test('the target stays inside the world for every motion', () => {
  for (const motion of ['wander', 'loop', 'zigzag']) {
    const w = createWorld({ target: { motion, speed: 4 } });
    for (let i = 0; i < 6000; i++) {
      w.step();
      const { x, y } = w.view().truth;
      assert.ok(x >= 0.99 && x <= 19.01 && y >= 0.99 && y <= 11.01, `${motion} at ${x},${y}`);
    }
  }
});

test('a robot without an estimate stays put; with one it converges', () => {
  const cfg = structuredClone(DEFAULTS);
  const r = createRobot(() => cfg);
  const start = r.state();
  for (let i = 0; i < 100; i++) r.step(TICK_MS, null);
  assert.deepEqual(r.state(), start);
  for (let i = 0; i < 500; i++) r.step(TICK_MS, { x: 3, y: 4, vx: 0, vy: 0, sigma: 0 });
  assert.ok(Math.hypot(r.state().x - 3, r.state().y - 4) < 0.01);
  // speed limit
  const r2 = createRobot(() => cfg);
  let vmax = 0;
  for (let i = 0; i < 300; i++) { r2.step(TICK_MS, { x: 19, y: 11, vx: 0, vy: 0, sigma: 0 }); vmax = Math.max(vmax, Math.hypot(r2.state().vx, r2.state().vy)); }
  assert.ok(vmax <= cfg.robot.maxSpeed + 1e-9);
});

test('defaults produce real out-of-order traffic that rewind handles', () => {
  const w = createWorld();
  w.advance(20000);
  const s = w.view().stats.rewind;
  assert.ok(s.rewinds > 100 && s.replayed > s.rewinds, JSON.stringify(s));
  assert.equal(s.dropped, 0);
});
