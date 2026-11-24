// The two perception-side checks together (live.sceneryMap + live.localAppearance):
// the scenery map separates moving from static, the appearance check judges what moves.
// A moving dark square is foreground to the scenery map alone, so with the search hint on
// it the map takes it; with the appearance judge it does not. sceneLayout and the extras
// only stage the scene; the detector never sees them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderFrame, sceneLayout } from '../src/live/scene.js';
import { createSceneryMap, detectWithScenery } from '../src/live/sceneryMap.js';
import { createAppearanceJudge } from '../src/live/appearance.js';
import { runPerceptionBench } from '../scripts/perception-bench.mjs';

const SEED = 1;
const others = sceneLayout(SEED).distractors;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const free = (p) => p.x > 1.5 && p.x < 18.5 && p.y > 1.5 && p.y < 10.5 && others.every((d) => dist(d, p) > 1.5);

/** A straight 3 m path through free floor, 0.6 m/s, one point per 33 ms frame. */
function freePath(y0) {
  for (let x0 = 2; x0 < 15; x0 += 0.5) {
    const path = Array.from({ length: 150 }, (_, k) => ({ x: x0 + 0.02 * k, y: y0 }));
    if (path.every(free)) return path;
  }
  return null;
}

test('scenery + appearance: a moving dark square under the hint is not taken for the ball', () => {
  let ball = null, sq = null;
  for (let y = 2; y < 10 && !(ball && sq); y += 0.5) {
    const p = freePath(y);
    if (p && !ball) ball = p;
    else if (p && ball && Math.abs(y - ball[0].y) > 2) sq = p;
  }
  assert.ok(ball && sq, 'no free paths for the staging');
  const runWith = (judge) => {
    const map = createSceneryMap();
    let onSquare = 0, onBall = 0;
    ball.forEach((b, k) => {
      const s = sq[k], t = k * 33;
      const frame = renderFrame({ seed: SEED, t, x: b.x, y: b.y, extras: [{ kind: 'square', x: s.x, y: s.y }] });
      // The hint sits on the moving square: what an estimate dragged there would do.
      const d = detectWithScenery(frame, map, { hint: k ? s : null, tMs: t, gateM: 1, judge });
      // The square is in the first frame, so the map learns it as scenery; for its first
      // ~0.8 s it mostly overlaps its learned self and reads as "the ball on scenery",
      // which the judge doesn't see (a known start-up limit). Count from 1 s on.
      if (k < 30) return;
      if (d && dist(d, s) < 0.3) onSquare++;
      if (d && dist(d, b) < 0.3) onBall++;
    });
    return { onSquare, onBall };
  };
  const alone = runWith(null);
  const both = runWith(createAppearanceJudge());
  assert.ok(alone.onSquare > 80, `scenery map alone takes the moving square (${alone.onSquare})`);
  assert.equal(both.onSquare, 0);
});

test('scenery + appearance: closed loop with a moving square (seed 3, 20 s) has no local outliers', () => {
  const patch = (live) => ({ live, estimators: { localCheck: null } });
  const alone = runPerceptionBench({ seed: 3, seconds: 20, stress: ['movingsquare'], patch: patch({ sceneryMap: true }) });
  const both = runPerceptionBench({ seed: 3, seconds: 20, stress: ['movingsquare'], patch: patch({ sceneryMap: true, localAppearance: true }) });
  assert.ok(alone.out > 50, `scenery map alone follows the moving square (${alone.out} outliers)`);
  assert.equal(both.out, 0);
});
