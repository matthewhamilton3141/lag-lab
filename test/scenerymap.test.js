// The learned background (src/live/sceneryMap.js): the local detector learns, from its
// own frames, that the dark squares never move, and stops taking them for the ball.
// The tests use sceneLayout only to stage scenes; the detector never sees it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderFrame, sceneLayout } from '../src/live/scene.js';
import { detectLocal, findBlobs, downsample2x } from '../src/live/localDetector.js';
import { createSceneryMap, detectWithScenery } from '../src/live/sceneryMap.js';
import { mergeConfig } from '../src/contracts.js';
import { createWorld } from '../src/sim/world.js';
import { createLiveDriver } from '../src/live/driver.js';

const SEED = 1;
const others = sceneLayout(SEED).distractors;
const squares = others.filter((d) => d.kind === 'square');
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/** A square with free floor on one side (+x or -x) for `reach` meters. */
function squareWithRoom(reach) {
  for (const sq of squares) {
    for (const s of [1, -1]) {
      let ok = true;
      for (let r = 0.6; r <= reach + 1e-9 && ok; r += 0.1) {
        const p = { x: sq.x + s * r, y: sq.y };
        ok = p.x > 1 && p.x < 19 && others.every((e) => e === sq || dist(e, p) > 1.3);
      }
      if (ok) return { sq, dir: s };
    }
  }
  throw new Error('no square with room');
}

/** Run the map over frames of a ball moving along `path` (meters, one point per 33 ms frame). */
function run(map, path, hintOf = (p) => p) {
  const out = [];
  path.forEach((p, k) => {
    const t = k * 33;
    out.push(detectWithScenery(renderFrame({ seed: SEED, t, x: p.x, y: p.y }), map, { hint: k ? hintOf(p, k) : null, tMs: t }));
  });
  return out;
}

test('findBlobs: the optional background only adds fgArea and its centroid', () => {
  const small = downsample2x(renderFrame({ seed: SEED, t: 0, x: 3, y: 3 }));
  const plain = findBlobs(small, 80);
  assert.ok(plain.every((b) => !('fgArea' in b)));
  const same = findBlobs(small, 80, { bg: Float32Array.from(small.data), fgDelta: 45 }); // background = this frame
  assert.deepEqual(same.map(({ fgArea, fgcx, fgcy, ...b }) => b), plain);
  assert.ok(same.every((b) => b.fgArea === 0 && Number.isNaN(b.fgcx)));
  const white = findBlobs(small, 80, { bg: new Float32Array(small.data.length).fill(255), fgDelta: 45 }); // all of it new
  white.forEach((b, i) => {
    assert.equal(b.fgArea, b.area);
    assert.ok(Math.abs(b.fgcx - plain[i].cx) < 1e-9 && Math.abs(b.fgcy - plain[i].cy) < 1e-9);
  });
});

test('scenery map: the first frame only seeds the map; a moving ball is found within a few frames', () => {
  const { sq, dir } = squareWithRoom(3);
  const start = { x: sq.x + dir * 1.5, y: sq.y };
  const path = Array.from({ length: 20 }, (_, k) => ({ x: start.x + dir * 0.02 * k, y: start.y })); // 0.6 m/s
  const map = createSceneryMap();
  const dets = run(map, path);
  assert.equal(dets[0], null, 'frame 1: everything in it is scenery so far');
  const first = dets.findIndex(Boolean);
  assert.ok(first > 0 && first <= 6, `found from frame ${first}`);
  for (let k = 10; k < 20; k++) assert.ok(dets[k] && dist(dets[k], path[k]) < 0.15, `frame ${k}: ${JSON.stringify(dets[k])}`);
});

test('scenery map: a ball at rest from the very first frame is still seen (round blobs start unlearned)', () => {
  const { sq, dir } = squareWithRoom(3);
  const ball = { x: sq.x + dir * 1.5, y: sq.y };
  const path = Array.from({ length: 60 }, () => ball);
  const dets = run(createSceneryMap(), path);
  assert.equal(dets[0], null);
  assert.ok(dets.slice(1).every((d) => d && dist(d, ball) < 0.15));
  // seedRound 0: the resting ball was in the first frame, so it is scenery until it moves.
  assert.ok(run(createSceneryMap({ seedRound: 0 }), path).every((d) => d === null));
  // ...and the squares are never seeded as unknown: with the hint on a square, nothing.
  const onSq = run(createSceneryMap(), path, () => ({ x: sq.x, y: sq.y }));
  assert.ok(onSq.slice(1).every((d) => d === null || dist(d, ball) < 0.15), 'never the square');
});

