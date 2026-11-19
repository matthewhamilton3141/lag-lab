import test from 'node:test';
import assert from 'node:assert/strict';
import { makeRng, deriveSeed, streamFor } from '../src/sim/rng.js';

test('same seed gives the same sequence, different seeds differ', () => {
  const a = makeRng(42), b = makeRng(42), c = makeRng(43);
  const sa = Array.from({ length: 20 }, () => a.next());
  const sb = Array.from({ length: 20 }, () => b.next());
  const sc = Array.from({ length: 20 }, () => c.next());
  assert.deepEqual(sa, sb);
  assert.notDeepEqual(sa, sc);
});

test('uniform draws are in [0,1) with mean ~0.5', () => {
  const r = makeRng(7);
  let sum = 0;
  const n = 100000;
  for (let i = 0; i < n; i++) {
    const v = r.next();
    assert.ok(v >= 0 && v < 1);
    sum += v;
  }
  assert.ok(Math.abs(sum / n - 0.5) < 0.01, `mean ${sum / n}`);
});

test('normal draws have the requested mean and sd', () => {
  const r = makeRng(9);
  const n = 100000;
  let s = 0, s2 = 0;
  for (let i = 0; i < n; i++) {
    const v = r.normal(3, 2);
    s += v; s2 += v * v;
  }
  const mean = s / n, sd = Math.sqrt(s2 / n - mean * mean);
  assert.ok(Math.abs(mean - 3) < 0.03, `mean ${mean}`);
  assert.ok(Math.abs(sd - 2) < 0.03, `sd ${sd}`);
});

test('named streams are independent and stable', () => {
  assert.equal(deriveSeed(1, 'target'), deriveSeed(1, 'target'));
  assert.notEqual(deriveSeed(1, 'target'), deriveSeed(1, 'sensor:fast'));
  assert.notEqual(deriveSeed(1, 'target'), deriveSeed(2, 'target'));
  assert.notEqual(streamFor(1, 'a').next(), streamFor(1, 'b').next());
});
