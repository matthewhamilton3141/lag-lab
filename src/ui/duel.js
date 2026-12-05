// duel.html: the same run side by side, one camera on the left and two on the right, with the
// look-alike. Same seed, so the target and the look-alike fly the same paths in both; only the
// cameras differ. Readings that land on the look-alike are red, as is the robot's error once it
// is pulled off; the newest cloud answer is labeled with its age.
//   ?seed=<n> (default 2)  ?at=<ms> start time (default 4000, the first pass ~2.5 s in)
//   ?yaw ?pitch the view  ?twin=0 no look-alike  ?theme=light  ?slow=<rate> during the pass (default 0.4; 1: none)
//   ?slowLeave=<ms> of sim kept slow after it peels off (default 1500)
//   ?clean for a video seen on a phone: no headers, pictures or small labels, the view follows the
//   action (?zoom, default 2.4). Captions go on top in the edit.  ?record frames stepped from outside (scripts/record.mjs)
import { createWorld } from '../sim/world.js';
import { createPixels3d, WIDE_CAMERA3D, SIDE_CAMERA3D } from '../live/pixels3d.js';
import { createWorld3dRenderer } from './draw-world3d.js';
import { theme, fitCanvas } from './style.js';
import { TICK_MS } from '../contracts.js';

const params = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);
const seed = Math.max(0, Math.floor(Number(params.get('seed') ?? 2) || 0));
const at = Math.min(120000, Math.max(0, Number(params.get('at') ?? 4000) || 0));
const twin = params.get('twin') !== '0';
if (params.get('theme') === 'light') document.documentElement.dataset.theme = 'light';

const SPAN_MS = 8000, TOP_M = 2, BAD_M = 0.5;
const num = (k, d) => (params.has(k) && Number.isFinite(Number(params.get(k))) ? Number(params.get(k)) : d);
const SLOW = Math.min(1, Math.max(0.05, num('slow', 0.4)));
const SLOW_LEAVE = num('slowLeave', 1500);
const CLEAN = params.has('clean'), ZOOM = num('zoom', 2.4);
if (CLEAN) document.body.classList.add('clean');
let focus = null, focusT = null; // clean: the view's center, easing after the target
const VIEW = { yaw: num('yaw', 1.75), pitch: num('pitch', 1.0) }; // from behind the far wall: the pass is near, the cameras across the top
const sides = [false, true].map((two, i) => {
  const world = createWorld({
    seed,
    world: { dims: 3, camera3d: WIDE_CAMERA3D, ...(two ? { camera3d2: SIDE_CAMERA3D } : {}), ...(twin ? { decoy3d: {} } : {}) },
    sensors: { fast: { source: 'live' } },
  });
  return { two, world, px: createPixels3d({ world, noise: 'table' }), R: createWorld3dRenderer($(`w${i}`), VIEW), errs: [], worst: 0, i };
});
// The pass: from the look-alike's first approach to its first roam after. Its worst error per side.
const pass = { on: false, done: false, tLeave: null };

function step() {
  const ph = sides[0].px.last()?.decoyPhase;
  if (twin && !pass.done) {
    if (ph === 'approach') pass.on = true;
    if (pass.on && ph === 'leave' && pass.tLeave === null) pass.tLeave = sides[0].world.peek().t;
    if (pass.on && ph === 'roam') { pass.on = false; pass.done = true; }
  }
  for (const s of sides) {
    s.world.step();
    s.px.tick();
    const pk = s.world.peek(), e = pk.est, tr = pk.truth;
    if (!e) continue;
    const err = Math.hypot(e.x - tr.x, e.y - tr.y, (e.z ?? 0) - (tr.z ?? 0));
    s.errs.push({ t: pk.t, e: err });
    if (pass.on) s.worst = Math.max(s.worst, err);
    while (s.errs.length && s.errs[0].t < pk.t - SPAN_MS) s.errs.shift();
  }
}

const LINES = {
  start: ['Same run, same look-alike. Left: one camera. Right: two.', 'Readings reach the robot late. It predicts forward to now; when a late one arrives, it rewinds, replays and predicts again, like rollback netcode.'],
  approach: ['A look-alike flies in…', 'Same size, same color. The cameras only ever see "a ball".'],
  escort: ['…and hides in front of the target, on camera 1\'s line of sight.', 'Camera 1 now sees only the look-alike. Readings that land on it are red.'],
  leave: ['It peels off.', 'Camera 2 saw both balls apart the whole time, so the right side kept the real one.'],
};

