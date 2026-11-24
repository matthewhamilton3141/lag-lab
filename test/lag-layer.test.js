// The lag-layer package (packages/lag-layer) is where the sim's estimators now live. These
// tests check that its public API gives exactly what the sim's estimators give, on real
// recordings, so every number in the README also holds for the package.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createLagLayer, LAYER_DEFAULTS } from '../packages/lag-layer/src/index.js';
import { createEstimator } from '../src/sim/estimators/index.js';
import { recordingMeasurements, replayConfig } from '../src/sim/replay.js';
import { DEFAULTS, mergeConfig } from '../src/contracts.js';

const load = (p) => JSON.parse(readFileSync(new URL(`../data/recordings/${p}`, import.meta.url), 'utf8'));

test('lag-layer defaults are the sim estimator defaults', () => {
  const { interpDelayMs, ...est } = DEFAULTS.estimators;
  assert.deepEqual(LAYER_DEFAULTS, est);
});

/** Stream a recording through the sim estimator and the package; every tick must match exactly. */
function compare(rec, id, patch) {
  const config = mergeConfig(replayConfig(rec), patch);
  const sim = createEstimator(id, () => config);
  const { interpDelayMs, ...opts } = config.estimators;
  const layer = createLagLayer({ estimator: id, ...opts });
  const ms = recordingMeasurements(rec);
  let next = 0, n = 0;
  for (const [t] of rec.truth) {
    while (next < ms.length && ms[next].tArrive <= t) {
      const m = ms[next++];
      sim.onMeasurement(m, t);
      // (the layer numbers readings in arrival order, which is how the world numbered them,
      // so readings with the same capture time are applied in the same order)
      layer.push(m, t);
    }
    const a = sim.estimate(t), b = layer.estimate(t);
    assert.deepEqual(b, a, `t=${t}`);
    if (a) n++;
  }
  const { identity, ...stats } = layer.stats();
  assert.deepEqual(stats, sim.stats());
  return n;
}

const CASES = [
  ['alts/estimate-zigzag-s1.json', {}],
  ['localcheck/on-estimate-wander-s1.json', {}],
  ['vlm/both-wander-s2.json', {}],
  ['vlm/both-wander-s2.json', { estimators: { localCheck: null, learnSigma: { window: 100 } } }],
  ['footage/juggle-s1.json', { estimators: { localCheck: { isolate: 'auto' } } }],
];

for (const [file, patch] of CASES) {
  for (const id of ['adaptive', 'rewind', 'delayed']) {
    test(`lag-layer matches the sim's ${id} on ${file} ${JSON.stringify(patch)}`, () => {
      assert.ok(compare(load(file), id, patch) > 100);
    });
  }
}
