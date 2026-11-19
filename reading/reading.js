// Classic script (works from file:// too): theme toggle, glossary tooltips, glossary list,
// and the "results need the server" fallback timer. results.js (a module) fills the results.
(function () {
  'use strict';
  var root = document.documentElement;

  // ---- Theme: same key as the playground, so the choice carries over --------------------
  var mq = window.matchMedia('(prefers-color-scheme: dark)');
  var forced = new URLSearchParams(location.search).get('theme');
  var saved = null;
  try { saved = localStorage.getItem('laglab-theme'); } catch (e) {}
  if (forced === 'light' || forced === 'dark') root.dataset.theme = forced;
  else if (saved === 'light' || saved === 'dark') root.dataset.theme = saved;
  function effective() { return root.dataset.theme || (mq.matches ? 'dark' : 'light'); }
  function label() {
    var b = document.getElementById('theme');
    if (b) b.textContent = effective() === 'dark' ? 'Light' : 'Dark';
  }
  document.addEventListener('DOMContentLoaded', function () {
    label();
    var b = document.getElementById('theme');
    if (b) b.addEventListener('click', function () {
      root.dataset.theme = effective() === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem('laglab-theme', root.dataset.theme); } catch (e) {}
      label();
      document.dispatchEvent(new CustomEvent('laglab-theme'));
    });
  });
  mq.addEventListener && mq.addEventListener('change', label);

  // ---- Glossary -------------------------------------------------------------------------
  var G = {
    latency: ['Latency', 'How long between something happening and you finding out. A camera result with 220 ms latency describes the world as it was 0.22 s ago.'],
    jitter: ['Jitter', 'How much the latency changes from one message to the next. 220 ms with 90 ms of jitter means some results take about 130 ms and some about 310 ms.'],
    timestamp: ['Timestamp', 'A time attached to a piece of data. The one that matters here is tCapture, when the photo was taken, not when the result arrived.'],
    state: ['State', 'The numbers that fully describe something right now. For the target: its position (x, y) and velocity (vx, vy).'],
    estimate: ['Estimate', 'Your best guess of the state, built from imperfect measurements. It is never exactly the truth.'],
    measurement: ['Measurement', 'One reading from a sensor. Here: a detected (x, y) of the target, the time the photo was taken, and the time the result arrived.'],
    noise: ['Noise', 'Random error in a measurement. A sensor with 0.30 m of noise is typically off by about 0.3 m in each direction.'],
    sigma: ['Sigma (σ)', 'Standard deviation: the usual size of the noise. About two thirds of errors are smaller than 1σ and about 95% are smaller than 2σ.'],
    fusion: ['Sensor fusion', 'Combining several sensors into one estimate, trusting each one according to how accurate it is.'],
    kalman: ['Kalman filter', 'A predict-then-correct loop. Predict where the thing is now from a motion model; when a measurement arrives, move the guess toward it by an amount set by how unsure the guess is versus how noisy the sensor is.'],
    covariance: ['Covariance', 'The Kalman filter’s record of how unsure it is (about position, velocity, and how they relate). It grows while predicting and shrinks after each measurement.'],
    gain: ['Gain', 'In a filter, the fraction of the gap between your guess and the measurement that you accept. 0 ignores the measurement; 1 jumps straight to it.'],
    model: ['Motion model', 'A rule for how the thing moves between measurements. Here: constant velocity, so position += velocity × elapsed time.'],
    tick: ['Tick', 'One fixed step of the simulation. Lag Lab advances in 10 ms ticks, 100 per simulated second.'],
    rmse: ['RMSE', 'Root mean square error: square every error, average them, take the square root. Large errors count extra. Reported in meters.'],
    p95: ['95th percentile', '95% of the time the error was smaller than this. It shows the bad moments that an average hides.'],
    authority: ['Authority', 'The copy of the world whose version of events is final. In most online shooters that is the server.'],
    ping: ['Ping', 'Round-trip time: how long a message takes to reach the server and for the answer to come back.'],
    snapshot: ['Snapshot', 'A saved copy of the full state at one moment. Games send them over the network; Lag Lab keeps them in a history buffer.'],
    outoforder: ['Out of order', 'A message captured later arrives earlier, because each message waited a different amount of time.'],
    deterministic: ['Deterministic', 'Same inputs, same outputs, every run. With a fixed seed, Lag Lab produces the identical world each time.'],
    seed: ['Seed', 'The starting number for the random number generator. Same seed: same noise, same latencies, same target path.'],
    interpolation: ['Interpolation', 'Estimating a value between two known samples. Halfway in time between 1.0 m and 2.0 m is 1.5 m.'],
    extrapolation: ['Extrapolation', 'Estimating a value beyond your newest sample by continuing its trend. Works until the trend changes.'],
    history: ['History buffer', 'A rolling list of recent states and measurements, kept so you can go back to an earlier moment and redo the work from there.'],
    odometry: ['Odometry', 'Estimating your own motion from wheel rotations or an IMU. Fast and immediate, but it drifts over time.'],
    imu: ['IMU', 'Inertial measurement unit: an accelerometer plus a gyroscope. Reports motion hundreds of times a second with almost no delay.'],
    ego: ['Ego pose', 'The robot’s own position and heading, as opposed to the positions of other things it is watching.'],
    oosm: ['OOSM', 'Out-of-sequence measurement: one that arrives after newer measurements were already processed. A named problem in the tracking literature.'],
    vio: ['VIO', 'Visual-inertial odometry: estimating your own motion by fusing camera images with an IMU.'],
    deadreckoning: ['Dead reckoning', 'Predicting where something is from its last known position, speed and heading. Named after ship navigation without landmarks.'],
  };

  document.addEventListener('DOMContentLoaded', function () {
    var tip = document.createElement('div');
    tip.id = 'tip';
    tip.setAttribute('role', 'tooltip');
    document.body.appendChild(tip);
    var current = null;

    function show(el) {
      var g = G[el.dataset.term];
      if (!g) return;
      current = el;
      tip.innerHTML = '<b></b><span></span>';
      tip.firstChild.textContent = g[0];
      tip.lastChild.textContent = g[1];
      tip.classList.add('on');
      var r = el.getBoundingClientRect();
      var w = tip.offsetWidth, h = tip.offsetHeight;
      var left = Math.max(12, Math.min(window.innerWidth - w - 12, r.left + r.width / 2 - w / 2));
      var top = r.bottom + 8;
      if (top + h > window.innerHeight - 8) top = r.top - h - 8;
      tip.style.left = left + 'px';
      tip.style.top = top + 'px';
    }
    function hide() { current = null; tip.classList.remove('on'); }

    document.querySelectorAll('.term').forEach(function (el) {
      if (!G[el.dataset.term]) { console.warn('glossary: missing', el.dataset.term); return; }
      el.tabIndex = 0;
      el.setAttribute('aria-describedby', 'tip');
      el.addEventListener('mouseenter', function () { show(el); });
      el.addEventListener('mouseleave', hide);
      el.addEventListener('focus', function () { show(el); });
      el.addEventListener('blur', hide);
      el.addEventListener('click', function (e) { e.stopPropagation(); current === el ? hide() : show(el); });
    });
    document.addEventListener('click', hide);
    window.addEventListener('scroll', hide, { passive: true });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') hide(); });

    // Glossary list at the end, generated from the same definitions.
    var dl = document.getElementById('glossary-list');
    if (dl) {
      Object.keys(G).map(function (k) { return G[k]; })
        .sort(function (a, b) { return a[0].localeCompare(b[0]); })
        .forEach(function (g) {
          var dt = document.createElement('dt'); dt.textContent = g[0];
          var dd = document.createElement('dd'); dd.textContent = g[1];
          dl.appendChild(dt); dl.appendChild(dd);
        });
    }

    // Results fallback: the module script can't load from file://, and might fail to import.
    var status = document.getElementById('results-status');
    if (status && !window.__laglabResults) {
      status.textContent = 'Computing… (running the sim in your browser)';
      setTimeout(function () {
        if (!window.__laglabResults) {
          status.innerHTML = 'The live results need the local server. In the project folder run <code>npm start</code>, then open <a href="http://localhost:5190/reading.html">localhost:5190/reading.html</a> and refresh.';
        }
      }, 9000);
    }
  });
})();
