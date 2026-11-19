import test from 'node:test';
import assert from 'node:assert/strict';
import { createSensor } from '../src/sim/sensors.js';
import { makeRng } from '../src/sim/rng.js';
import { DEFAULTS, TICK_MS, mergeConfig } from '../src/contracts.js';

function run(spec, ms = 60000, seed = 3) {
  const cfg = mergeConfig(DEFAULTS, { sensors: { slow: spec } });
  const ids = { value: 0 };
  const s = createSensor('slow', () => cfg, makeRng(seed), ids);
  const out = [];
  for (let t = TICK_MS; t <= ms; t += TICK_MS) {
    const m = s.capture(t, { x: 5, y: 5 });
    if (m) out.push(m);
  }
  return { out, captures: ids.value };
}

test('captures at rateHz', () => {
  const { captures } = run({ rateHz: 10, dropRate: 0 }, 60000);
  assert.ok(Math.abs(captures - 600) <= 1, `captures ${captures}`);
  const fast = run({ rateHz: 30, dropRate: 0 }, 60000).captures;
  assert.ok(Math.abs(fast - 1800) <= 1, `captures ${fast}`);
});

test('drops about dropRate of captures', () => {
  const { out, captures } = run({ rateHz: 30, dropRate: 0.2 }, 120000);
  const rate = 1 - out.length / captures;
  assert.ok(Math.abs(rate - 0.2) < 0.02, `drop ${rate}`);
});

test('latency has the requested mean and is never negative', () => {
  const { out } = run({ rateHz: 30, dropRate: 0, latencyMs: 220, jitterMs: 40 }, 120000);
  const lat = out.map((m) => m.tArrive - m.tCapture);
  const mean = lat.reduce((a, b) => a + b, 0) / lat.length;
  assert.ok(Math.abs(mean - 220) < 3, `mean ${mean}`);
  assert.ok(lat.every((l) => l >= 0 && Number.isInteger(l)));
  const clipped = run({ rateHz: 30, dropRate: 0, latencyMs: 0, jitterMs: 50 }, 10000).out;
  assert.ok(clipped.every((m) => m.tArrive >= m.tCapture));
});

test('noise has the requested sd and sigma is reported', () => {
  const { out } = run({ rateHz: 30, dropRate: 0, noiseM: 0.3 }, 120000);
  const sd = Math.sqrt(out.reduce((a, m) => a + (m.x - 5) ** 2, 0) / out.length);
  assert.ok(Math.abs(sd - 0.3) < 0.015, `sd ${sd}`);
  assert.ok(out.every((m) => m.sigma === 0.3));
});

test('large jitter really produces out-of-order arrivals', () => {
  const { out } = run({ rateHz: 10, dropRate: 0, latencyMs: 220, jitterMs: 90 }, 60000);
  let swapped = 0;
  const byArrival = [...out].sort((a, b) => a.tArrive - b.tArrive || a.id - b.id);
  for (let i = 1; i < byArrival.length; i++) if (byArrival[i].tCapture < byArrival[i - 1].tCapture) swapped++;
  assert.ok(swapped > 20, `only ${swapped} out-of-order arrivals`);
  // and none without jitter
  const calm = run({ rateHz: 10, dropRate: 0, latencyMs: 220, jitterMs: 0 }, 60000).out;
  const calmSorted = [...calm].sort((a, b) => a.tArrive - b.tArrive || a.id - b.id);
  assert.deepEqual(calmSorted.map((m) => m.id), calm.map((m) => m.id));
});

test('ids increase in capture order and a disabled sensor captures nothing', () => {
  const { out } = run({ rateHz: 30, dropRate: 0.1 }, 5000);
  for (let i = 1; i < out.length; i++) assert.ok(out[i].id > out[i - 1].id && out[i].tCapture >= out[i - 1].tCapture);
  assert.equal(run({ enabled: false }, 5000).out.length, 0);
});
