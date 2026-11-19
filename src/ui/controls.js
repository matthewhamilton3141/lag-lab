// Builds the control panel and binds every input to world.setConfig.
import { ESTIMATORS } from '../contracts.js';
import { swatch } from './style.js';

const SENSOR_FIELDS = [
  { key: 'rateHz',    label: 'Rate',    min: 1, max: 60,   step: 1,    fmt: (v) => `${v} Hz` },
  { key: 'latencyMs', label: 'Latency', min: 0, max: 1000, step: 10,   fmt: (v) => `${v} ms` },
  { key: 'jitterMs',  label: 'Jitter',  min: 0, max: 400,  step: 5,    fmt: (v) => `± ${v} ms` },
  { key: 'noiseM',    label: 'Noise',   min: 0, max: 1,    step: 0.01, fmt: (v) => `${(+v).toFixed(2)} m` },
  { key: 'dropRate',  label: 'Drop',    min: 0, max: 0.5,  step: 0.01, fmt: (v) => `${Math.round(v * 100)}%` },
];

const TUNING_FIELDS = [
  { path: ['estimators', 'interpDelayMs'], label: 'Interpolation delay', min: 0, max: 1000, step: 10, fmt: (v) => `${v} ms`,
    note: 'How far in the past "Interpolate" shows the target.' },
  { path: ['estimators', 'historyMs'], label: 'Rewind history', min: 100, max: 3000, step: 50, fmt: (v) => `${v} ms`,
    note: 'Anything captured earlier than this is too late to rewind for and gets dropped.' },
  { path: ['estimators', 'accelNoise'], label: 'Filter agility', min: 0.2, max: 20, step: 0.1, fmt: (v) => (+v).toFixed(1),
    note: 'How sharply the Kalman filters expect the target to turn.' },
];

/** A labelled hairline slider. onInput gets a Number. */
export function slider({ label, min, max, step, value, fmt, onInput }) {
  const wrap = document.createElement('label');
  wrap.className = 'field';
  wrap.innerHTML = `<span class="lbl"><span>${label}</span><span class="val"></span></span>`;
  const input = document.createElement('input');
  input.type = 'range'; input.min = min; input.max = max; input.step = step; input.value = value;
  const val = wrap.querySelector('.val');
  const paint = () => {
    const p = ((input.value - min) / (max - min)) * 100;
    input.style.setProperty('--fill', `${p}%`);
    val.textContent = fmt(Number(input.value));
  };
  input.addEventListener('input', () => { paint(); onInput(Number(input.value)); });
  wrap.append(input);
  paint();
  return { el: wrap, input, set(v) { input.value = v; paint(); } };
}

function checkbox(label, checked, onChange) {
  const l = document.createElement('label');
  l.className = 'check';
  const i = document.createElement('input');
  i.type = 'checkbox'; i.checked = checked;
  i.addEventListener('change', () => onChange(i.checked));
  l.append(i, document.createTextNode(label));
  return { el: l, input: i };
}

const patchAt = (path, v) => path.reduceRight((acc, k) => ({ [k]: acc }), v);

/**
 * Wire the panel. `getConfig()` returns the world's current config.
 * Returns { sync(config) } to push config values back into the inputs (after reset/seed).
 */
export function buildControls({ world, getConfig, onActive, onCompare }) {
  const cfg = getConfig();
  const syncers = [];

  // Estimator picker
  const picker = document.getElementById('picker');
  for (const e of ESTIMATORS) {
    const row = document.createElement('label');
    row.className = 'pick';
    row.innerHTML =
      `<input type="radio" name="est" value="${e.id}">` +
      `<span class="mark"></span>${swatch(e.id, { width: 34 })}` +
      `<span class="name">${e.label}</span>` +
      `<span class="sum">${e.summary}</span>` +
      (e.game && e.game !== 'none' ? `<span class="game">In games: ${e.game}</span>` : '');
    const input = row.querySelector('input');
    input.checked = cfg.active === e.id;
    input.addEventListener('change', () => { if (input.checked) { world.setConfig({ active: e.id }); onActive(e.id); } });
    picker.append(row);
  }
  syncers.push((c) => { for (const i of picker.querySelectorAll('input')) i.checked = i.value === c.active; });

  const compare = document.getElementById('compare');
  compare.addEventListener('change', () => onCompare(compare.checked));

  // Target
  const motion = document.getElementById('motion');
  const pointerNote = document.getElementById('pointer-note');
  const wrap = document.getElementById('world-wrap');
  const applyMotion = (m) => {
    pointerNote.hidden = m !== 'pointer';
    wrap.classList.toggle('pointer', m === 'pointer');
  };
  motion.value = cfg.target.motion;
  applyMotion(cfg.target.motion);
  motion.addEventListener('change', () => { world.setConfig({ target: { motion: motion.value } }); applyMotion(motion.value); });
  const speed = slider({
    label: 'Speed', min: 0.5, max: 6, step: 0.1, value: cfg.target.speed, fmt: (v) => `${v.toFixed(1)} m/s`,
    onInput: (v) => world.setConfig({ target: { speed: v } }),
  });
  document.getElementById('target-group').append(speed.el);
  syncers.push((c) => { motion.value = c.target.motion; applyMotion(c.target.motion); speed.set(c.target.speed); });

  // Sensors
  const sensors = document.getElementById('sensors');
  sensors.innerHTML = '<h2>Sensors</h2>';
  for (const [name, s] of Object.entries(cfg.sensors)) {
    const box = document.createElement('div');
    box.className = 'sensor' + (s.enabled ? '' : ' off');
    const head = document.createElement('div');
    head.className = 'head';
    const en = checkbox(s.label, s.enabled, (on) => {
      world.setConfig({ sensors: { [name]: { enabled: on } } });
      box.classList.toggle('off', !on);
      for (const f of fields) f.input.disabled = !on;
    });
    const shape = document.createElement('span');
    shape.className = 'shape';
    shape.textContent = name === 'slow' ? '■ square on map' : '● circle on map';
    head.append(en.el, shape);
    box.append(head);
    const fields = SENSOR_FIELDS.map((f) => {
      const sl = slider({ ...f, value: s[f.key], onInput: (v) => world.setConfig({ sensors: { [name]: { [f.key]: v } } }) });
      sl.input.disabled = !s.enabled;
      box.append(sl.el);
      return sl;
    });
    sensors.append(box);
    syncers.push((c) => {
      const sc = c.sensors[name];
      en.input.checked = sc.enabled; box.classList.toggle('off', !sc.enabled);
      SENSOR_FIELDS.forEach((f, i) => { fields[i].set(sc[f.key]); fields[i].input.disabled = !sc.enabled; });
    });
  }

  // Tuning
  const tuning = document.createElement('div');
  tuning.className = 'group';
  tuning.innerHTML = '<h2>Tuning</h2>';
  for (const f of TUNING_FIELDS) {
    const get = (c) => f.path.reduce((o, k) => o[k], c);
    const sl = slider({ ...f, value: get(cfg), onInput: (v) => world.setConfig(patchAt(f.path, v)) });
    const note = document.createElement('p');
    note.className = 'note'; note.textContent = f.note;
    tuning.append(sl.el, note);
    syncers.push((c) => sl.set(get(c)));
  }
  document.getElementById('panel').append(tuning);

  return { sync(c) { for (const s of syncers) s(c); } };
}