test('scenery map: a learned square is ignored even with the hint on it, plain detection locks on', () => {
  const { sq, dir } = squareWithRoom(3);
  const path = Array.from({ length: 30 }, (_, k) => ({ x: sq.x + dir * (1.3 + 0.02 * k), y: sq.y }));
  const map = createSceneryMap();
  run(map, path);
  const ball = { x: sq.x + dir * 2, y: sq.y };
  const f = renderFrame({ seed: SEED, t: 1000, ...ball });
  const hint = { x: sq.x + dir * 0.3, y: sq.y }; // the estimate was dragged next to the square
  const plain = detectLocal(f, { hint });
  assert.ok(dist(plain, sq) < 0.1, 'the plain detector takes the square');
  const det = detectWithScenery(f, map, { hint, tMs: 1000 });
  assert.ok(det && dist(det, ball) < 0.15, `scenery map takes the ball: ${JSON.stringify(det)}`);
});

test('scenery map: a ball merged with a square is placed on the ball, not between them', () => {
  const { sq, dir } = squareWithRoom(3);
  const map = createSceneryMap();
  // Learn the scene with the ball well clear of the square, then roll it into contact.
  const path = [
    ...Array.from({ length: 30 }, (_, k) => ({ x: sq.x + dir * (2.5 - 0.02 * k), y: sq.y })),
    ...Array.from({ length: 60 }, (_, k) => ({ x: sq.x + dir * Math.max(0.7, 1.9 - 0.02 * k), y: sq.y })),
  ];
  const dets = run(map, path);
  const ball = path.at(-1);
  const f = renderFrame({ seed: SEED, t: 99999, ...ball });
  const plain = detectLocal(f, { hint: ball });
  assert.ok(dist(plain, ball) > 0.25, `the plain detector is pulled toward the square (${dist(plain, ball).toFixed(2)} m)`);
  assert.ok(dets.at(-1) && dist(dets.at(-1), ball) < 0.15, `scenery map: ${dets.at(-1) && dist(dets.at(-1), ball).toFixed(2)} m off`);
});

test('scenery map: a ball that stops is never learned while it is tracked (selective update)', () => {
  const { sq, dir } = squareWithRoom(3);
  const p0 = { x: sq.x + dir * 1.5, y: sq.y };
  // Roll 0.4 m, then sit still for 20 s of frames (600 at 30 Hz), with learnS 3 (learned in ~5 s if untracked).
  const path = [
    ...Array.from({ length: 20 }, (_, k) => ({ x: p0.x + dir * 0.02 * k, y: p0.y })),
    ...Array.from({ length: 600 }, () => ({ x: p0.x + dir * 0.4, y: p0.y })),
  ];
  const map = createSceneryMap({ learnS: 3 });
  const dets = run(map, path, (p) => ({ x: p.x + 0.1, y: p.y })); // the estimate sits near the ball
  assert.ok(dets.slice(30).every((d) => d && dist(d, path.at(-1)) < 0.15), 'still found after 20 s at rest');
  // Untracked (the hint far away, so no keep-out), the same rest IS learned: that is the map working.
  // (reacquireFrac 0: otherwise the map re-acquires the ball outside the gate and protects it.)
  const map2 = createSceneryMap({ learnS: 3, reacquireFrac: 0 });
  const far = { x: p0.x, y: p0.y + 5 };
  const dets2 = run(map2, path, () => far);
  assert.ok(dets2.slice(-30).every((d) => d === null), 'an untracked object at rest becomes scenery');
});

test('driver: live.sceneryMap off by default; on, the local detector stops locking onto squares', () => {
  function outliers(patch) {
    const config = mergeConfig(mergeConfig({ target: { speed: 0.6, motion: 'wander' }, estimators: { maxSpeedMps: 1.5 }, seed: 4 },
      { sensors: { fast: { source: 'live' }, slow: { source: 'live', enabled: false } } }), patch);
    const world = createWorld(config);
    const driver = createLiveDriver({ world, fetchImpl: () => Promise.reject(new Error('no network')), nowMs: () => 0 });
    for (let k = 0; k < 2500; k++) { world.step(); driver.tick(); }
    return driver.stats().local.outliers;
  }
  assert.ok(outliers({}) > 50, 'without the map the closed loop locks onto a square (seed 4, 25 s, no referee)');
  assert.equal(outliers({ live: { sceneryMap: true } }), 0);
});
