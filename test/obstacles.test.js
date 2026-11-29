import test from 'node:test';
import assert from 'node:assert/strict';
import { createBelief, runObstacleSim } from '../src/sim/obstacles.js';

// A reading: what one capture saw on [from, to] of the path. tArrive doesn't matter to the
// rules except through the order of push() calls.
const R = (sensor, tCapture, dets = [], from = 0, to = 10) => ({ sensor, n: 0, tCapture, tArrive: tCapture, from, to, dets });
const fastClears = (b, t0, n, step = 33) => { for (let i = 1; i <= n; i++) b.push(R('fast', t0 + i * step)); };
const blocked = (b) => b.blocked(0, 5, 0.5); // robot at 0, stop zone (-0.5, 5]

test('newest arrival: a late remote reading wins until the next fast one', () => {
  const b = createBelief('newest');
  b.push(R('fast', 1000));
  b.push(R('slow', 0, [3]));
  assert.equal(blocked(b), true);
  b.push(R('fast', 1033));
  assert.equal(blocked(b), false);
});

test('OR holds the newest remote report until a newer remote reading, whatever the fast says', () => {
  const b = createBelief('or');
  b.push(R('slow', 0, [3]));
  fastClears(b, 0, 30);
  assert.equal(blocked(b), true);
  b.push(R('slow', 1000));
  assert.equal(blocked(b), false);
  b.push(R('slow', 500, [3])); // older capture arriving late: not newest by capture
  assert.equal(blocked(b), false);
});

test('safety: a fast-only report (a ghost) is cleared by fastClearN newer fast clears, not fewer', () => {
  const b = createBelief('safety', { fastClearN: 5 });
  b.push(R('fast', 0, [3]));
  fastClears(b, 0, 4);
  assert.equal(blocked(b), true);
  fastClears(b, 4 * 33, 1);
  assert.equal(blocked(b), false);
});

test('safety: the fast sensor cannot clear what only the remote reported (own); a newer remote clear can', () => {
  const b = createBelief('safety', { fastClears: 'own', fastClearN: 5 });
  b.push(R('slow', 0, [3]));
  fastClears(b, 0, 60);
  assert.equal(blocked(b), true, 'fast never saw it, so its clears do not count');
  b.push(R('slow', 1000));
  assert.equal(blocked(b), false);
});

test("safety: fastClears 'any' lets the fast sensor clear the remote's report", () => {
  const b = createBelief('safety', { fastClears: 'any', fastClearN: 5 });
  b.push(R('slow', 0, [3]));
  fastClears(b, 0, 5);
  assert.equal(blocked(b), false);
});

test("safety: fastClears 'none' keeps even the fast sensor's own report until the remote clears it", () => {
  const b = createBelief('safety', { fastClears: 'none' });
  b.push(R('fast', 0, [3]));
  fastClears(b, 0, 60);
  assert.equal(blocked(b), true);
  b.push(R('slow', 100));
  assert.equal(blocked(b), false);
});

test('safety: a remote clear captured before the report is not newer and does not clear it', () => {
  const b = createBelief('safety');
  b.push(R('slow', 1000, [3]));
  b.push(R('slow', 900)); // arrives late, out of order
  assert.equal(blocked(b), true);
  b.push(R('slow', 2000));
  assert.equal(blocked(b), false);
});

test('safety: the clearing reading must cover the spot', () => {
  const b = createBelief('safety');
  b.push(R('slow', 0, [3]));
  b.push(R('slow', 1000, [], 3.5, 13.5)); // looked past it
  assert.equal(b.believed().length, 1);
  b.push(R('slow', 2000, [], 2, 12));
  assert.equal(b.believed().length, 0);
});

test('safety: remoteClearN 2 needs two newer remote clears', () => {
  const b = createBelief('safety', { remoteClearN: 2 });
  b.push(R('slow', 0, [3]));
  b.push(R('slow', 1000));
  assert.equal(blocked(b), true);
  b.push(R('slow', 2000));
  assert.equal(blocked(b), false);
});

test('safety: a late remote report of something the fast sensor saw leave is cleared on arrival', () => {
  const b = createBelief('safety', { fastClears: 'own', fastClearN: 5 });
  // the fast sensor sees it from 0 to 1500 ms, then it is gone
  for (let t = 0; t <= 1500; t += 33) b.push(R('fast', t, [3]));
  fastClears(b, 1500, 10);
  assert.equal(blocked(b), false);
  // the remote's answer, captured at 1400 while it was there, lands after 1.2 s
  b.push(R('slow', 1400, [3.02]));
  assert.equal(blocked(b), false, 'not news: newer fast clears from a sensor that saw it');
});

test("safety: a fast report next to (not at) a remote-only obstacle doesn't make the fast a trusted witness", () => {
  const b = createBelief('safety', { fastClears: 'own', ownM: 0.35, ownWindowMs: 200, matchM: 0.6 });
  b.push(R('fast', 990, [3.5])); // a ghost 0.5 m from the obstacle, at the remote's capture time
  b.push(R('slow', 1000, [3.0]));
  fastClears(b, 1000, 30);
  assert.equal(blocked(b), true);
  // the same, with the fast report at the spot: now its clears count
  const c = createBelief('safety', { fastClears: 'own', ownM: 0.35, ownWindowMs: 200, matchM: 0.6 });
  c.push(R('fast', 990, [3.1]));
  c.push(R('slow', 1000, [3.0]));
  fastClears(c, 1000, 5);
  assert.equal(blocked(c), false);
});

test("safety: one sensor's newer report doesn't swallow the other's claim", () => {
  // A fast ghost lands next to a remote-only obstacle and is newer than the remote's report;
  // when the ghost goes, the fast clears withdraw the ghost but not the remote's claim.
  const b = createBelief('safety', { fastClears: 'own', ownWindowMs: 200 });
  b.push(R('slow', 0, [3.0]));
  for (let t = 500; t <= 800; t += 33) b.push(R('fast', t, [3.2]));
  fastClears(b, 800, 20);
  assert.equal(blocked(b), true);
  b.push(R('slow', 1000, [3.0]));
  b.push(R('slow', 2000));
  assert.equal(blocked(b), false);
});

test('obstacle sim: deterministic per seed, oracle never collides, safety beats newest on collisions', () => {
  const a = runObstacleSim({ seed: 3, rule: 'safety', patch: { seconds: 30 } });
  const a2 = runObstacleSim({ seed: 3, rule: 'safety', patch: { seconds: 30 } });
  assert.deepEqual(a, a2);
  let coll = { oracle: 0, newest: 0, safety: 0 };
  for (let seed = 1; seed <= 8; seed++) {
    for (const rule of Object.keys(coll)) coll[rule] += runObstacleSim({ seed, rule, patch: { seconds: 30 } }).collisions;
  }
  assert.equal(coll.oracle, 0);
  assert.ok(coll.safety < coll.newest, JSON.stringify(coll));
});
