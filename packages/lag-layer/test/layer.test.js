// Self-contained tests of the public API (nothing from the Lag Lab sim).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLagLayer, identityOptions, IDENTITY_DEFAULTS } from '../src/index.js';

/** A target moving at constant velocity: where it is at t ms. */
const at = (t) => ({ x: 1 + 0.5 * (t / 1000), y: 2 - 0.25 * (t / 1000) });

/** Fast readings every 33 ms (40 ms late) and slow ones every 300 ms (700 ms late), no noise. */
function stream(ms = 6000) {
  const out = [];
  for (let t = 0; t <= ms; t += 33) out.push({ sensor: 'cam', tCapture: t, ...at(t), sigma: 0.05, arrive: t + 40 });
  for (let t = 0; t <= ms; t += 300) out.push({ sensor: 'vlm', tCapture: t, ...at(t), sigma: 0.02, arrive: t + 700 });
  return out.sort((a, b) => a.arrive - b.arrive);
}

function feed(layer, readings) {
  for (const { arrive, ...m } of readings) layer.push(m, arrive);
}

test('estimate() predicts to now: a late, out-of-order stream still tracks a moving target', () => {
  const layer = createLagLayer({ authority: 'vlm', estimator: 'rewind' });
  feed(layer, stream());
  const e = layer.estimate(6100);
  const truth = at(6100);
  assert.ok(Math.hypot(e.x - truth.x, e.y - truth.y) < 0.01, JSON.stringify(e));
  assert.ok(Math.abs(e.vx - 0.5) < 0.01 && Math.abs(e.vy + 0.25) < 0.01);
  assert.ok(layer.stats().rewinds > 0, 'the slow sensor arrived out of order');
});

test('the answer does not depend on arrival order (within the history)', () => {
  // Noisy readings, so a different order would show.
  let s = 7;
  const noise = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31 - 0.5) * 0.1;
  const readings = stream(3000).map((r) => ({ ...r, x: r.x + noise(), y: r.y + noise() }));
  // 'rewind': its estimate depends only on the readings in capture order. ('adaptive' sizes
  // its history from the lags it sees, so its prediction gain can differ a little.)
  const a = createLagLayer({ authority: 'vlm', estimator: 'rewind' });
  feed(a, readings);
  // Same readings, slow ones 1.4 s late instead of 0.7, fast ones in a scrambled order
  // (each within the 1.5 s history; older ones would be dropped).
  const b = createLagLayer({ authority: 'vlm', estimator: 'rewind' });
  const scrambled = readings
    .map((r, i) => ({ ...r, arrive: r.sensor === 'vlm' ? r.tCapture + 1400 : r.tCapture + 40 + ((i * 37) % 300) }))
    .sort((x, y) => x.arrive - y.arrive);
  feed(b, scrambled);
  assert.ok(b.stats().rewinds > a.stats().rewinds);
  assert.deepEqual(b.estimate(4500), a.estimate(4500));
});

test('no estimate before the first reading; reset() forgets everything', () => {
  const layer = createLagLayer();
  assert.equal(layer.estimate(0), null);
  layer.push({ sensor: 'slow', tCapture: 0, x: 1, y: 1, sigma: 0.1 }, 10);
  assert.ok(layer.estimate(20));
  layer.reset();
  assert.equal(layer.estimate(30), null);
});

test('options: defaults filled in, undefined means default, typos and bad readings throw', () => {
  const layer = createLagLayer({ maxSpeedMps: 2, localCheck: undefined, learnSigma: null });
  const o = layer.options();
  assert.equal(o.maxSpeedMps, 2);
  assert.equal(o.localCheck.mult, 4);
  assert.equal(o.learnSigma, null);
  assert.throws(() => createLagLayer({ maxSpeed: 2 }), /unknown option "maxSpeed"/);
  assert.throws(() => createLagLayer({ estimator: 'kalman' }), /unknown estimator/);
  assert.throws(() => layer.push({ sensor: 'slow', tCapture: 0, x: 1, y: NaN, sigma: 0.1 }, 0), /finite/);
  assert.throws(() => layer.push({ tCapture: 0, x: 1, y: 1, sigma: 0.1 }, 0), /sensor/);
  assert.throws(() => layer.push({ sensor: 'slow', tCapture: 0, x: 1, y: 1, sigma: 0.1 }), /arrival time/);
});