function render() {
  const c = theme();
  if (CLEAN) { // ease toward the target, ~0.8 s behind, so the view glides instead of jerking
    const pk = sides[0].world.peek(), tr = [pk.truth.x, pk.truth.y, pk.truth.z ?? 0];
    const k = focusT === null ? 1 : 1 - Math.exp(-Math.max(0, pk.t - focusT) / 800);
    focus = focus ? focus.map((v, j) => v + (tr[j] - v) * k) : tr;
    focusT = pk.t;
  }
  for (const s of sides) {
    const v = s.world.view();
    const wrap = $(`w${s.i}`).parentElement;
    s.R.draw(v, {
      pixels: { cam: s.px.cam, camB: s.px.camB, decoy: s.px.decoy(), last: s.px.last(), seen: s.px.seen(), stats: s.px.stats(), pending: s.px.pending(), wrongSet: s.px.wrong() },
      height: wrap.clientHeight, pipAt: CLEAN ? 'none' : 'bottom', fitExtra: [SIDE_CAMERA3D.pos], story: true,
      clean: CLEAN, focus: CLEAN ? focus : null, zoom: ZOOM,
    });
    const now = s.errs.at(-1)?.e ?? 0;
    const el = $(`e${s.i}`);
    el.className = now > BAD_M ? 'err bad' : 'err';
    el.innerHTML = `robot is <b>${fmt(now)}</b> off`;
    spark($(`s${s.i}`), s.errs, v.t, c);
  }
  const ph = sides[0].px.last()?.decoyPhase;
  let [a, b] = (twin && LINES[ph]) || LINES.start;
  if (pass.done) [a, b] = [`One camera was pulled ${fmt(sides[0].worst)} off. Two cameras: never more than ${fmt(sides[1].worst)}.`,
    'Two lines of sight only cross at the real ball. The late cloud AI says which ball is the target; the cameras say exactly where.'];
  const slow = rate() < 1 ? `  ·  slow motion ${rate()}×` : '';
  $('n1').textContent = CLEAN ? '' : a; $('n2').textContent = CLEAN ? '' : b + slow;
}

/** Sim speed: slowed while the look-alike hides and for 1.5 s after it peels off. */
function rate() {
  if (SLOW >= 1 || !twin || pass.done || !pass.on) return 1;
  const ph = sides[0].px.last()?.decoyPhase;
  if (ph === 'escort') return SLOW;
  if (ph === 'leave' && sides[0].world.peek().t - pass.tLeave < SLOW_LEAVE) return SLOW;
  return 1;
}

const fmt = (m) => (m < 1 ? `${Math.round(m * 100)} cm` : `${m.toFixed(1)} m`);

/** The robot's error over the last SPAN_MS, 0 to TOP_M, red above BAD_M. */
function spark(canvas, errs, t, c) {
  const W = 200, H = 40, { ctx } = fitCanvas(canvas, W, H);
  canvas.style.width = W + 'px';
  ctx.clearRect(0, 0, W, H);
  const x = (tt) => W - ((t - tt) / SPAN_MS) * W, y = (e) => H - 2 - (Math.min(e, TOP_M) / TOP_M) * (H - 6);
  ctx.strokeStyle = c.line; ctx.lineWidth = 1; ctx.globalAlpha = 1;
  ctx.beginPath(); ctx.moveTo(0, y(0) + 0.5); ctx.lineTo(W, y(0) + 0.5); ctx.stroke();
  ctx.setLineDash([2, 3]); ctx.beginPath(); ctx.moveTo(0, y(1)); ctx.lineTo(W, y(1)); ctx.stroke(); ctx.setLineDash([]);
  ctx.fillStyle = c.ink3; ctx.font = '10px Inter, system-ui, sans-serif'; ctx.textBaseline = 'middle'; ctx.fillText('1 m', 2, y(1) - 6);
  ctx.lineWidth = 1.6; ctx.lineJoin = 'round';
  for (let i = 1; i < errs.length; i++) {
    const p = errs[i - 1], q = errs[i];
    ctx.strokeStyle = q.e > BAD_M ? c.bad || '#e5484d' : c.ink;
    ctx.beginPath(); ctx.moveTo(x(p.t), y(p.e)); ctx.lineTo(x(q.t), y(q.e)); ctx.stroke();
  }
}

for (let i = 0; i < at / TICK_MS; i++) step();

if (params.has('record')) {
  let acc = 0;
  window.__lab = {
    advance(ms) {
      acc += ms * rate();
      const n = Math.floor(acc / TICK_MS + 1e-9);
      acc -= n * TICK_MS;
      for (let i = 0; i < n; i++) step();
      render();
      return sides[0].world.peek().t;
    },
  };
  render();
} else {
  let last = performance.now(), acc = 0;
  const frame = (now) => {
    acc += Math.min(250, now - last) * rate(); last = now;
    let n = Math.floor(acc / TICK_MS);
    acc -= n * TICK_MS;
    n = Math.min(n, 40);
    for (let i = 0; i < n; i++) step();
    render();
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  addEventListener('resize', render);
}
