// Builds the control panel and binds every input to world.setConfig.
import { ESTIMATORS, DEFAULTS } from '../contracts.js';
import { swatch } from './style.js';
import { WIDE_CAMERA3D, SIDE_CAMERA3D } from '../live/pixels3d.js';
import { CAMERA3D_DEFAULTS } from '../live/camera3d.js';
import { PERCEPTION_SWITCHES, perceptionState, perceptionPatch, normalizePerception, perceptionAvailability } from './perception.js';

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

// Outlier gate choices for estimators.gateChi2 (chi-square cut-offs for a 2D position).
// The % is how many honest readings pass; the rest of the time a reading that far off is a mistake.
const GATE_OPTIONS = [
  [0, 'Off'],
  [6, '6 (95%)'],
  [9.21, '9.21 (99%, default)'],
  [13.8, '13.8 (99.9%)'],
];

// How the filters treat the authority sensor (estimators.authority, the remote model by default).
// authorityRecover = how many of its readings in a row must be ignored by the gate before the
// filter gives up on its own guess and jumps to the authority. 0 = the authority is never ignored.
const TRUST_OPTIONS = [
  [3, 'after 3 in a row (default)'],
  [0, 'always'],
  [5, 'after 5 in a row'],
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
 * Returns { sync(config) } to push config values back into the inputs (after reset/seed), and
 * setLive(name, on), which greys out the sliders a live sensor ignores (only Rate still applies).
 * onRestart() fires when a control restarts the world (a motion change).
 */
export function buildControls({ world, getConfig, onActive, onCompare, onRestart = () => {} }) {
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
  motion.addEventListener('change', () => {
    // The thrown ball falls at up to ~9 m/s: lift the 2D world's 6 m/s speed limit for it.
    const was = getConfig().target.motion;
    const lim = motion.value === 'throw' ? { estimators: { maxSpeedMps: 12 } } : was === 'throw' ? { estimators: { maxSpeedMps: DEFAULTS.estimators.maxSpeedMps } } : {};
    world.setConfig({ target: { motion: motion.value }, ...lim });
    applyMotion(motion.value); onRestart();
  });

  // 2D or 3D (config.world.dims). 3D-only parts: the thrown ball, the gravity switch.
  const dims = document.getElementById('dims');
  const gravityRow = document.getElementById('gravity-row');
  const gravity = document.getElementById('gravity');
  const throwOpt = motion.querySelector('option[value="throw"]');
  const FLOOR = { z: 0.11, restitution: 0.6, roll: 0.85 };
  const pixelsRow = document.getElementById('pixels-row');
  const pixels = document.getElementById('pixels3d');
  const stereoRow = document.getElementById('stereo-row');
  const stereo = document.getElementById('stereo3d');
  const twinRow = document.getElementById('twin-row');
  const twin = document.getElementById('twin3d');
  const applyDims = (d) => {
    dims.value = String(d);
    gravityRow.hidden = d !== 3;
    pixelsRow.hidden = d !== 3;
    stereoRow.hidden = d !== 3 || !pixels.checked;
    document.getElementById('dims-note').hidden = d !== 3;
    throwOpt.disabled = d !== 3;
    const liveGroup = document.getElementById('live');
    if (liveGroup) liveGroup.hidden = d === 3;
  };
  applyDims(cfg.world.dims);
  gravity.checked = cfg.estimators.gravity > 0;
  dims.addEventListener('change', () => {
    const d = Number(dims.value);
    const p = { world: { dims: d } };
    if (d !== 3 && pixels.checked) { pixels.checked = false; stereo.checked = false; twin.checked = false; Object.assign(p, pixelsPatch(false)); liveSetters.fast?.(false); }
    if (d !== 3 && getConfig().target.motion === 'throw') {
      Object.assign(p, { target: { motion: 'wander' }, estimators: { maxSpeedMps: DEFAULTS.estimators.maxSpeedMps } });
      motion.value = 'wander'; applyMotion('wander');
    }
    world.setConfig(p);
    applyDims(d); onRestart();
  });
  gravity.addEventListener('change', () => {
    // A filter reads gravity when it starts, so start the run again with it.
    world.setConfig({ estimators: gravity.checked ? { gravity: 9.81, floor: FLOOR } : { gravity: 0, floor: null } });
    world.reset();
    onRestart();
  });
  // Real pixels (3D only): the local sensor becomes the rendered camera + blob detector
  // (src/live/pixels3d.js, driven from main.js), mounted high and wide so it sees the room.
  // A second camera (world.camera3d2): the two readings are fused where their lines of sight meet.
  // A look-alike (world.decoy3d) rides in front of the target on camera 1's line of sight now and then.
  const pixelsPatch = (on, two = false, look = false) => ({
    world: {
      camera3d: on ? WIDE_CAMERA3D : { ...DEFAULTS.world.camera3d, lookAt: CAMERA3D_DEFAULTS.lookAt, hfovDeg: CAMERA3D_DEFAULTS.hfovDeg },
      camera3d2: on && two ? SIDE_CAMERA3D : null,
      decoy3d: on && look ? {} : null,
    },
    sensors: { fast: { source: on ? 'live' : 'sim' } },
  });
  pixels.checked = cfg.world.dims === 3 && cfg.sensors.fast?.source === 'live';
  stereo.checked = pixels.checked && Boolean(cfg.world.camera3d2);
  twin.checked = pixels.checked && Boolean(cfg.world.decoy3d);
  stereoRow.hidden = twinRow.hidden = !pixels.checked;
  pixels.addEventListener('change', () => {
    if (!pixels.checked) stereo.checked = twin.checked = false;
    stereoRow.hidden = twinRow.hidden = !pixels.checked;
    world.setConfig(pixelsPatch(pixels.checked, stereo.checked, twin.checked));
    liveSetters.fast?.(pixels.checked);
    onRestart();
  });
  for (const el of [stereo, twin]) el.addEventListener('change', () => { world.setConfig(pixelsPatch(true, stereo.checked, twin.checked)); onRestart(); });
  syncers.push((c) => {
    applyDims(c.world.dims); gravity.checked = c.estimators.gravity > 0;
    pixels.checked = c.world.dims === 3 && c.sensors.fast?.source === 'live';
    stereo.checked = pixels.checked && Boolean(c.world.camera3d2);
    twin.checked = pixels.checked && Boolean(c.world.decoy3d);
    stereoRow.hidden = twinRow.hidden = c.world.dims !== 3 || !pixels.checked;
  });
  const speed = slider({
    label: 'Speed', min: 0.5, max: 6, step: 0.1, value: cfg.target.speed, fmt: (v) => `${v.toFixed(1)} m/s`,
    onInput: (v) => world.setConfig({ target: { speed: v } }),
  });
  document.getElementById('target-group').append(speed.el);
  syncers.push((c) => { motion.value = c.target.motion; applyMotion(c.target.motion); speed.set(c.target.speed); });

  // Sensors
  const sensors = document.getElementById('sensors');
  sensors.innerHTML = '<h2>Sensors</h2>';
  const liveSetters = {};
  for (const [name, s] of Object.entries(cfg.sensors)) {
    const box = document.createElement('div');
    box.className = 'sensor' + (s.enabled ? '' : ' off');
    const head = document.createElement('div');
    head.className = 'head';
    const en = checkbox(s.label, s.enabled, (on) => {
      world.setConfig({ sensors: { [name]: { enabled: on } } });
      box.classList.toggle('off', !on);
      paintDisabled(on);
    });
    const shape = document.createElement('span');
    shape.className = 'shape';
    const shapeText = name === 'slow' ? '■ square on map' : '● circle on map';
    shape.textContent = shapeText;
    head.append(en.el, shape);
    box.append(head);
    const fields = SENSOR_FIELDS.map((f) => {
      const sl = slider({ ...f, value: s[f.key], onInput: (v) => world.setConfig({ sensors: { [name]: { [f.key]: v } } }) });
      sl.input.disabled = !s.enabled;
      box.append(sl.el);
      return sl;
    });
    const liveNote = document.createElement('p');
    liveNote.className = 'note'; liveNote.hidden = true;
    // A live remote model only uses Rate (its delay is the real network + GPU). A live local model
    // also keeps Latency: the driver adds it on top of the real compute time, as a stand-in for the
    // camera and bus delay on a real robot.
    // In 3D, a "live" local sensor is the pixel camera (src/live/pixels3d.js): its noise and misses
    // come from the picture, but its delay is still the sim's, so Jitter applies too.
    let liveKeys = [];
    const pixelMode = () => name === 'fast' && getConfig().world.dims === 3;
    const setLiveText = () => {
      liveKeys = pixelMode() ? ['rateHz', 'latencyMs', 'jitterMs'] : name === 'fast' ? ['rateHz', 'latencyMs'] : ['rateHz'];
      liveNote.textContent = pixelMode()
        ? 'Real pixels: each frame is rendered and the detector finds the ball in it, so noise and misses are real. Rate, Latency and Jitter still apply.'
        : name === 'fast'
          ? 'Live: the detector really runs on each frame. Rate and Latency (added to its real compute time) still apply.'
          : 'Live: delay, noise and misses are real now. Only Rate applies.';
    };
    setLiveText();
    box.append(liveNote);
    const isLive = () => box.classList.contains('live');
    const paintDisabled = (enabled) => SENSOR_FIELDS.forEach((f, i) => {
      const simOnly = isLive() && !liveKeys.includes(f.key);
      fields[i].input.disabled = !enabled || simOnly;
      fields[i].el.classList.toggle('sim-only', simOnly);
    });
    liveSetters[name] = (on) => {
      setLiveText();
      box.classList.toggle('live', on);
      liveNote.hidden = !on;
      shape.textContent = on ? `${shapeText} · ${pixelMode() ? 'pixels' : 'live'}` : shapeText;
      paintDisabled(en.input.checked);
    };
    sensors.append(box);
    if (cfg.sensors[name]?.source === 'live') liveSetters[name](true);
    syncers.push((c) => {
      const sc = c.sensors[name];
      en.input.checked = sc.enabled; box.classList.toggle('off', !sc.enabled);
      SENSOR_FIELDS.forEach((f, i) => fields[i].set(sc[f.key]));
      liveSetters[name](sc.source === 'live');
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

  // Outlier gate. The Kalman filters know how far off a reading is likely to be (its noise plus
  // their own uncertainty). gateChi2 is a cut-off on "how surprising is this reading": a reading
  // past it is ignored. The % is how many honest readings still get through.
  const gate = document.createElement('label');
  gate.className = 'field';
  gate.innerHTML = '<span class="lbl"><span>Outlier gate</span></span>';
  const gateSel = document.createElement('select');
  gateSel.id = 'gate';
  for (const [v, text] of GATE_OPTIONS) gateSel.add(new Option(text, String(v)));
  const setGate = (v) => {
    const key = String(v ?? 0);
    if (![...gateSel.options].some((o) => o.value === key)) gateSel.add(new Option(key, key)); // a value set elsewhere
    gateSel.value = key;
  };
  setGate(cfg.estimators.gateChi2);
  gateSel.addEventListener('change', () => world.setConfig({ estimators: { gateChi2: Number(gateSel.value) } }));
  gate.append(gateSel);
  const gateNote = document.createElement('p');
  gateNote.className = 'note';
  gateNote.textContent = 'The two Kalman filters ignore a reading that lands too far from where they expect the target (the % is how many honest readings still get through).';
  tuning.append(gate, gateNote);
  syncers.push((c) => setGate(c.estimators.gateChi2));

  // Trust the remote model. The remote model is the "authority": the sensor the filters believe
  // over their own guess, but only when it keeps saying the same thing. A single far-off answer
  // is ignored like any other outlier; N ignored answers in a row and the filter resets onto it.
  const trust = document.createElement('label');
  trust.className = 'field';
  trust.innerHTML = '<span class="lbl"><span>Trust the remote model</span></span>';
  const trustSel = document.createElement('select');
  trustSel.id = 'trust';
  for (const [v, text] of TRUST_OPTIONS) trustSel.add(new Option(text, String(v)));
  const setTrust = (v) => {
    const key = String(v ?? 0);
    if (![...trustSel.options].some((o) => o.value === key)) trustSel.add(new Option(`after ${key} in a row`, key));
    trustSel.value = key;
  };
  setTrust(cfg.estimators.authorityRecover);
  trustSel.addEventListener('change', () => {
    world.setConfig({ estimators: { authorityRecover: Number(trustSel.value) } });
    paintTrust(getConfig());
  });
  trust.append(trustSel);
  const trustNote = document.createElement('p');
  trustNote.className = 'note';
  const paintTrust = (c) => {
    const auth = c.estimators.authority;
    const n = c.estimators.authorityRecover ?? 0;
    trustSel.disabled = !auth;
    if (!auth) trustNote.textContent = 'No sensor is the authority right now, so every reading can be ignored.';
    else if (n === 0) trustNote.textContent = 'Every remote answer is used, even a wrong one. One wrong GPU answer can throw the robot off.';
    else trustNote.textContent = `One wrong GPU answer gets ignored; ${n === 3 ? 'three' : n === 5 ? 'five' : n} in a row win, so a robot that drifted onto a decoy gets pulled back.`;
  };
  paintTrust(cfg);
  tuning.append(trust, trustNote);
  syncers.push((c) => { setTrust(c.estimators.authorityRecover); paintTrust(c); });

  // Perception checks (config.live.*, opt-in, all off by default). They change how the live
  // models read a frame, so they only do anything while a live model runs (src/live/driver.js);
  // each one is greyed out, with the reason, until the model it needs is live.
  const live = { fast: cfg.sensors.fast?.source === 'live', slow: cfg.sensors.slow?.source === 'live' };
  let pstate = normalizePerception(perceptionState(cfg.live));
  const percLbl = document.createElement('div');
  percLbl.className = 'field';
  percLbl.innerHTML = '<span class="lbl"><span>Perception checks</span></span>';
  const percNote = document.createElement('p');
  percNote.className = 'note';
  percNote.textContent = 'Opt-in checks on what the live models see. They do nothing on simulated sensors.';
  tuning.append(percLbl, percNote);
  const percRows = PERCEPTION_SWITCHES.map((sw) => {
    const cb = checkbox(sw.label, pstate[sw.id], (on) => {
      pstate = normalizePerception({ ...pstate, [sw.id]: on });
      applyPerception();
      // A new moving camera starts its odometry from scratch: start a fresh live driver.
      if (sw.id === 'camera') onRestart();
    });
    cb.input.id = `perc-${sw.id}`;
    cb.el.classList.add('perc');
    if (sw.requires) cb.el.classList.add('sub');
    const note = document.createElement('p');
    note.className = 'note perc-note';
    tuning.append(cb.el, note);
    return { sw, cb, note };
  });
  const percPatch = () => perceptionPatch(pstate, { remoteLive: live.slow });
  function paintPerception() {
    for (const { sw, cb, note } of percRows) {
      const a = perceptionAvailability(sw.id, pstate, { fastLive: live.fast, slowLive: live.slow });
      cb.input.checked = pstate[sw.id];
      cb.input.disabled = !a.enabled;
      cb.el.classList.toggle('off', !a.enabled);
      note.textContent = a.enabled ? sw.note : `${sw.note} ${a.why}`;
    }
  }
  function applyPerception() {
    world.setConfig(percPatch());
    paintPerception();
  }
  paintPerception();
  syncers.push((c) => {
    // Keep the switches as they are if the config still says what they wrote (a reset keeps
    // live.*); adopt the config if something else changed it.
    const mine = percPatch().live, l = c.live ?? {};
    const same = Object.keys(mine).every((k) => JSON.stringify(mine[k] ?? null) === JSON.stringify(l[k] ?? null)
      || (!mine[k] && !l[k]));
    if (!same) pstate = normalizePerception(perceptionState(l));
    paintPerception();
  });

  document.getElementById('panel').append(tuning);

  return {
    sync(c) { for (const s of syncers) s(c); },
    setLive(name, on) {
      liveSetters[name]?.(on);
      if (!(name in live) || live[name] === on) return;
      live[name] = on;
      // The mirror test only goes into the config while the remote model is live.
      applyPerception();
    },
  };
}