test('identity: late answers pick the target out of two identical candidates', () => {
  // Two balls 1.5 m apart moving in parallel; the fast detector sees both, unlabelled and in a
  // random order. Without identity it takes the one nearest the estimate; the first reading
  // starts the filter, so with the twin listed first it follows the twin.
  const ball = (t) => ({ x: 1 + 0.3 * (t / 1000), y: 1 });
  const twin = (t) => ({ x: 1 + 0.3 * (t / 1000), y: 2.5 });
  const run = (identity) => {
    const layer = createLagLayer({ authority: 'vlm', maxSpeedMps: 1.5, localCheck: null, identity });
    const answers = [];
    for (let t = 0; t <= 10000; t += 33) {
      if (t % 1188 === 0) answers.push({ m: { sensor: 'vlm', tCapture: t, ...ball(t), sigma: 0.05 }, arrive: t + 1200 });
      while (answers.length && answers[0].arrive <= t) { const a = answers.shift(); layer.push(a.m, a.arrive); }
      const c = [twin(t), ball(t)];
      if ((t / 33) % 3 === 1) c.reverse();
      layer.candidates('cam', t, c, { sigma: 0.02, nowMs: t + 40 });
    }
    const e = layer.estimate(10040);
    return { off: Math.hypot(e.x - ball(10040).x, e.y - ball(10040).y), layer };
  };
  assert.ok(run(false).off > 1, 'without identity the twin wins');
  const { off, layer } = run({ objectWidthM: 0.3 });
  assert.ok(off < 0.05, `with identity: ${off} m off`);
  assert.ok(layer.stats().identity.votes >= 5);
});

test('identity options: objectWidthM scales the distances, the speed limit is shared', () => {
  const o = identityOptions({ objectWidthM: 0.2, halfLifeMs: 1000 }, 1.5);
  assert.equal(o.voteM, 0.75 * 0.2);
  assert.equal(o.mixM, 0.2);
  assert.equal(o.maxSpeedMps, 1.5);
  assert.equal(o.halfLifeMs, 1000);
  assert.equal(identityOptions(true, 0).maxSpeedMps, undefined);
  assert.ok(IDENTITY_DEFAULTS.voteM > 0);
});

test('candidates(): no identity opinion -> nearest to the estimate; frames must be in order', () => {
  const layer = createLagLayer({ authority: 'vlm', gateM: 1 });
  layer.push({ sensor: 'vlm', tCapture: 0, x: 0, y: 0, sigma: 0.05 }, 10);
  assert.deepEqual(layer.candidates('cam', 20, [{ x: 5, y: 5 }, { x: 0.1, y: 0 }], { sigma: 0.05, nowMs: 30 }), { x: 0.1, y: 0 });
  assert.equal(layer.candidates('cam', 40, [{ x: 5, y: 5 }], { sigma: 0.05, nowMs: 50 }), null, 'outside gateM');
  assert.throws(() => layer.candidates('cam', 30, [], { sigma: 0.05 }), /capture order/);
  assert.throws(() => layer.candidates('cam', 60, []), /sigma/);
});

test('identity: "not in this frame" answers reject the tracks that were inside it', () => {
  const layer = createLagLayer({ authority: 'vlm', estimator: 'rewind', identity: true });
  const id = layer.identity();
  // Two candidates 3 m apart, both still, from t=0 to 3 s.
  const A = { x: 1, y: 1 }, B = { x: 4, y: 1 };
  const inLeft = (p) => p.x < 2.5; // the answered frame only saw the left half
  let used = null;
  for (let t = 0; t <= 3000; t += 33) {
    if (t === 1980 || t === 2508) layer.absent(t - 1200, inLeft); // two answers: nothing at A's side
    used = layer.candidates('cam', t, [A, B], { sigma: 0.03, nowMs: t });
  }
  assert.equal(id.stats().absent, 2);
  assert.ok(id.tracks().find((tr) => tr.x < 2.5).score <= -1.5, 'A was in view, twice, and was not the target');
  assert.deepEqual(used, B, 'with no opinion yet, the fallback skips the rejected track');
  // Only A in view now: it is rejected, so there is no reading at all.
  assert.equal(layer.candidates('cam', 3033, [A], { sigma: 0.03, nowMs: 3033 }), null);
  assert.equal(createLagLayer().absent(0, () => true), false, 'no identity: absent() does nothing');
});

test('maxCoastMs: with no readings the estimate stops extrapolating', () => {
  const make = (maxCoastMs) => {
    const layer = createLagLayer({ authority: 'vlm', estimator: 'rewind', maxCoastMs });
    feed(layer, stream(2000));
    return layer;
  };
  const free = make(null).estimate(10000), held = make(1000);
  const last = 2000, e = held.estimate(10000), e2 = held.estimate(20000);
  assert.ok(Math.abs(free.x - at(10000).x) < 0.05, 'without it: flies on at the last velocity');
  assert.ok(Math.abs(e.x - at(last + 1000).x) < 0.05 && e.vx === 0 && e.vy === 0, JSON.stringify(e));
  assert.equal(e2.x, e.x);
  assert.ok(e2.sigma > e.sigma, 'sigma keeps growing');
  const a = createLagLayer({ authority: 'vlm', maxCoastMs: 1000 });
  feed(a, stream(2000));
  assert.equal(a.estimate(9000).vx, 0, 'adaptive too');
});

