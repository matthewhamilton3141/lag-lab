// Simulated recordings for the preview clips (scripts/make-clip.mjs). The simulator lets
// us dial the conditions: a GPU twice as late as the live one, heavy jitter (answers
// arrive out of order), sharp zigzag turns. Same recording format as the live runs, so
// replay and the clip renderer treat them the same way. The simulated world has no decoy
// objects, so these clips show latency effects only (the decoy clips stay live).
//
//   node scripts/sim-recordings.mjs        -> data/recordings/sim/<scenario>-s<seed>.json

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWorld } from '../src/sim/world.js';
import { createRecorder } from '../src/sim/recording.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'data/recordings/sim');
const SECONDS = 60, SEEDS = [1, 2, 3, 4, 5];

export const SCENARIOS = {
  // Only the GPU, answering 400 ms late (live: ~200 ms). Pure lag, nothing else going on.
  'late-gpu': { target: { motion: 'wander', speed: 3 }, sensors: { fast: { enabled: false }, slow: { latencyMs: 400, jitterMs: 60 } } },
  // Both cameras; the GPU's delay swings by +-200 ms, so its answers often arrive out of order.
  'jitter': { target: { motion: 'wander', speed: 3 }, sensors: { slow: { latencyMs: 300, jitterMs: 200 } } },
  // Straight legs with sharp 90-120 degree turns: punishes anything that extrapolates blindly.
  'zigzag': { target: { motion: 'zigzag', speed: 3 }, sensors: { slow: { latencyMs: 300, jitterMs: 90 } } },
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  mkdirSync(OUT, { recursive: true });
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    for (const seed of SEEDS) {
      const configPatch = { ...scenario, seed };
      const world = createWorld(configPatch);
      const rec = createRecorder(world);
      world.advance(SECONDS * 1000);
      const out = rec.result({
        seed, motion: scenario.target.motion, gate: world.peek().config.estimators.gateChi2, hint: null, url: null,
        model: 'simulation', simulated: true, scenario: name, warmupMs: 2000, configPatch,
      });
      writeFileSync(join(OUT, `${name}-s${seed}.json`), JSON.stringify(out));
    }
    console.log(`${name}: ${SEEDS.length} recordings`);
  }
}
