// Lag Lab UI entry: builds the world, the panel, and the animation loop.
// ?compare start with Compare all on;  ?at=<ms> fast-forward the sim on load;  ?theme=light|dark force a theme (not saved)
// ?smoke headless self-check: advance 5 s, render, write PASS/FAIL into body[data-smoke] and <pre id="smoke">
// ?smoke=live live self-check: both sensors live against ?remote (default http://localhost:8766) for ~6 s of real time
// ?demo  a recording preset: 3D, two cameras on pixels, a look-alike, seed 2 from 4 s (its first pass comes
//        ~2.5 s in), dark, the view filling the window and narrated; Space pauses, R restarts. Any param
//        overrides; ?demo&pixels=1 is the same with one camera (fooled at ~4.5 s).  ?seed=<n> start seed
// ?record frames are stepped from outside: window.__lab.advance(ms) runs that much sim and draws (scripts/record.mjs)
// ?remote=<url> prefill the live server URL;  ?live=remote|local|both start with those live models on
import { ESTIMATOR_IDS, TICK_MS } from '../contracts.js';
import { createWorldRenderer } from './draw-world.js';
import { createWorld3dRenderer } from './draw-world3d.js';
import { createChartRenderer } from './draw-chart.js';
import { createTable } from './table.js';
import { buildControls } from './controls.js';
import { invalidateTheme } from './style.js';
import { buildLivePanel } from './live.js';
import { PROTOCOL } from '../live/protocol.js';
import { createPixels3d, pixelsKey } from '../live/pixels3d.js';

const params = new URLSearchParams(location.search);
const DEMO = params.has('demo');
if (DEMO) {
  for (const [k, v] of [['dims', '3'], ['pixels', '2'], ['twin', ''], ['seed', '2'], ['at', '4000'], ['theme', 'dark']]) if (!params.has(k)) params.set(k, v);
  if (params.get('pixels') === '1') params.set('pixels', ''); // ?demo&pixels=1: one camera, to show it fooled
  if (params.get('twin') === '0') params.delete('twin');
  document.body.classList.add('demo');
}
const SMOKE = params.has('smoke');
const SMOKE_LIVE = params.get('smoke') === 'live';
const LIVE_SMOKE_MS = 6000;
const MAX_TICKS_PER_FRAME = 40; // 400 ms of sim per frame at most; a background tab won't spiral

const $ = (id) => document.getElementById(id);
/** How far the robot's estimate is from the target now: '4 cm', '1.7 m'. */
const offBy = (view) => {
  const e = view.est[view.config.active], t = view.truth;
  if (!e) return '?';
  const d = Math.hypot(e.x - t.x, e.y - t.y, (e.z ?? 0) - (t.z ?? 0));
  return d < 1 ? `${Math.round(d * 100)} cm` : `${d.toFixed(1)} m`;
};

boot().catch((err) => {
  console.error(err);
  $('hud').textContent = `Could not start: ${err.message}`;
  if (SMOKE) report(`fail:boot: ${err.message}`);
});

