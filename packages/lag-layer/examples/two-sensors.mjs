// A self-contained example (no Lag Lab sim): a robot tracks a ball with
//   - a fast local detector: every 33 ms, 40 ms late, 2 cm noise, but it can't tell the
//     ball from an identical second ball wandering nearby (it reports both, unlabelled);
//   - a slow VLM: one answer every 1.2 s, 1.2 s late, 5 cm noise, right about which ball
//     it means 90% of the time (10% of its answers are about the other ball).
// It compares three ways of turning that into "where is the ball now":
//   newest          the newest arrival, as if it were taken now (the naive baseline)
//   no check        lag-layer, fast reading = the candidate nearest the estimate, nothing else
//   cross-check     ... plus the default cross-check (a VLM answer that disagrees with the
//                   fast reading from the same moment mutes the fast detector for a while)
//   identity        lag-layer with identity, cross-check off: the VLM's late answers decide
//                   which candidate is the ball
//   identity+check  both
//
//   node examples/two-sensors.mjs [seconds] [seed]

import { createLagLayer } from '../src/index.js';

const SECONDS = Number(process.argv[2] ?? 60);
const SEED = Number(process.argv[3] ?? 1);
const FAST = { periodMs: 33, lagMs: 40, sigma: 0.02 };
const SLOW = { periodMs: 1200, lagMs: 1200, sigma: 0.05, wrongRate: 0.1 };

// --- a tiny world: two balls wandering in a 6 x 4 m box ---------------------------------
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const rand = rng(SEED);
const gauss = () => Math.sqrt(-2 * Math.log(rand() || 1e-12)) * Math.cos(2 * Math.PI * rand());

function wanderer(x, y, speed) {
  let vx = speed, vy = 0;
  return (dt) => {
    vx += gauss() * 1.5 * dt; vy += gauss() * 1.5 * dt;
    const v = Math.hypot(vx, vy);
    if (v > speed) { vx *= speed / v; vy *= speed / v; }
    x += vx * dt; y += vy * dt;
    if (x < 0 || x > 6) { vx = -vx; x = Math.min(6, Math.max(0, x)); }
    if (y < 0 || y > 4) { vy = -vy; y = Math.min(4, Math.max(0, y)); }
    return { x, y };
  };
}
const moveBall = wanderer(1.5, 2, 0.6);
const moveTwin = wanderer(4.5, 2, 0.5);

// --- the three estimators ------------------------------------------------------------------
const common = { authority: 'vlm', maxSpeedMps: 1.5 };
const VARIANTS = {
  'no check': createLagLayer({ ...common, localCheck: null }),
  'cross-check': createLagLayer(common), // the default: the VLM checks the fast detector
  'identity': createLagLayer({ ...common, localCheck: null, identity: { objectWidthM: 0.3 } }),
  'identity+check': createLagLayer({ ...common, identity: { objectWidthM: 0.3 } }),
};
let newest = null;

// --- run --------------------------------------------------------------------------------
const inbox = []; // { at, deliver() }
const err = { newest: [], ...Object.fromEntries(Object.keys(VARIANTS).map((k) => [k, []])) };
let ball, twin;
for (let t = 0; t <= SECONDS * 1000; t += 1) {
  ball = moveBall(0.001); twin = moveTwin(0.001);
  if (t % FAST.periodMs === 0) {
    const tc = t;
    const seen = [ball, twin].map((p) => ({ x: p.x + gauss() * FAST.sigma, y: p.y + gauss() * FAST.sigma }));
    if (rand() < 0.5) seen.reverse(); // unlabelled: the detector doesn't know which is which
    inbox.push({ at: tc + FAST.lagMs, deliver(now) {
      for (const v of Object.values(VARIANTS)) v.candidates('cam', tc, seen, { sigma: FAST.sigma, nowMs: now });
      newest = newest ? nearest(seen, newest) : seen[0]; // it follows its own last reading
    } });
  }
  if (t % SLOW.periodMs === 0) {
    const tc = t, p = rand() < SLOW.wrongRate ? twin : ball;
    const m = { sensor: 'vlm', tCapture: tc, x: p.x + gauss() * SLOW.sigma, y: p.y + gauss() * SLOW.sigma, sigma: SLOW.sigma };
    inbox.push({ at: tc + SLOW.lagMs, deliver(now) { for (const v of Object.values(VARIANTS)) v.push(m, now); newest = m; } });
  }
  inbox.sort((a, b) => a.at - b.at);
  while (inbox.length && inbox[0].at <= t) inbox.shift().deliver(t);
  if (t < 3000 || t % 10) continue; // score every 10 ms after a 3 s start-up
  const score = (k, e) => { if (e) err[k].push(Math.hypot(e.x - ball.x, e.y - ball.y)); };
  score('newest', newest);
  for (const [k, v] of Object.entries(VARIANTS)) score(k, v.estimate(t));
}

function nearest(cands, e) {
  return cands.reduce((a, b) => (Math.hypot(b.x - e.x, b.y - e.y) < Math.hypot(a.x - e.x, a.y - e.y) ? b : a));
}
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
console.log(`${SECONDS} s, seed ${SEED}: error vs the true ball (after 3 s)`);
console.log('                 median   time > 0.5 m off');
for (const [k, e] of Object.entries(err)) {
  console.log(`${k.padEnd(15)} ${(100 * median(e)).toFixed(1).padStart(6)} cm  ${(e.filter((d) => d > 0.5).length / 100).toFixed(1).padStart(8)} s`);
}
