// Lag Lab UI entry: builds the world, the panel, and the animation loop.
// ?compare start with Compare all on;  ?at=<ms> fast-forward the sim on load;  ?theme=light|dark force a theme (not saved)
// ?smoke headless self-check: advance 5 s, render, write PASS/FAIL into body[data-smoke] and <pre id="smoke">
import { ESTIMATOR_IDS, TICK_MS } from '../contracts.js';
import { createWorldRenderer } from './draw-world.js';
import { createChartRenderer } from './draw-chart.js';
import { createTable } from './table.js';
import { buildControls } from './controls.js';
import { invalidateTheme } from './style.js';

const params = new URLSearchParams(location.search);
const SMOKE = params.has('smoke');
const MAX_TICKS_PER_FRAME = 40; // 400 ms of sim per frame at most; a background tab won't spiral

const $ = (id) => document.getElementById(id);

boot().catch((err) => {
  console.error(err);
  $('hud').textContent = `Could not start: ${err.message}`;
  if (SMOKE) report(`fail:boot: ${err.message}`);
});

async function boot() {
  setupTheme();
  const mod = await import('../sim/world.js');
  if (typeof mod.createWorld !== 'function') throw new Error('world.js has no createWorld export');
  const world = mod.createWorld();
  const at = Number(params.get('at'));
  if (!SMOKE && at > 0) world.advance(Math.min(at, 600000));

  const worldR = createWorldRenderer($('world'));
  const chartR = createChartRenderer($('chart'));
  const table = createTable($('table').querySelector('tbody'));
  buildKey();

  const ui = { playing: !SMOKE, speed: 1, compare: params.has('compare') };
  $('compare').checked = ui.compare;
  const controls = buildControls({
    world,
    getConfig: () => world.view().config,
    onActive: () => render(true),
    onCompare: (on) => { ui.compare = on; render(true); },
  });

  let lastTable = -Infinity;
  function render(force = false) {
    const view = world.view();
    worldR.draw(view, { compare: ui.compare });
    chartR.draw(view);
    const now = performance.now();
    if (force || now - lastTable > 120) { table.update(view); lastTable = now; }
    $('hud').textContent = `${(view.t / 1000).toFixed(1)} s · ${view.inFlight.length} in flight${ui.playing ? '' : ' · paused'}`;
    return view;
  }

  // Transport
  const play = $('play');
  const setPlaying = (on) => { ui.playing = on; play.textContent = on ? 'Pause' : 'Play'; play.classList.toggle('on', !on); render(true); };
  play.addEventListener('click', () => setPlaying(!ui.playing));
  $('step').addEventListener('click', () => { if (ui.playing) setPlaying(false); world.step(); render(true); });
  for (const b of $('speed').querySelectorAll('button')) {
    b.addEventListener('click', () => {
      ui.speed = Number(b.dataset.speed);
      for (const o of $('speed').querySelectorAll('button')) o.classList.toggle('on', o === b);
    });
  }
  const seed = $('seed');
  seed.value = world.view().config.seed;
  const doReset = () => {
    const s = Math.max(0, Math.floor(Number(seed.value) || 0));
    seed.value = s;
    world.reset(s);
    controls.sync(world.view().config);
    render(true);
  };
  $('reset').addEventListener('click', doReset);
  seed.addEventListener('change', doReset);

  // Pointer steering (only matters in 'pointer' motion; harmless otherwise)
  const canvas = $('world');
  const onPointer = (ev) => {
    if (world.view().config.target.motion !== 'pointer') return;
    const r = canvas.getBoundingClientRect();
    world.setPointer(worldR.toMeters(ev.clientX - r.left, ev.clientY - r.top));
  };
  canvas.addEventListener('pointermove', onPointer);
  canvas.addEventListener('pointerdown', (ev) => { canvas.setPointerCapture?.(ev.pointerId); onPointer(ev); });
  $('motion').addEventListener('change', (ev) => { if (ev.target.value !== 'pointer') world.setPointer(null); });

  window.addEventListener('resize', () => render(true));
  document.addEventListener('ui:theme', () => render(true));

  if (SMOKE) return smoke(world, render);

  // Animation loop: real elapsed time × speed, in whole ticks.
  let last = performance.now(), acc = 0;
  function frame(now) {
    const dt = Math.min(now - last, 250);
    last = now;
    if (ui.playing) {
      acc += dt * ui.speed;
      let n = Math.floor(acc / TICK_MS);
      if (n > MAX_TICKS_PER_FRAME) { n = MAX_TICKS_PER_FRAME; acc = 0; } else acc -= n * TICK_MS;
      for (let i = 0; i < n; i++) world.step();
    }
    render();
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

function smoke(world, render) {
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
  } catch (err) {
    problems.push(`threw: ${err.message}`);
    console.error(err);
  }
  report(problems.length ? `fail:${problems.join('; ')}` : 'pass');
}

function report(result) {
  document.body.dataset.smoke = result;
  $('smoke').textContent = `smoke ${result}`;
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
    [s('<circle r="2.6" fill="currentColor" opacity=".6"/>'), 'Local model'],
    [s('<rect x="-2.6" y="-2.6" width="5.2" height="5.2" fill="currentColor" opacity=".6"/>'), 'Remote model'],
    [s('<path d="M-7,0H7M0,-6V6" stroke="currentColor" stroke-width="1.6"/>'), 'Estimate'],
    [s('<path d="M7,0 L-5,4.5 L-2.5,0 L-5,-4.5Z" fill="currentColor"/>'), 'Robot'],
  ];
  document.getElementById('key').innerHTML = items.map(([svg, t]) => `<span>${svg}${t}</span>`).join('');
}