test('identity views: a sensor that picks by position is not trusted; one that picks by appearance is', () => {
  // Two still balls side by side, the target on the LEFT. Answers alternate between view 0
  // (as sent) and view 1 (mirrored: left and right swap); each comes back mirrored already.
  const T = { x: 1, y: 1 }, D = { x: 3, y: 1 };
  const run = (answerFor, views) => {
    const layer = createLagLayer({ authority: 'vlm', estimator: 'rewind', identity: { views } });
    let used = null, k = 0;
    for (let t = 0; t <= 13100; t += 33) {
      if (t % 1188 === 0 && t >= 1188) {
        const view = k++ & 1;
        layer.push({ sensor: 'vlm', tCapture: t - 1188, ...answerFor(view), sigma: 0.05, view }, t);
      }
      used = layer.candidates('cam', t, [D, T], { sigma: 0.03, nowMs: t });
    }
    return { used, id: layer.identity() };
  };
  // Picks the right-hand ball of the frame it was sent: D as sent, T mirrored.
  const byPosition = (view) => (view ? T : D);
  const byLooks = () => T;
  assert.deepEqual(run(byPosition, 0).used, D, 'without views: 6 answers as sent (D), 5 mirrored (T), and D wins');
  const pos = run(byPosition, 2).id.stats();
  assert.equal(pos.agree, 0);
  assert.equal(pos.disagree, 10, 'every answer picked the other ball from the one before');
  assert.ok(pos.consistency < 0.2 && pos.untrusted > 0, JSON.stringify(pos));
  assert.equal(run(byPosition, 2).id.pick(), null, 'no opinion');
  const looks = run(byLooks, 2);
  assert.deepEqual(looks.used, T, 'consistent across views: identity decides');
  assert.equal(looks.id.stats().agree, 10);
  assert.ok(looks.id.stats().consistency > 0.8);
});

test('identity views: a streaky sensor (50/50 overall, consistent from one answer to the next) is not trusted', () => {
  const T = { x: 1, y: 1 }, D = { x: 3, y: 1 };
  const layer = createLagLayer({ authority: 'vlm', estimator: 'rewind', identity: { views: 2 } });
  let k = 0, trustedAt = 0;
  for (let t = 0; t <= 40000; t += 33) {
    if (t % 1188 === 0 && t >= 1188) {
      const view = k & 1, pickT = Math.floor(k / 4) % 2 === 0; // runs of 4: T T T T D D D D ...
      k++;
      layer.push({ sensor: 'vlm', tCapture: t - 1188, ...(pickT ? T : D), sigma: 0.05, view }, t);
    }
    layer.candidates('cam', t, [D, T], { sigma: 0.03, nowMs: t });
    if (t > 12000 && layer.identity().pick() !== null) trustedAt++;
  }
  const st = layer.identity().stats();
  assert.ok(st.consistency >= 0.65, `mirror-consistent: ${st.consistency}`);
  assert.ok(st.purity < 0.7, `but not decisive: ${st.purity}`);
  // The first run of 4 looks like an honest sensor (trusted then, on T); once the runs show, never again.
  assert.equal(trustedAt, 0, 'not trusted after the first runs');
});

test('3D: readings with a z give a 3D estimate; a falling target is tracked with gravity', () => {
  // A ball thrown up at 6 m/s from 1 m, falling at g: z(t) = 1 + 6t - g t^2 / 2 (t in s).
  const g = 9.81;
  const pos = (t) => { const s = t / 1000; return { x: 1 + 0.5 * s, y: 2, z: 1 + 6 * s - (g * s * s) / 2 }; };
  const readings = [];
  for (let t = 0; t <= 1000; t += 33) readings.push({ sensor: 'cam', tCapture: t, ...pos(t), sigma: 0.02, arrive: t + 40 });
  for (let t = 0; t <= 1000; t += 300) readings.push({ sensor: 'vlm', tCapture: t, ...pos(t), sigma: 0.01, arrive: t + 400 });
  readings.sort((a, b) => a.arrive - b.arrive);
  const err = (layer) => {
    feed(layer, readings);
    const e = layer.estimate(1150), tr = pos(1150);
    assert.ok(Number.isFinite(e.z) && Number.isFinite(e.vz));
    return Math.hypot(e.x - tr.x, e.y - tr.y, e.z - tr.z);
  };
  const plain = err(createLagLayer({ authority: 'vlm', estimator: 'rewind' }));
  const grav = err(createLagLayer({ authority: 'vlm', estimator: 'rewind', gravity: g }));
  assert.ok(grav < 0.02, `with gravity ${grav}`);
  assert.ok(grav < plain / 3, `gravity ${grav} vs constant velocity ${plain}`);
});
