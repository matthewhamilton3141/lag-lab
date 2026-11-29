// The moving decoy (src/sim/decoy.js): 'wander' is the twin path the benches always used;
// 'swap' comes alongside the target and leaves along the target's path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDecoy } from '../src/sim/decoy.js';
import { createTarget } from '../src/sim/target.js';
import { streamFor } from '../src/sim/rng.js';
import { DEFAULTS, mergeConfig } from '../src/contracts.js';

const TICK = 10;
const cfg = mergeConfig(DEFAULTS, { target: { motion: 'wander', speed: 0.6 } });

test('wander: the same path as the old pre-rolled twin', () => {
  const old = createTarget(() => ({ ...cfg, target: { motion: 'wander', speed: 0.5 } }), streamFor(3, 'perception-bench:decoy'));
  for (let k = 0; k < 2000; k++) old.step(TICK, null);
  const d = createDecoy(cfg, 3, { tickMs: TICK });
  for (let k = 0; k < 3000; k++) { old.step(TICK, null); d.step(TICK, null); }
  assert.deepEqual(d.state(), old.state());
});

test('swap: comes alongside the target, then leaves along its path', () => {
  const target = createTarget(() => cfg, streamFor(1, 'target'));
  const d = createDecoy(cfg, 1, { mode: 'swap', offsetM: 0, tickMs: TICK, roamMs: [12000, 16000] });
  let minEscort = Infinity, maxEscort = 0, parted = 0, prev = d.phase();
  for (let k = 0; k < 6000; k++) {
    target.step(TICK, null);
    const t = target.state();
    d.step(TICK, t);
    const s = d.state(), gap = Math.hypot(s.x - t.x, s.y - t.y);
    if (d.phase() === 'escort') { minEscort = Math.min(minEscort, gap); maxEscort = Math.max(maxEscort, gap); }
    if (prev === 'leave' && d.phase() === 'roam') parted++;
    assert.ok(s.x >= 1 && s.x <= cfg.world.width - 1 && s.y >= 1 && s.y <= cfg.world.height - 1, 'stays inside the walls');
    prev = d.phase();
  }
  const st = d.stats();
  assert.ok(st.escorts >= 2, `came alongside at least twice in 60 s (${st.escorts})`);
  assert.ok(maxEscort < 0.45, `on top of the target while alongside (max gap ${maxEscort.toFixed(2)} m)`);
  assert.ok(parted >= 1, 'left again');
});

test('swap: does not change the target path (its own random stream)', () => {
  const a = createTarget(() => cfg, streamFor(2, 'target'));
  const b = createTarget(() => cfg, streamFor(2, 'target'));
  const d = createDecoy(cfg, 2, { mode: 'swap', tickMs: TICK });
  for (let k = 0; k < 3000; k++) { a.step(TICK, null); b.step(TICK, null); d.step(TICK, b.state()); }
  assert.deepEqual(a.state(), b.state());
});

test('unknown mode throws', () => {
  assert.throws(() => createDecoy(cfg, 1, { mode: 'orbit' }), /unknown decoy mode/);
});
