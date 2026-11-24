// The local detector's appearance check (src/live/appearance.js, live.localAppearance).
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderFrame, sceneLayout } from '../src/live/scene.js';
import { detectLocal, downsample2x, findBlobs } from '../src/live/localDetector.js';
import { blobAppearance, createAppearanceDetector, appearanceSigma } from '../src/live/appearance.js';
import { FRAME, SCENE } from '../src/live/protocol.js';
import { makeRng } from '../src/sim/rng.js';
import { runPerceptionBench } from '../scripts/perception-bench.mjs';

const PPM = FRAME.pxPerM / 2;
const BALL_AREA = Math.PI * (SCENE.target.radiusM * PPM) ** 2;

function clearSpot(seed, rng, clearM = 1.6) {
  const L = sceneLayout(seed).distractors;
  for (;;) {
    const x = 1.5 + rng.next() * 17, y = 1.5 + rng.next() * 9;
    if (L.every((d) => Math.hypot(d.x - x, d.y - y) > clearM)) return { x, y };
  }
}

function scored(frame) {
  const small = downsample2x(frame);
  const keep = {};
  return findBlobs(small, 80, { keep })
    .filter((b) => b.area >= 0.4 * BALL_AREA && b.area <= 2.5 * BALL_AREA)
    .map((b) => ({ x: b.cx / PPM, y: b.cy / PPM, ...blobAppearance(small, b, keep.labels, { ballArea: BALL_AREA }) }));
}

/** A square with a clear spot `d` m to one side for the ball (nothing else within 1.5 m). */
function squareWithRoom(seed, d) {
  const L = sceneLayout(seed).distractors;
  for (const sq of L.filter((e) => e.kind === 'square')) {
    for (const s of [1, -1]) {
      const bx = sq.x + s * d;
      if (bx > 1.5 && bx < 18.5 && L.every((e) => e === sq || Math.hypot(e.x - bx, e.y - sq.y) > 1.5)) return { sq, ball: { x: bx, y: sq.y }, dir: s };
    }
  }
  return null;
}

test('appearance: the ball scores high, every dark square low, pale balls are not blobs', () => {
  const rng = makeRng(3);
  for (const seed of [1, 2, 3]) {
    for (let k = 0; k < 6; k++) {
      const p = clearSpot(seed, rng);
      const blobs = scored(renderFrame({ seed, t: k * 33, ...p }));
      const ball = blobs.find((b) => Math.hypot(b.x - p.x, b.y - p.y) < 0.3);
      assert.ok(ball && ball.score >= 0.9 && ball.highlight && !ball.merged, `seed ${seed} ball ${JSON.stringify(ball)}`);
      const squares = sceneLayout(seed).distractors.filter((d) => d.kind === 'square');
      for (const sq of squares) {
        const b = blobs.find((e) => Math.hypot(e.x - sq.x, e.y - sq.y) < 0.3);
        assert.ok(b, 'square found as a blob');
        assert.ok(b.score < 0.3 && !b.highlight && b.rect > 0.9, `seed ${seed} square ${JSON.stringify(b)}`);
      }
      assert.equal(blobs.length, squares.length + 1, 'pale balls are above the threshold');
    }
  }
});

test('appearance: a lone square in the gate is rejected (plain detector takes it)', () => {
  const { sq, ball, dir } = squareWithRoom(1, 2.5);
  const f = renderFrame({ seed: 1, t: 0, ...ball });
  const hint = { x: sq.x - dir * 0.3, y: sq.y };
  const plain = detectLocal(f, { hint, gateM: 2 });
  assert.ok(Math.hypot(plain.x - sq.x, plain.y - sq.y) < 0.1, 'plain detector locks on');
  const det = createAppearanceDetector();
  assert.equal(det.detect(f, { hint, gateM: 2 }), null, 'appearance: nothing ball-like in the gate');
  assert.equal(det.stats().rejected, 1);
  // A wider gate holding both: the ball wins although the square is nearer the hint.
  const both = det.detect(f, { hint, gateM: 3 });
  assert.ok(Math.hypot(both.x - ball.x, both.y - ball.y) < 0.1);
  // global: with only the square in the gate, the best ball-like blob anywhere.
  const g = createAppearanceDetector({ global: true }).detect(f, { hint, gateM: 2 });
  assert.ok(Math.hypot(g.x - ball.x, g.y - ball.y) < 0.1);
});

test('appearance: a ball merged with a square is split out at the learned highlight offset', () => {
  const det = createAppearanceDetector();
  const rng = makeRng(9);
  for (let k = 0; k < 5; k++) { // learn the offset on a few clean frames
    const p = clearSpot(1, rng);
    det.detect(renderFrame({ seed: 1, t: k, ...p }), { hint: p });
  }
  assert.ok(det.stats().learned >= 5 && det.stats().offset);
  for (const d of [0.4, 0.55, 0.7]) {
    const { sq, ball } = squareWithRoom(1, d);
    const f = renderFrame({ seed: 1, t: 100, ...ball });
    const plain = detectLocal(f, { hint: { x: sq.x, y: sq.y } });
    assert.ok(Math.hypot(plain.x - ball.x, plain.y - ball.y) > 0.15, `plain: merged centroid ${d}`);
    const r = det.detect(f, { hint: { x: sq.x, y: sq.y } });
    assert.ok(r && r.split, `split at ${d}`);
    assert.ok(Math.hypot(r.x - ball.x, r.y - ball.y) < 0.05, `split error at ${d}: ${Math.hypot(r.x - ball.x, r.y - ball.y)}`);
  }
});

test('appearance: sigma by score is opt-in and capped', () => {
  assert.equal(appearanceSigma(0.3, { score: 0.5 }), 0.3);
  assert.equal(appearanceSigma(0.3, { score: 0.5 }, { sigmaByScore: true }), 0.6);
  assert.equal(appearanceSigma(0.3, { score: 0 }, { sigmaByScore: true }), 1.2);
});

test('appearance: closed loop (VLM referee, seed 4, 20 s) removes the lock-ons; off is unchanged', () => {
  const off = runPerceptionBench({ seed: 4, seconds: 20 });
  assert.ok(off.lockCount >= 1 && off.out > 100, `baseline locks on: ${off.lockCount} / ${off.out}`);
  const offExplicit = runPerceptionBench({ seed: 4, seconds: 20, patch: { live: { localAppearance: false } } });
  assert.equal(offExplicit.adaptive, off.adaptive);
  const on = runPerceptionBench({ seed: 4, seconds: 20, patch: { live: { localAppearance: true } } });
  assert.equal(on.lockCount, 0);
  assert.equal(on.out, 0);
  assert.ok(on.adaptive < 0.05, `adaptive rmse ${on.adaptive}`);
});