async function boot() {
  setupTheme();
  const mod = await import('../sim/world.js');
  if (typeof mod.createWorld !== 'function') throw new Error('world.js has no createWorld export');
  // ?dims=3&motion=throw&gravity&pixels (pixels=2: two cameras; &twin: a look-alike): start in 3D (links from the reading page use these).
  const start = {};
  if (params.get('seed') !== null && Number.isFinite(Number(params.get('seed')))) start.seed = Math.max(0, Math.floor(Number(params.get('seed'))));
  if (params.get('dims') === '3') start.world = { dims: 3 };
  if (params.get('motion')) start.target = { motion: params.get('motion') };
  if (start.target?.motion === 'throw') start.estimators = { maxSpeedMps: 12 };
  if (params.has('pixels') && start.world) {
    const { WIDE_CAMERA3D, SIDE_CAMERA3D } = await import('../live/pixels3d.js');
    Object.assign(start.world, { camera3d: WIDE_CAMERA3D }, params.get('pixels') === '2' ? { camera3d2: SIDE_CAMERA3D } : {},
      params.has('twin') ? { decoy3d: {} } : {});
    start.sensors = { fast: { source: 'live' } };
  }
  if (params.has('gravity')) start.estimators = { ...start.estimators, gravity: 9.81, floor: { z: 0.11, restitution: 0.6, roll: 0.85 } };
  const world = mod.createWorld(start);
  const at = Number(params.get('at'));
  if (!SMOKE && at > 0 && !params.has('pixels')) world.advance(Math.min(at, 600000));

  const world2R = createWorldRenderer($('world'));
  const world3R = createWorld3dRenderer($('world'));
  const rendererFor = (v) => (v.config.world.dims === 3 ? world3R : world2R);
  const chartR = createChartRenderer($('chart'));
  const table = createTable($('table').querySelector('tbody'));
  buildKey();

  const ui = { playing: !SMOKE, speed: 1, compare: params.has('compare') };
  $('compare').checked = ui.compare;
  let live = null;
  const controls = buildControls({
    world,
    getConfig: () => world.view().config,
    onActive: () => render(true),
    onCompare: (on) => { ui.compare = on; render(true); },
    onRestart: () => { live?.restart(); px = null; },
  });
  // 3D with real pixels: the local camera renders, detects and injects (src/live/pixels3d.js).
  let px = null, pxT = -1;
  function tickPixels() {
    const v = world.peek();
    if (v.config.sensors.fast?.source !== 'live') { px = null; return; }
    if (!px || px.camKey !== pixelsKey(v.config) || v.t < pxT) px = createPixels3d({ world, noise: 'table' });
    pxT = v.t;
    px.tick();
  }
  const pixelsView = () => (px ? { cam: px.cam, camB: px.camB, decoy: px.decoy(), last: px.last(), seen: px.seen(), stats: px.stats(), pending: px.pending(), wrongSet: px.wrong() } : null);
  const remoteParam = params.get('remote');
  live = buildLivePanel({
    world, controls,
    url: SMOKE_LIVE ? (remoteParam || 'http://localhost:8766') : remoteParam,
    remember: !SMOKE,
    onModeChange: (on) => { lockSpeed(on); $('dims').disabled = on; },
  });
  await live.ready;

  let lastTable = -Infinity;
  function render(force = false) {
    const view = world.view();
    const in3d = view.config.world.dims === 3;
    const pv = in3d ? pixelsView() : null;
    const liveFlight = in3d ? (pv?.pending ?? []) : live.inFlight();
    rendererFor(view).draw(view, { compare: ui.compare, liveInFlight: liveFlight, pixels: pv, demo: DEMO, height: DEMO ? $('world-wrap').clientHeight : null });
    chartR.draw(view);
    live.drawCamera();
    const now = performance.now();
    if (force || now - lastTable > 120) { table.update(view); lastTable = now; }
    const n = view.inFlight.length + liveFlight.length;
    const mode = in3d ? (pv ? ' · pixels' : '') : live.anyLive() ? ' · live' : '';
    $('hud').textContent = DEMO && in3d
      ? `${pv?.camB ? 'Two cameras' : 'One camera'} · robot's estimate ${offBy(view)} off`
      : `${(view.t / 1000).toFixed(1)} s · ${n} in flight${mode}${ui.playing ? '' : ' · paused'}`;
    return view;
  }

  // Transport
  const play = $('play');
  const setPlaying = (on) => { ui.playing = on; play.textContent = on ? 'Pause' : 'Play'; play.classList.toggle('on', !on); render(true); };
  play.addEventListener('click', () => setPlaying(!ui.playing));
  // Every world.step() is followed by exactly one live.tick(), so the driver sees each tick once.
  // In 3D the 2D live driver sits out (it would render 2D frames); the pixel camera ticks instead.
  const step = () => { world.step(); if (world.peek().config.world.dims === 3) tickPixels(); else live.tick(); };
  $('step').addEventListener('click', () => { if (ui.playing) setPlaying(false); step(); render(true); });
  if (!SMOKE && at > 0 && params.has('pixels')) for (let i = 0; i < Math.min(at, 120000) / TICK_MS; i++) step();
  const speedBtns = [...$('speed').querySelectorAll('button')];
  const setSpeed = (v) => {
    ui.speed = v;
    for (const o of speedBtns) o.classList.toggle('on', Number(o.dataset.speed) === v);
  };
  for (const b of speedBtns) b.addEventListener('click', () => { if (!b.disabled) setSpeed(Number(b.dataset.speed)); });
  // Live answers take real milliseconds, so the sim clock must run at wall-clock speed while anything is live.
  let speedBeforeLive = null;
  function lockSpeed(on) {
    if (on && speedBeforeLive === null) { speedBeforeLive = ui.speed; setSpeed(1); }
    if (!on && speedBeforeLive !== null) { setSpeed(speedBeforeLive); speedBeforeLive = null; }
    for (const b of speedBtns) b.disabled = on && Number(b.dataset.speed) !== 1;
    $('speed-note').hidden = !on;
    for (const k of document.querySelectorAll('#key [data-live]')) k.hidden = !on;
  }
  const seed = $('seed');
  seed.value = world.view().config.seed;
  const doReset = () => {
    const s = Math.max(0, Math.floor(Number(seed.value) || 0));
    seed.value = s;
    world.reset(s);
    live.restart();
    controls.sync(world.view().config);
    render(true);
  };
  $('reset').addEventListener('click', doReset);
  if (DEMO) {
    document.addEventListener('keydown', (ev) => {
      if (ev.target.closest?.('input, select, textarea')) return;
      if (ev.code === 'Space') { ev.preventDefault(); setPlaying(!ui.playing); }
      else if (ev.key === 'r' || ev.key === 'R') location.reload();
    });
  }
  seed.addEventListener('change', doReset);

  // Pointer steering (only matters in 'pointer' motion; harmless otherwise)
  const canvas = $('world');
  // In 3D, dragging turns the view (unless the target follows the pointer); double-click resets it.
  let drag = null;
  const onPointer = (ev) => {
    const v = world.view();
    if (v.config.target.motion !== 'pointer') {
      if (v.config.world.dims === 3 && drag && ev.buttons) {
        world3R.orbit(ev.clientX - drag.x, ev.clientY - drag.y);
        drag = { x: ev.clientX, y: ev.clientY };
        render(true);
      }
      return;
    }
    const r = canvas.getBoundingClientRect();
    world.setPointer(rendererFor(v).toMeters(ev.clientX - r.left, ev.clientY - r.top));
  };
  canvas.addEventListener('pointermove', onPointer);
  canvas.addEventListener('pointerdown', (ev) => { canvas.setPointerCapture?.(ev.pointerId); drag = { x: ev.clientX, y: ev.clientY }; onPointer(ev); });
  canvas.addEventListener('pointerup', () => { drag = null; });
  canvas.addEventListener('dblclick', () => { world3R.resetView(); render(true); });
  $('motion').addEventListener('change', (ev) => { if (ev.target.value !== 'pointer') world.setPointer(null); });

  window.addEventListener('resize', () => render(true));
  document.addEventListener('ui:theme', () => render(true));

  const startLive = params.get('live');
  if (!SMOKE && startLive) {
    if (startLive === 'remote' || startLive === 'both') live.setSource('slow', true);
    if (startLive === 'local' || startLive === 'both') live.setSource('fast', true);
  }

  // Animation loop: real elapsed time × speed, in whole ticks (one live.tick() per tick, not per frame).
  // The live smoke drives frames from a timer: headless Chrome under --virtual-time-budget never fires rAF.
  function startLoop({ timer = false } = {}) {
    const next = timer ? (fn) => setTimeout(() => fn(performance.now()), 16) : requestAnimationFrame;
    let last = performance.now(), acc = 0;
    function frame(now) {
      const dt = Math.min(now - last, 250);
      last = now;
      if (ui.playing) {
        acc += dt * ui.speed;
        let n = Math.floor(acc / TICK_MS);
        if (n > MAX_TICKS_PER_FRAME) { n = MAX_TICKS_PER_FRAME; acc = 0; } else acc -= n * TICK_MS;
        for (let i = 0; i < n; i++) step();
      }
      render();
      next(frame);
    }
    next(frame);
  }

  if (SMOKE_LIVE) return smokeLive(world, live, render, () => { setPlaying(true); startLoop({ timer: true }); });
  if (SMOKE) return smoke(world, render, step, () => px?.stats() ?? null);
  if (params.has('record')) {
    ui.playing = false;
    let acc = 0;
    window.__lab = {
      advance(ms) {
        acc += ms;
        const n = Math.floor(acc / TICK_MS + 1e-9);
        acc -= n * TICK_MS;
        for (let i = 0; i < n; i++) step();
        render(true);
        return world.view().t;
      },
    };
    render(true);
    return;
  }
  startLoop();
}

