// "Live" panel: talk to a real detector instead of the simulated sensors.
// The robot side renders a camera frame each capture, runs a cheap local detector on it,
// and ships frames to a remote open-vocabulary detector on a GPU box (src/live/protocol.js).
// This file owns the panel, the camera view and the live stats; src/live/driver.js does the work.
import { FRAME, PROTOCOL } from '../live/protocol.js';

const STATS_EVERY_MS = 250;
const OFF_TARGET_M = 1; // camera view: flag the local cross when it is this far from the GPU's newest answer
const REMOTE_PORT = 8765; // the server always binds 8765 on the box; the local end of the tunnel follows the URL

const $ = (id) => document.getElementById(id);
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};

/**
 * @param {{ world, controls, url?: string, remember?: boolean, onModeChange?: (anyLive:boolean) => void }} opts
 * Returns { ready, tick, restart, inFlight, drawCamera, check, setSource, anyLive, stats, cameraCanvas, errors }.
 * `ready` resolves (never rejects) once driver.js and png.js are loaded, or failed to load.
 */
export function buildLivePanel({ world, controls, url, remember = true, onModeChange = () => {} }) {
  const root = $('live');
  root.innerHTML = `
    <h2>Live</h2>
    <p class="note">Swap a simulated sensor for a real detector. Answers come back late over the network,
      stamped with the time the frame was taken, so every strategy faces real lag.</p>
    <label class="field">
      <span class="lbl"><span>Remote server</span></span>
      <input class="line-input" id="live-url" type="url" spellcheck="false" autocomplete="off">
    </label>
    <div class="row">
      <button class="btn" id="live-check" type="button">Check</button>
      <span class="status" id="live-status" aria-live="polite">Not checked</span>
    </div>
    <div class="live-error" id="live-error" hidden>
      <p class="msg" id="live-error-msg"></p>
      <label class="field">
        <span class="lbl"><span>GPU box address</span></span>
        <input class="line-input" id="live-box" type="text" placeholder="<box>" spellcheck="false" autocomplete="off">
      </label>
      <div class="cmd-row">
        <code class="cmd" id="live-cmd"></code>
        <button class="btn" id="live-copy" type="button">Copy</button>
      </div>
      <p class="note" id="live-error-detail"></p>
    </div>
    <label class="check"><input type="checkbox" id="live-slow"> Use live remote model</label>
    <label class="check"><input type="checkbox" id="live-fast"> Use live local model</label>
    <div class="field hint-field">
      <span class="lbl"><span>Local model searches near</span></span>
      <span class="seg" id="live-hint" role="radiogroup" aria-label="Local model searches near">
        <button class="btn" type="button" role="radio" data-hint="estimate">robot's estimate</button>
        <button class="btn" type="button" role="radio" data-hint="own">its own last hit</button>
      </span>
      <p class="note">Near the estimate, a wrong hit can feed back: the estimate moves onto a dark square,
        so the next search starts there too. Near its own last hit, the robot's mistakes can't steer it,
        but nothing pulls it back if it slips.</p>
    </div>
    <p class="note" id="live-unavailable" hidden></p>

    <div class="live-body" id="live-body" hidden>
    <figure class="cam">
      <div class="cam-box">
        <canvas id="cam" width="${FRAME.width}" height="${FRAME.height}" aria-label="What the robot's camera sees, with detections"></canvas>
        <span class="cam-empty" id="cam-empty">No camera frame yet. Turn on a live model.</span>
      </div>
      <figcaption>
        <span>Cross: local model, on the robot</span>
        <span>Box + score: remote model, on the GPU</span>
        <span>"off target?": the cross is over ${OFF_TARGET_M} m from the GPU's newest box (a guess, not the truth)</span>
        <span id="cam-age"></span>
      </figcaption>
    </figure>

    <div class="live-stats" id="live-stats"></div>
    </div>
  `;

  const urlIn = $('live-url'), boxIn = $('live-box'), status = $('live-status');
  const errBox = $('live-error'), cmd = $('live-cmd'), cmdRow = errBox.querySelector('.cmd-row');
  const toggles = { slow: $('live-slow'), fast: $('live-fast') };
  const cam = $('cam'), camEmpty = $('cam-empty'), camAge = $('cam-age');

  let createLiveDriver = null, encodePng = null, driver = null;
  let lastHealth = null, checking = null;
  let camKey = '';
  const errors = [];

  // URL: explicit option, then remembered, then the config default.
  const cfgUrl = world.view().config.live?.url ?? PROTOCOL.defaultUrl;
  urlIn.value = url || (remember && store.get('laglab-live-url')) || cfgUrl;
  boxIn.value = (remember && store.get('laglab-live-box')) || '';
  const applyUrl = () => {
    const v = urlIn.value.trim() || PROTOCOL.defaultUrl;
    world.setConfig({ live: { url: v } });
    if (remember) store.set('laglab-live-url', v);
    paintCmd();
  };
  urlIn.addEventListener('change', () => { applyUrl(); lastHealth = null; status.textContent = 'Not checked'; errBox.hidden = true; });
  boxIn.addEventListener('input', () => { if (remember) store.set('laglab-live-box', boxIn.value.trim()); paintCmd(); });
  applyUrl();

  function tunnelCommand() {
    let port = REMOTE_PORT;
    try { port = Number(new URL(urlIn.value).port) || (urlIn.value.startsWith('https') ? 443 : 80); } catch {}
    return `ssh -N -L ${port}:localhost:${REMOTE_PORT} ubuntu@${boxIn.value.trim() || '<box>'}`;
  }
  function paintCmd() { cmd.textContent = tunnelCommand(); }

  $('live-copy').addEventListener('click', async () => {
    const btn = $('live-copy'), text = tunnelCommand();
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch {
      try {
        const r = document.createRange(); r.selectNodeContents(cmd);
        const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
        ok = document.execCommand('copy');
      } catch {}
    }
    btn.textContent = ok ? 'Copied' : 'Select and copy';
    setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
  });

  // The status line and the tunnel box. check() is a one-off probe; while the remote model is
  // live, followTraffic() keeps them in step with what the real requests are doing.
  let lastGood = null; // the last health answer that worked, for device/dtype
  function showConnected(h) {
    if (h?.ok && h.device) lastGood = h;
    const extra = h?.device ? h : (lastGood && lastGood.model === h?.model ? lastGood : {});
    status.textContent = ['Connected', h?.model, extra.device, extra.dtype].filter(Boolean).join(' · ');
    errBox.hidden = true;
  }
  function showDown(error) {
    const at = urlIn.value.trim();
    const answered = /^request: HTTP \d+/.test(error || '');
    status.textContent = answered ? 'Server error' : 'Not reachable';
    $('live-error-msg').textContent = answered
      ? `The server at ${at} answered, but with an error.`
      : `No server at ${at}. Start the tunnel:`;
    cmdRow.hidden = answered;
    $('live-error-detail').textContent = error ? `Details: ${error}` : '';
    paintCmd();
    errBox.hidden = false;
  }

  async function check() {
    if (!driver) return { ok: false, error: 'live driver not loaded' };
    if (checking) return checking;
    status.textContent = 'Checking…';
    checking = (async () => {
      let h;
      try { h = await driver.health(); } catch (err) { h = { ok: false, error: err?.message || String(err) }; }
      lastHealth = h;
      if (h?.ok) showConnected(h);
      else showDown(h?.error);
      checking = null;
      return h;
    })();
    return checking;
  }

  // Read the connection from real traffic: answers arriving means connected, request
  // failures with no answers in the same window means the tunnel or server is gone.
  // Other errors (a bad PNG, a mismatched id) are not about the connection and only show in the stats.
  let traffic = { drv: null, recv: 0, err: 0 };
  function followTraffic(r) {
    if (!driver || !r || world.view().config.sensors.slow?.source !== 'live') { traffic.drv = null; return; }
    const recv = r.received ?? 0, err = r.errors ?? 0;
    if (traffic.drv !== driver) { traffic = { drv: driver, recv, err }; return; }
    const dRecv = recv - traffic.recv, dErr = err - traffic.err;
    traffic.recv = recv; traffic.err = err;
    if (checking) return;
    if (dRecv > 0) {
      if (!lastHealth?.ok) {
        lastHealth = { ok: true, model: r.model ?? null };
        showConnected(lastHealth);
      }
    } else if (dErr > 0 && /^request: /.test(r.lastError || '')) {
      if (lastHealth?.ok !== false || lastHealth.error !== r.lastError) { // repaint only on a change
        lastHealth = { ok: false, error: r.lastError };
        showDown(r.lastError);
      }
    }
  }
  $('live-check').addEventListener('click', () => { check(); });

  function anyLive() {
    const s = world.view().config.sensors;
    return s.slow?.source === 'live' || s.fast?.source === 'live';
  }

  function setSource(name, on) {
    toggles[name].checked = on;
    world.setConfig({ sensors: { [name]: { source: on ? 'live' : 'sim' } } });
    controls?.setLive?.(name, on);
    $('live-body').hidden = !anyLive();
    onModeChange(anyLive());
    if (on && !lastHealth?.ok && name === 'slow') check();
    // Turning a live model off: start a fresh driver so frames already sent (or local results
    // still being held back) are dropped, instead of landing next to the simulated sensor's.
    if (!on) restart();
    else paintStats(true);
  }
  for (const name of ['slow', 'fast']) {
    toggles[name].addEventListener('change', () => setSource(name, toggles[name].checked));
  }

  // Where the local detector looks: around the active estimator's estimate, or around its own
  // last hit (config.live.localHint). Absent from the config means 'estimate'.
  const hintBtns = [...$('live-hint').querySelectorAll('button')];
  function paintHint() {
    const v = world.view().config.live?.localHint ?? 'estimate';
    for (const b of hintBtns) {
      const on = b.dataset.hint === v;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
    }
  }
  for (const b of hintBtns) {
    b.addEventListener('click', () => { world.setConfig({ live: { localHint: b.dataset.hint } }); paintHint(); });
  }
  paintHint();

  function make() {
    if (!createLiveDriver) return;
    try { driver?.stop?.(); } catch {}
    driver = createLiveDriver({ world, encodePng });
    camKey = '';
  }

  const ready = Promise.all([import('../live/driver.js'), import('../live/png.js')])
    .then(([d, p]) => {
      createLiveDriver = d.createLiveDriver;
      encodePng = p.encodePng ?? p.default;
      if (typeof createLiveDriver !== 'function') throw new Error('driver.js has no createLiveDriver export');
      if (typeof encodePng !== 'function') throw new Error('png.js has no encodePng export');
      make();
    })
    .catch((err) => {
      console.error(err);
      errors.push(`load: ${err.message}`);
      const u = $('live-unavailable');
      u.hidden = false;
      u.textContent = `Live mode is unavailable: ${err.message}`;
      for (const t of Object.values(toggles)) t.disabled = true;
      $('live-check').disabled = true;
    });

  /** Call once after every world.step(). Never throws: a driver error is counted, not fatal. */
  function tick() {
    if (!driver) return;
    try { driver.tick(); } catch (err) {
      if (errors.length < 20) { errors.push(`tick: ${err.message}`); console.error(err); }
    }
  }

  /** The world restarted (reset, seed or motion change): start a fresh driver on the new clock. */
  function restart() { make(); paintHint(); paintStats(true); }

  function inFlight() {
    if (!driver) return [];
    try { return driver.inFlight() ?? []; } catch { return []; }
  }

  // Camera view: the grayscale frame at native resolution (CSS scales it to the panel),
  // the local detection as a cross, the remote detections as boxes with scores.
  const cctx = cam.getContext('2d');
  let img = null;
  function drawCamera() {
    if (!driver) return;
    let lf;
    try { lf = driver.lastFrame(); } catch { return; }
    const fr = lf?.frame;
    if (!fr?.data) return;
    const key = `${lf.t}|${lf.remote?.tCapture ?? ''}|${lf.remote?.dets?.length ?? ''}`;
    if (key === camKey) return;
    camKey = key;
    const W = fr.width || FRAME.width, H = fr.height || FRAME.height;
    if (cam.width !== W || cam.height !== H) { cam.width = W; cam.height = H; img = null; }
    if (!img) img = cctx.createImageData(W, H);
    const src = fr.data, dst = img.data, n = W * H;
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const g = src[i];
      dst[j] = g; dst[j + 1] = g; dst[j + 2] = g; dst[j + 3] = 255;
    }
    cctx.putImageData(img, 0, 0);
    camEmpty.hidden = true;

    // Detections are in meters. A moving camera's frame (live.camera) has its own pxPerM and
    // shows only a window: the local hit is in the world, and a remote box is in the meters of
    // the older frame it was about, so both go through the world into this frame's meters.
    const ppm = fr.pxPerM ?? FRAME.pxPerM * (W / FRAME.width);
    const toThis = cameraMapper(lf);
    cctx.font = '600 22px Inter, system-ui, sans-serif'; // drawn at native size, shown at about half
    cctx.textBaseline = 'bottom';
    const dets = (lf.remote?.dets ?? []).map(toThis.remote).filter(Boolean);
    dets.slice(0, 5).forEach((d, i) => {
      const w = (d.w || 0.8) * ppm, h = (d.h || 0.8) * ppm;
      const x = d.x * ppm - w / 2, y = d.y * ppm - h / 2;
      const dash = i === 0 ? [] : [8, 6];
      outlined(() => { cctx.setLineDash(dash); cctx.strokeRect(x, y, w, h); }, i === 0 ? 3 : 2);
      cctx.setLineDash([]);
      if (d.score != null) tag(`${i === 0 ? 'GPU ' : ''}${d.score.toFixed(2)}`, x, y - 3);
    });
    const age = lf.remote ? lf.t - lf.remote.tCapture : null;
    const local = lf.local ? toThis.local(lf.local) : null;
    if (local) {
      const x = local.x * ppm, y = local.y * ppm, k = 16;
      outlined(() => { cctx.beginPath(); cctx.moveTo(x - k, y); cctx.lineTo(x + k, y); cctx.moveTo(x, y - k); cctx.lineTo(x, y + k); cctx.stroke(); }, 3);
      tag(localOffTarget(local, dets, age) ? 'local (off target?)' : 'local', x + k + 4, y + 13);
    }
    camAge.textContent = age == null ? 'No remote answer yet'
      : `Boxes are from a frame taken ${Math.round(age)} ms before this one, so they trail the ball.`;
  }
  // Fixed camera: frame meters are world meters, nothing to do. Moving camera: world ->
  // the newest frame's meters, through its estimated pose (what the robot believes).
  function cameraMapper(lf) {
    let cf = null;
    try { cf = driver.cameraFrame?.() ?? null; } catch {}
    const org = cf?.estOrigin;
    if (!org) return { local: (p) => p, remote: (d) => d };
    const h = org.heading || 0, c = Math.cos(h), s = Math.sin(h);
    const fromWorld = (p) => {
      const dx = p.x - org.x, dy = p.y - org.y;
      return { x: c * dx + s * dy, y: c * dy - s * dx };
    };
    return {
      local: (p) => ({ ...p, ...fromWorld(p) }),
      remote: (d) => {
        let w = null;
        try { w = driver.cameraToWorld?.(lf.remote.tCapture, d) ?? null; } catch {}
        return w && Number.isFinite(w.x) ? { ...d, ...fromWorld(w) } : null;
      },
    };
  }
  // A hint, not a fact: the robot never knows where the ball really is. It only knows the GPU's
  // newest answer, which is accurate but a few hundred ms old. If the local cross is more than
  // OFF_TARGET_M from that answer, the local model has probably grabbed something else (a dark
  // square). An answer older than the server's give-up age is too stale to compare against.
  function localOffTarget(local, dets, age) {
    const best = dets[0]; // best first; only it can be the remote model's pick
    if (!best || age == null || age > PROTOCOL.staleMs) return false;
    const minScore = world.view().config.live?.minScore ?? 0;
    if (best.score != null && best.score < minScore) return false; // the remote model called this a miss
    return Math.hypot(local.x - best.x, local.y - best.y) > OFF_TARGET_M;
  }
  // White line with a black edge: readable on any gray, no colour.
  function outlined(path, lw) {
    cctx.strokeStyle = '#000'; cctx.lineWidth = lw + 3; path();
    cctx.strokeStyle = '#fff'; cctx.lineWidth = lw; path();
  }
  function tag(text, x, y) {
    const w = cctx.measureText(text).width + 12;
    x = Math.max(0, Math.min(cam.width - w, x));
    y = Math.max(28, y);
    cctx.fillStyle = '#000'; cctx.fillRect(x, y - 27, w, 27);
    cctx.fillStyle = '#fff'; cctx.fillText(text, x + 6, y - 3);
  }

  // Stats, a few times per second.
  const statsEl = $('live-stats');
  const ms = (v) => (v == null || !Number.isFinite(v) ? '–' : `${Math.round(v)} ms`);
  const m = (v) => (v == null || !Number.isFinite(v) ? '–' : `${v.toFixed(2)} m`);
  const n = (v) => (v == null || !Number.isFinite(v) ? '–' : String(v));
  let statsHtmlKey = '';
  function stats() {
    if (!driver) return null;
    try { return driver.stats(); } catch { return null; }
  }
  function paintStats() {
    const s = stats();
    const r = s?.remote ?? {}, l = s?.local ?? {};
    followTraffic(s?.remote);
    const live = world.view().config.sensors;
    const rows = [
      ['Remote model', live.slow?.source === 'live' ? 'live' : 'off', true],
      ['Round trip p50 / p95', `${ms(r.rttMs?.p50)} / ${ms(r.rttMs?.p95)}`],
      ['GPU inference p50', ms(r.inferMs?.p50)],
      ['Waiting for GPU p50', ms(r.queueMs?.p50)],
      ['In flight', n(r.inFlight)],
      ['Sent / answered', `${n(r.sent)} / ${n(r.received)}`],
      ['Dropped (too many in flight)', n(r.dropped)],
      ['Misses (no ball found)', n(r.misses)],
      ['Errors', n(r.errors)],
      ['Error vs truth p50', m(r.errM?.p50)],
      ['Local model', live.fast?.source === 'live' ? 'live' : 'off', true],
      ['Frames / hits', `${n(l.frames)} / ${n(l.hits)}`],
      ['Compute p50', l.computeMs?.p50 == null ? '–' : `${l.computeMs.p50.toFixed(1)} ms`],
      ['Error vs truth p50', m(l.errM?.p50)],
      ['Outliers (over 1 m off)', n(l.outliers)],
    ];
    const lastErr = r.lastError || s?.lastError;
    const last = lastErr ? `<p class="note">Last error: ${esc(lastErr)}</p>` : '';
    const html = `<table><tbody>${rows.map(([k, v, head]) => head
      ? `<tr class="head"><th>${k}</th><th>${v}</th></tr>`
      : `<tr><td>${k}</td><td>${esc(v)}</td></tr>`).join('')}</tbody></table>${last}`;
    if (html !== statsHtmlKey) { statsEl.innerHTML = html; statsHtmlKey = html; }
  }
  paintStats();
  setInterval(paintStats, STATS_EVERY_MS);

  return {
    ready, tick, restart, inFlight, drawCamera, check, setSource, anyLive, stats, errors,
    cameraCanvas: cam,
    get driver() { return driver; },
    get health() { return lastHealth; },
    setUrl(v) { urlIn.value = v; applyUrl(); },
  };
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
