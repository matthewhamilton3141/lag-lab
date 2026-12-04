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
    authority: ['Authority', 'The copy of the world whose version of events is final. In most online shooters that is the server. In Lag Lab’s split brain it is the remote model. One surprising answer from it is ignored like any other, but if the filters ignore 3 of its answers in a row, they reset onto it: it wins by persistence.'],
    falsepositive: ['False positive', 'A detector reporting something that isn’t there, or the wrong thing, with confidence. Here: the GPU answering “the ball is here” while pointing at a pale ball.'],
    recovery: ['Recovery', 'A filter giving up its own belief and resetting onto the authority, after ignoring 3 of its readings in a row. Position from the newest reading, as sure as that reading is (5 cm for the GPU); velocity from the last two, with a large uncertainty (3 m/s), or 0 if those two imply more than the 6 m/s speed limit. Only readings the ball could have reached count toward the 3.'],
    paired: ['Paired comparison', 'Comparing two options on exactly the same data, case by case, so luck affects both equally. Here: replaying the same recording under each rule.'],
    median: ['Median', 'The middle value once sorted: half the results are below it, half above. With an even count it is the average of the two middle values (so with 2 recordings, it is just their average). Unlike the average of everything, one huge outlier can’t drag it far.'],
    killcam: ['Killcam', 'A game’s replay of the moments before you were eliminated. It is re-simulated from recorded inputs and server updates, not filmed, which only works because the game is deterministic.'],
    openloop: ['Open loop', 'Running without feedback. A replay is open loop: the recorded readings can’t react to what the replayed estimator does, even though in the live run the local detector searched near the estimate (closed loop).'],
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
    innovation: ['Innovation', 'The gap between a measurement and what the filter predicted it would be: v = reading − prediction. Small for honest readings when the prediction is right, large for mistakes.'],
    mahalanobis: ['Mahalanobis distance', 'A gap measured in units of how big a gap you should expect. In Lag Lab: d² = vᵀ S⁻¹ v, where S adds the sensor’s noise (σ²) to the filter’s own position uncertainty (P). When both directions are equally uncertain this is just |v|² / S.'],
    chi2: ['Chi-square', 'The distribution that d² follows for honest readings. In 2D, the chance that d² is above a cut-off c is e^(−c/2), so a cut-off of 9.21 lets 99% of honest readings through, as long as the prediction is right.'],
    gating: ['Gating', 'Throwing out a measurement before using it because it lands too far from the prediction to be believable (here: d² above 9.21).'],
    lockon: ['Lock-on', 'A detector that has latched onto the wrong thing (here, a dark square) and keeps reporting it, frame after frame.'],
    sshtunnel: ['SSH tunnel', 'An encrypted connection that makes a port on a far-away machine appear as a port on your own. ssh -N -L 8765:localhost:8765 user@box makes the box’s port 8765 reachable at localhost:8765.'],
    openvocab: ['Open-vocabulary detector', 'An object detector that takes a text description (“a black ball”) instead of a fixed list of trained classes, and boxes whatever in the image matches it.'],
    implausible: ['Implausible reading', 'A GPU answer the ball couldn’t have reached: further from the last accepted GPU answer than 6 m/s × the time in between, plus slack for noise. It is ignored and doesn’t count toward the 3 in a row.'],
    association: ['Data association', 'Deciding which of several candidate detections is your target. The simplest rule, nearest neighbour, takes the one closest to the prediction, which is dangerous when the prediction itself is wrong: it confirms whatever the filter already believes.'],
    faultdetect: ['Fault detection', 'Checking one sensor against an independent one to catch it failing. Here: each GPU answer is compared with the local reading from the same moment, and the local camera is muted when they disagree by more than it normally does.'],
    deadreckoning: ['Dead reckoning', 'Predicting where something is from its last known position, speed and heading. Named after ship navigation without landmarks.'],
    referencetrack: ["Reference track", "The yardstick for real video, where nobody measured the truth: the same detector run offline on every frame, with no lag, joined into one track and checked by eye. Errors on footage are distances from it."],
    leastsquares: ["Least squares", "Choosing the number that makes the sum of squared misses as small as possible. Adaptive predict uses it to pick the gain that would have best fit the recent past."],
    imm: ["IMM", "Interacting multiple models: a tracker that runs several motion models at once (say, cruising and turning) and blends them by how well each has explained the recent measurements."],
    delayhorizon: ["Delayed horizon", "Running the filter a fixed time behind now, so every reading has arrived before it is fused, in order and exactly once, then predicting forward to now. The way PX4 avoids replay."],
    px4: ["PX4", "A widely used open-source autopilot for drones. Its estimator uses a delayed horizon and fills the gap to now with the drone’s own IMU."],
    vlm: ["Vision-language model (VLM)", "A neural network that takes an image and a question in words and writes its answer as text. Asked where the target is, it writes a box as JSON."],
    oracle: ["Oracle", "A cheat used only as a yardstick: a rule that knows the true answer (here, which readings are wrong). It shows the best any real rule could do."],
    closedloop: ["Closed loop", "Running with feedback: the output steers the next input. The local detector is closed loop when it searches near the estimate, so a wrong estimate can steer it onto a decoy, and a replay can’t reproduce that."],
    specular: ["Specular highlight", "The small bright spot where light reflects straight off a glossy surface. The sim draws one on each dark ball, so a detector can tell a ball from a matte square."],
    scenerymap: ["Scenery map", "Background subtraction: a per-pixel picture of what the camera normally sees, learned from its own frames. Only pixels that differ from it can be the target, so anything that never moves is ignored. It needs a camera that stays still."],
    foreground: ["Foreground", "The pixels that differ from the learned background: things that moved or are new. Here a pixel is foreground if it is at least 45 gray levels darker than the scenery map."],
    centroid: ["Centroid", "The average position of a set of pixels: the middle of a blob. Using only the foreground pixels keeps a square that touches the ball from dragging its position."],
    gaussian: ["Gaussian", "The bell-shaped normal distribution that most noise is assumed to follow. Its spread is set by sigma, so a typical measured error tells you sigma, as long as the errors really are gaussian and not mistakes."],
    twin: ["Twin", "A decoy that looks exactly like the target and moves like one. No check on a single frame can tell them apart; only where each has been can."],
    track: ["Track", "One candidate followed from frame to frame: its position, its velocity and its recent path. The identity rule keeps a track for every candidate and votes on which one is the target."],
    halflife: ["Half-life", "How long it takes something that fades to fall to half. With a 30 s half-life a vote counts half after 30 s and a quarter after 60 s, so old evidence fades but isn’t thrown away at once."],
    api: ["API", "Application programming interface: the few functions a piece of code offers to the outside. The lag layer’s is push() a reading, candidates() for a fast frame, and estimate() for the target now."],
    worldframe: ["World frame", "Coordinates fixed to the floor, in meters, as opposed to pixels in a camera image. A thing that stands still keeps the same world position however the camera moves."],
    registration: ["Registration", "Sliding (and turning) a camera frame over a map until the two line up best. The shift that fits tells you where the camera really was, which corrects drifting odometry."],
    randomwalk: ["Random walk", "An error that adds a small random step every time, so it never averages out and grows the further you go. Odometry drift is one."],
    bias: ["Bias", "A steady error that is always in the same direction. A gyro with a 0.57°/s bias thinks it is turning slowly even when it is still."],
    coasting: ["Coasting", "Carrying on with the motion model when no readings arrive. Done for too long, the estimate flies off at its last velocity, so Lag Lab can stop it after 1 s (maxCoastMs)."],
    groundtruth: ["Ground truth", "The real answer, known from outside the system being tested. The sim knows where the ball truly is; a robot running live does not, so its checks have to work without it."],
    sidebias: ["Side bias", "A model’s habit of preferring one side of the picture regardless of what is there. Asked for “the black ball” between two near-identical balls, Qwen2.5-VL-3B took the right-hand one 75% of the time."],
    mirrortest: ["Mirror test", "Asking the slow sensor about a picture and its left-right mirror image, and checking whether it picks the same object both times. One that picks by appearance does; one that picks by position picks the other object."],
    mirrorconsistency: ["Consistency (mirror)", "How often consecutive answers from opposite views picked the same ball, scored as (agree + 1) / (tests + 3). It starts at 1/3, and identity is trusted only at 0.65 or more."],
    decisiveness: ["Decisiveness", "The share of contested identity votes that go to the track already in the lead. Identity is trusted only above 70%, which catches a sensor that flips back and forth."],
    positionconsistency: ["Position consistency", "The LLM-judge version of the mirror test: show two answers in both orders and check that the judge prefers the same one. How often it doesn’t is called the conflict rate."],
    fliptta: ["Flip test-time augmentation", "Running a vision model on an image and on its flipped copy and comparing the two outputs, mapped back. Disagreement is a sign the model is unsure or relying on position."],
    swaptwin: ["Swap", "A look-alike that rides on top of the target for a moment and then leaves along the target’s own path. While they overlap, a detector sees one blob; when they part, it has to guess which one to follow."],
    halo: ["Halo twin", "The live twin drawn with a white band just outside the ball. Its dark disc is the target’s own, so a dark-blob detector can’t tell them apart, but a VLM looking for the white rim can."],
    heldout: ["Held-out seeds", "Runs kept aside while choosing settings and used only to test them afterwards. A setting that only looks good on the runs it was tuned on was fitted to their noise."],
    auroc: ["AUROC", "Area under the ROC curve: the chance that a randomly chosen right answer gets a higher score than a randomly chosen wrong one. 1.0 separates them perfectly; 0.5 is a coin flip."],
    selfconsistency: ["Self-consistency", "Asking a model the same question several times with some randomness and trusting the answer most of them agree on. It costs one full answer per sample."],
    presencecheck: ["Presence check", "Asking the VLM a yes/no question, “Is there … in the image?”, before trusting its box. Grounding almost always draws a box somewhere; the yes/no answer can say “not here”."],
    safetybias: ["Safety-biased authority", "A rule for disagreeing sensors where the costly mistake decides: an obstacle anyone reports is believed until a newer measurement from a sensor that could have seen it says it is gone."],
    falsestop: ["False stop", "The robot halting when nothing real is in its way: a ghost detection, or an old report of something that already left."],
    covariance: ["Covariance", "How unsure a reading is in each direction, and how those directions go together. A 3D camera reading is a stretched blob: sure across the line of sight, unsure along it. The Kalman filter weighs each direction by it."],
    restitution: ["Restitution", "How much of its speed a ball keeps when it bounces. 0.6 means it leaves the floor at 60% of the speed it hit it with."],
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