/**
 * Live self-check. Both sensors live against the URL in the panel, run the normal loop at 1×
 * for LIVE_SMOKE_MS of real time, then require: remote answered > 0, local hits > 0,
 * nothing threw, and the camera canvas has non-blank pixels. The loop keeps running after.
 */
async function smokeLive(world, live, render, start) {
  const problems = [];
  const thrown = [];
  const onErr = (ev) => thrown.push(ev.message || String(ev.reason?.message || ev.reason));
  window.addEventListener('error', onErr);
  window.addEventListener('unhandledrejection', onErr);
  let s = null, health = null;
  try {
    if (!live.driver) throw new Error(`no live driver (${live.errors.join('; ') || 'not loaded'})`);
    health = await live.check();
    live.setSource('slow', true);
    live.setSource('fast', true);
    start();
    const t0 = performance.now();
    await waitFor(() => performance.now() - t0 >= LIVE_SMOKE_MS);
    // Give a slow first answer a little extra real time before calling it a failure.
    await waitFor(() => (live.stats()?.remote?.received ?? 0) > 0, 4000);
    render(true);
    live.drawCamera();
    s = live.stats();
    if (!s) problems.push('driver.stats() returned nothing');
    if (!((s?.remote?.received ?? 0) > 0)) problems.push(`remote received ${s?.remote?.received ?? 'n/a'} (errors ${s?.remote?.errors ?? 'n/a'}, last: ${s?.remote?.lastError ?? 'none'})`);
    if (!((s?.local?.hits ?? 0) > 0)) problems.push(`local hits ${s?.local?.hits ?? 'n/a'}`);
    if (!canvasHasPixels(live.cameraCanvas)) problems.push('camera canvas is blank');
    const view = world.view();
    if (!view.recent.some((m) => m.sensor === 'slow')) problems.push('no remote measurement reached the world');
  } catch (err) {
    problems.push(`threw: ${err.message}`);
    console.error(err);
  }
  if (live.errors.length) problems.push(`driver threw: ${live.errors.slice(0, 3).join('; ')}`);
  if (thrown.length) problems.push(`page threw: ${thrown.slice(0, 3).join('; ')}`);
  const r = s?.remote ?? {}, l = s?.local ?? {};
  const detail = ` model=${health?.model ?? '?'} device=${health?.device ?? '?'} sent=${r.sent} received=${r.received}` +
    ` rttP50=${fmt(r.rttMs?.p50)} rttP95=${fmt(r.rttMs?.p95)} inferP50=${fmt(r.inferMs?.p50)} remoteErrP50=${fmt(r.errM?.p50, 3)}` +
    ` dropped=${r.dropped} misses=${r.misses} errors=${r.errors} localFrames=${l.frames} localHits=${l.hits}` +
    ` localErrP50=${fmt(l.errM?.p50, 3)} outliers=${l.outliers} t=${world.view().t}`;
  report(problems.length ? `fail:${problems.join('; ')}` : 'pass', detail);
}

const fmt = (v, d = 0) => (v == null || !Number.isFinite(v) ? '-' : v.toFixed(d));

function waitFor(cond, maxMs = Infinity) {
  const t0 = performance.now();
  return new Promise((resolve) => {
    const poll = () => (cond() || performance.now() - t0 >= maxMs ? resolve() : setTimeout(poll, 50));
    poll();
  });
}

/** True if the canvas has at least two distinct opaque gray levels (a real frame, not a blank fill). */
function canvasHasPixels(canvas) {
  if (!canvas?.width) return false;
  const d = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  let lo = 255, hi = 0, opaque = 0;
  for (let i = 0; i < d.length; i += 4 * 7) {
    if (d[i + 3] === 0) continue;
    opaque++;
    if (d[i] < lo) lo = d[i];
    if (d[i] > hi) hi = d[i];
  }
  return opaque > 100 && hi - lo > 20;
}

function smoke(world, render, step, pixelStats) {
  const problems = [];
  try {
    world.advance(5000);
    let view = render(true);
    for (const m of ['step', 'advance', 'view', 'setConfig', 'setPointer', 'reset']) {
      if (typeof world[m] !== 'function') problems.push(`missing world.${m}`);
    }
    for (const k of ['t', 'config', 'truth', 'trail', 'inFlight', 'recent', 'est', 'robots', 'err', 'rmse', 'chase', 'stats', 'series']) {
      if (!(k in view)) problems.push(`view.${k} missing`);
    }
    if (view.t !== 5000) problems.push(`view.t=${view.t}, expected 5000`);
    for (const id of ESTIMATOR_IDS) {
      if (!(id in view.est)) problems.push(`est.${id} missing`);
      if (!view.robots?.[id]) problems.push(`robots.${id} missing`);
      if (!view.series?.err?.[id]) problems.push(`series.err.${id} missing`);
      const e = view.est[id];
      if (e && ![e.x, e.y].every(Number.isFinite)) problems.push(`est.${id} not finite`);
    }
    if (!view.series?.t?.length) problems.push('series.t empty');
    if (!view.trail?.length) problems.push('trail empty');
    if (!Number.isFinite(view.truth?.x)) problems.push('truth not finite');

    // Exercise the rest of the API and every view mode.
    world.setConfig({ active: 'naive', target: { motion: 'pointer' }, sensors: { slow: { latencyMs: 500 } } });
    world.setPointer({ x: 3, y: 3 });
    for (let i = 0; i < 3; i++) { world.advance(100); view = render(true); }
    if (view.config.active !== 'naive') problems.push('setConfig(active) ignored');
    if (view.config.sensors.slow.latencyMs !== 500) problems.push('setConfig(sensors) ignored');
    world.setPointer(null);
    world.setConfig({ target: { motion: 'zigzag' } });
    world.reset(7);
    view = render(true);
    if (view.t !== 0) problems.push(`reset: t=${view.t}`);
    world.advance(1000);
    render(true);
    const canvas = document.getElementById('world');
    if (!canvas.width || !canvas.height) problems.push('world canvas has no size');

    // Outlier gate, trust select, local hint and the Gated/Recoveries/Implausible/Associated columns are wired to the config and the table.
    const gate = document.getElementById('gate');
    if (!gate || gate.options.length < 4) problems.push('outlier gate select missing');
    else {
      gate.value = '0'; gate.dispatchEvent(new Event('change'));
      if (world.view().config.estimators.gateChi2 !== 0) problems.push('gate select ignored');
      gate.value = '9.21'; gate.dispatchEvent(new Event('change'));
      if (world.view().config.estimators.gateChi2 !== 9.21) problems.push('gate select did not restore 9.21');
    }
    const trust = document.getElementById('trust');
    if (!trust || trust.options.length < 3) problems.push('trust select missing');
    else {
      trust.value = '0'; trust.dispatchEvent(new Event('change'));
      if (world.view().config.estimators.authorityRecover !== 0) problems.push('trust select ignored');
      trust.value = '3'; trust.dispatchEvent(new Event('change'));
      if (world.view().config.estimators.authorityRecover !== 3) problems.push('trust select did not restore 3');
    }
    const own = document.querySelector('#live-hint [data-hint="own"]');
    if (!own) problems.push('local hint choice missing');
    else {
      own.click();
      if (world.view().config.live?.localHint !== 'own') problems.push('local hint choice ignored');
      document.querySelector('#live-hint [data-hint="estimate"]').click();
    }
    const heads = [...document.querySelectorAll('#table thead th')].map((th) => th.textContent);
    if (!heads.includes('Gated')) problems.push('Gated column missing');
    if (!heads.includes('Recoveries')) problems.push('Recoveries column missing');
    if (!heads.includes('Implausible')) problems.push('Implausible column missing');
    if (!heads.includes('Associated')) problems.push('Associated column missing');
    render(true);
    for (const tr of document.querySelectorAll('#table tbody tr')) {
      if (tr.children.length !== heads.length) { problems.push('table row/header cell count differ'); break; }
    }

    // 3D, then the local camera on real pixels: frames rendered, the ball found, 3D readings in.
    const dims = document.getElementById('dims');
    dims.value = '3'; dims.dispatchEvent(new Event('change'));
    const pix = document.getElementById('pixels3d');
    if (!pix || pix.closest('[hidden]')) problems.push('pixels switch missing or hidden in 3D');
    else {
      pix.checked = true; pix.dispatchEvent(new Event('change'));
      for (let i = 0; i < 150; i++) step();
      view = render(true);
      const st = pixelStats();
      if (!(st?.found > 0)) problems.push(`pixel camera found nothing (${JSON.stringify(st)})`);
      if (!view.recent.some((m) => m.sensor === 'fast' && Number.isFinite(m.z) && m.cov)) problems.push('no pixel reading reached the world');
      const two = document.getElementById('stereo3d');
      if (!two || two.closest('[hidden]')) problems.push('second-camera switch missing or hidden with pixels on');
      else {
        two.checked = true; two.dispatchEvent(new Event('change'));
        for (let i = 0; i < 60; i++) step();
        render(true);
        if (!(pixelStats()?.both > 0)) problems.push(`two cameras never fused (${JSON.stringify(pixelStats())})`);
        const look = document.getElementById('twin3d');
        if (!look || look.closest('[hidden]')) problems.push('look-alike switch missing or hidden with pixels on');
        else {
          look.checked = true; look.dispatchEvent(new Event('change'));
          for (let i = 0; i < 30; i++) step();
          render(true);
          if (!world.view().config.world.decoy3d || !(pixelStats()?.frames > 0)) problems.push('look-alike did not start');
          look.checked = false; look.dispatchEvent(new Event('change'));
        }
      }
      pix.checked = false; pix.dispatchEvent(new Event('change'));
      if (world.view().config.sensors.fast.source !== 'sim') problems.push('pixels off did not restore the simulated sensor');
    }
    dims.value = '2'; dims.dispatchEvent(new Event('change'));
    if (!document.getElementById('pixels-row').closest('[hidden]') && !document.getElementById('pixels-row').hidden) problems.push('pixels switch shown in 2D');
    render(true);
  } catch (err) {
    problems.push(`threw: ${err.message}`);
    console.error(err);
  }
  report(problems.length ? `fail:${problems.join('; ')}` : 'pass');
}

function report(result, detail = '') {
  document.body.dataset.smoke = result;
  $('smoke').textContent = `smoke ${result}${detail}`;
  console.log(`smoke ${result}${detail}`); // readable from headless Chrome's --enable-logging=stderr
}

function setupTheme() {
  const btn = $('theme');
  const root = document.documentElement;
  const mq = matchMedia('(prefers-color-scheme: dark)');
  let saved = null;
  try { saved = localStorage.getItem('laglab-theme'); } catch {}
  const forced = params.get('theme');
  if (forced === 'light' || forced === 'dark') root.dataset.theme = forced;
  else if (saved === 'light' || saved === 'dark') root.dataset.theme = saved;
  const effective = () => root.dataset.theme || (mq.matches ? 'dark' : 'light');
  const label = () => { btn.textContent = effective() === 'dark' ? 'Light' : 'Dark'; };
  const changed = () => { invalidateTheme(); label(); document.dispatchEvent(new Event('ui:theme')); };
  btn.addEventListener('click', () => {
    root.dataset.theme = effective() === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem('laglab-theme', root.dataset.theme); } catch {}
    changed();
  });
  mq.addEventListener?.('change', changed);
  label();
}

function buildKey() {
  const s = (inner) => `<svg width="18" height="14" viewBox="-9 -7 18 14" aria-hidden="true">${inner}</svg>`;
  const items = [
    [s('<circle r="5" fill="currentColor"/>'), 'True target'],
    [s('<circle r="3" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M0,-6.5 A6.5,6.5 0 0 1 6.5,0" fill="none" stroke="currentColor" stroke-width="1.2"/>'), 'In flight (at capture spot, arc = latency done)'],
    // Live frames have no known arrival time, so their dashed arc counts up to the server's give-up age.
    [s('<rect x="-2.6" y="-2.6" width="5.2" height="5.2" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M0,-6.5 A6.5,6.5 0 0 1 6.5,0" fill="none" stroke="currentColor" stroke-width="1.2" stroke-dasharray="2 2.5"/>'),
      `Live frame sent to the GPU (dashed arc fills over ${PROTOCOL.staleMs / 1000} s since capture; the server skips frames older than that)`, 'live'],
    [s('<circle r="2.6" fill="currentColor" opacity=".6"/>'), 'Local model'],
    [s('<rect x="-2.6" y="-2.6" width="5.2" height="5.2" fill="currentColor" opacity=".6"/>'), 'Remote model'],
    [s('<path d="M-7,0H7M0,-6V6" stroke="currentColor" stroke-width="1.6"/>'), 'Estimate'],
    [s('<path d="M7,0 L-5,4.5 L-2.5,0 L-5,-4.5Z" fill="currentColor"/>'), 'Robot'],
  ];
  document.getElementById('key').innerHTML = items.map(([svg, t, only]) => `<span${only ? ` data-${only} hidden` : ''}>${svg}${t}</span>`).join('');
}
