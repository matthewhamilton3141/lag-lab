// Regenerates the inline SVG diagrams in reading.html.
// Each diagram lives between <!--svg:NAME--> and <!--/svg:NAME--> markers; re-running is idempotent.
// Usage: node reading/build-diagrams.mjs
import { readFile, writeFile } from 'node:fs/promises';

const file = new URL('../reading.html', import.meta.url);

// Shared helpers -------------------------------------------------------------
const svg = (w, h, label, body) =>
  `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${label}">${body}</svg>`;
const line = (x1, y1, x2, y2, cls = 'ln', extra = '') =>
  `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" class="${cls}"${extra}/>`;
const arrow = (x1, y1, x2, y2, cls = 'ln') => line(x1, y1, x2, y2, cls, ' marker-end="url(#ah)"');
const path = (d, cls = 'ln', marker = false) => `<path d="${d}" class="${cls}"${marker ? ' marker-end="url(#ah)"' : ''}/>`;
const dot = (x, y, r = 4.5) => `<circle cx="${x}" cy="${y}" r="${r}" class="fill"/>`;
const ring = (x, y, r = 5.5) => `<circle cx="${x}" cy="${y}" r="${r}" class="hollow"/>`;
const text = (x, y, s, anchor = 'start', cls = '') =>
  `<text x="${x}" y="${y}" text-anchor="${anchor}"${cls ? ` class="${cls}"` : ''}>${s}</text>`;
const rect = (x, y, w, h, cls = 'box') => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="4" class="${cls}"/>`;
const lane = (y, label, x0 = 120, x1 = 660) => line(x0, y, x1, y, 'mu') + text(20, y + 4, label, 'start', 'm');

const D = {};

// 1. Playground sketch ---------------------------------------------------------
{
  const trail = [[70, 240], [130, 210], [190, 196], [250, 204], [310, 210], [370, 184], [430, 146], [490, 112], [540, 96]];
  D.playground = svg(640, 300, 'Sketch of the playground: the target, its trail, measurements in flight, the estimate and the robot',
    rect(20, 20, 600, 260, 'mu') +
    `<polyline points="${trail.map((p) => p.join(',')).join(' ')}" class="mu dot"/>` +
    // arrived fast results (small, scattered by noise)
    [[244, 198], [316, 216], [500, 120], [526, 90]].map(([x, y]) => dot(x, y, 3)).join('') +
    // slow results still in flight, at the place the target WAS when the photo was taken
    ring(372, 188, 7) + ring(431, 150, 7) +
    // target, estimate, robot
    dot(540, 96, 7) + `<circle cx="534" cy="102" r="13" class="ln"/>` +
    rect(392, 222, 18, 18, 'fillbox') + arrow(410, 222, 500, 132) +
    // labels
    text(560, 92, 'target') +
    line(524, 92, 484, 66, 'mu') + text(480, 64, 'estimate', 'end') +
    line(366, 182, 324, 150, 'mu') + text(320, 148, 'remote results still in flight', 'end') +
    text(401, 262, 'robot', 'middle') +
    text(40, 268, 'dotted: where the target really went', 'start', 'm s'));
}

// 2. Everyone sees the past ------------------------------------------------------
D.past = svg(680, 175, 'Timeline: player B moves, the server hears it 50 ms later, player A sees it 100 ms later',
  lane(40, 'Player B') + lane(88, 'Server') + lane(136, 'Player A') +
  dot(150, 40) + arrow(150, 40, 296, 86) + dot(300, 88) + arrow(300, 88, 446, 134) + dot(450, 136) +
  text(160, 28, 'B steps left') + text(310, 78, 'server hears it') + text(460, 126, 'A finally sees it') +
  text(150, 164, 't = 0', 'middle', 'm s') + text(300, 164, '50 ms', 'middle', 'm s') + text(450, 164, '100 ms', 'middle', 'm s'));

// 3. Client-side prediction ------------------------------------------------------
D.prediction = svg(680, 150, 'Timeline: the client shows its own move immediately; the server confirms it a round trip later',
  lane(40, 'You') + lane(112, 'Server') +
  dot(150, 40) + arrow(150, 40, 296, 110) + dot(300, 112) + path('M300,112 L446,42', 'mu dash', true) + ring(450, 40) +
  text(160, 28, 'press move: shown right away') + text(310, 132, 'server applies it') +
  text(460, 64, 'without prediction, shown here') + text(150, 64, 't = 0', 'middle', 'm s') + text(450, 28, '100 ms', 'middle', 'm s'));

// 4. Reconciliation --------------------------------------------------------------
D.reconcile = svg(680, 205, 'Timeline: the server confirms the state after input 2; the client snaps to it and replays inputs 3 and 4',
  lane(60, 'You') + lane(160, 'Server') +
  [130, 210, 290, 370].map((x, i) => dot(x, 60, 4) + text(x, 100, `i${i + 1}`, 'middle', 's')).join('') +
  dot(300, 160) + text(300, 186, 'server applies i1, i2', 'middle') +
  arrow(300, 160, 446, 63, 'mu') + text(440, 124, "server's answer: state after i2") +
  path('M450,56 C 400,8 262,8 214,54', 'ln', true) + text(332, 18, '1. snap back to the state after i2', 'middle') +
  path('M214,66 Q 252,96 287,68', 'ln', true) + path('M294,66 Q 332,96 367,68', 'ln', true) +
  text(232, 128, '2. replay i3, i4 on top', 'middle'));

// 5. Interpolation ---------------------------------------------------------------
D.interp = svg(680, 125, 'Timeline: snapshots arrive every 50 ms; other players are drawn 100 ms in the past, between two real snapshots',
  lane(60, 'Snapshots') +
  [150, 270, 390, 510].map((x) => dot(x, 60, 4)).join('') +
  [[150, '0'], [270, '50'], [390, '100'], [510, '150 ms']].map(([x, s]) => text(x, 84, s, 'middle', 'm s')).join('') +
  ring(270, 60, 9) + ring(390, 60, 9) + text(330, 36, 'blend between these two', 'middle') +
  line(534, 28, 534, 92, 'ln dash') + text(534, 20, 'now', 'middle') +
  line(294, 44, 294, 76, 'ln thick') + text(294, 112, 'drawn here: now − 100 ms', 'middle'));

// 6. Dead reckoning --------------------------------------------------------------
D.dr = svg(680, 175, 'Dead reckoning: a straight-line prediction from the last update drifts away when the object turns',
  path('M150,130 Q 330,60 470,120', 'ln') + dot(150, 130) +
  arrow(150, 130, 226, 109, 'ln thick') + line(232, 107, 470, 40, 'ln dash') + ring(470, 40) + dot(470, 120) +
  line(470, 50, 470, 110, 'mu dot') +
  text(150, 156, 'last update', 'middle') + text(482, 44, 'predicted') + text(482, 124, 'actual: it turned') +
  text(482, 84, 'gap = error', 'start', 'm'));

// 7. Lag compensation ------------------------------------------------------------
D.lagcomp = svg(680, 195, 'Lag compensation: the server keeps a history; when a shot arrives it rewinds to what the shooter saw',
  lane(45, 'Shooter') + lane(125, 'Server') +
  [150, 210, 270, 330, 390].map((x) => rect(x - 5, 120, 10, 10, 'mubox')).join('') +
  text(150, 106, 'history: everyone’s positions, every tick', 'start', 'm s') +
  dot(230, 45) + text(230, 30, 'fires at what they see (t = 100)', 'middle') +
  arrow(230, 45, 446, 123) + dot(450, 125) + text(462, 150, 'shot arrives (t = 200)') +
  path('M450,131 C 410,168 312,168 274,133', 'ln', true) +
  text(362, 186, 'rewind to t = 100, check the hit there, restore', 'middle'));

// 8. Rollback --------------------------------------------------------------------
{
  const fx = (i) => 120 + (i - 1) * 80;
  const frame = (i, y, cls) => rect(fx(i), y, 64, 34, cls) + text(fx(i) + 32, y + 22, String(i), 'middle');
  D.rollback = svg(680, 180, 'Rollback: frames 3 to 5 ran on a guessed input; when the real input for frame 3 arrives, frames 3 to 5 are re-simulated',
    text(20, 52, 'First pass', 'start', 'm') + text(20, 127, 'Rollback', 'start', 'm') +
    frame(1, 30, 'box') + frame(2, 30, 'box') + frame(3, 30, 'box dash') + frame(4, 30, 'box dash') + frame(5, 30, 'box dash') +
    text(392, 22, 'remote player’s input guessed', 'middle', 'm s') +
    path('M472,66 C 452,96 352,84 330,103', 'ln', true) +
    frame(3, 105, 'box') + frame(4, 105, 'box') + frame(5, 105, 'box') +
    text(392, 164, 'real input for 3 arrived: re-simulate 3, 4, 5 before the next frame', 'middle', 's'));
}

// 9. Ladder plots (1D, slow sensor only) -------------------------------------------
// x = 60 + t (t in ms, 0..500), y = 200 - 0.3 t for a target at 2.5 m/s (120 px per meter).
const X = (t) => 60 + t;
const Y = (t) => 200 - 0.3 * t;
const NOW = 450;
function ladderBase({ truth = `M${X(0)},${Y(0)} L${X(500)},${Y(500)}`, inflightLast = true } = {}) {
  let s = line(60, 200, 600, 200, 'mu') + line(60, 200, 60, 30, 'mu') +
    text(600, 220, 'time →', 'end', 'm s') + text(66, 32, 'position', 'start', 'm s') +
    line(X(NOW), 30, X(NOW), 200, 'mu dash') + text(X(NOW), 220, 'now', 'middle', 's') +
    path(truth, 'ln') ;
  for (const tc of [0, 100, 200, 300]) {
    const ta = tc + 220;
    const end = Math.min(X(ta), X(NOW));
    s += line(X(tc), Y(tc), end, Y(tc), 'mu dash') + ring(X(tc), Y(tc), 4.5);
    if (ta <= NOW) s += dot(X(ta), Y(tc), 3.5);
  }
  if (inflightLast) s += text(X(380), Y(300) + 14, 'in flight', 'middle', 'm s');
  return s;
}
const gap = (x, y1, y2, label, anchor = 'start') =>
  line(x, y1, x, y2, 'ln', ' marker-start="url(#ah)" marker-end="url(#ah)"') + text(anchor === 'start' ? x + 8 : x - 8, (y1 + y2) / 2 + 4, label, anchor, 's');

D['ladder-naive'] = svg(680, 230, 'Newest arrival: a staircase that always lags the truth line',
  ladderBase() +
  path(`M${X(220)},${Y(0)} H${X(320)} V${Y(100)} H${X(420)} V${Y(200)} H${X(NOW)}`, 'ln thick') +
  gap(X(NOW) + 14, Y(NOW) + 3, Y(200) - 3, '0.625 m behind') + text(X(500) + 6, Y(500) + 4, 'truth', 'start', 's'));

D['ladder-interp'] = svg(680, 230, 'Interpolate: a smooth line parallel to the truth but 300 ms behind it',
  ladderBase() +
  path(`M${X(300)},${Y(0)} L${X(NOW)},${Y(150)}`, 'ln thick') +
  line(X(150), Y(150), X(NOW) - 4, Y(150), 'mu dot') +
  gap(X(NOW) + 14, Y(NOW) + 3, Y(150) - 3, '0.75 m behind') + text(X(500) + 6, Y(500) + 4, 'truth', 'start', 's'));

D['ladder-extrap'] = svg(680, 230, 'Dead reckoning: matches straight motion, then overshoots after the target stops at 300 ms',
  ladderBase({ truth: `M${X(0)},${Y(0)} L${X(300)},${Y(300)} L${X(560)},${Y(300)}`, inflightLast: false }) +
  path(`M${X(220)},${Y(220)} L${X(NOW)},${Y(NOW)}`, 'ln thick') +
  text(X(310), Y(300) + 16, 'target stops here', 'start', 's') +
  gap(X(NOW) + 14, Y(NOW) + 3, Y(300) - 3, '0.375 m too far') + text(X(560) + 6, Y(300) + 4, 'truth', 'start', 's'));

D['ladder-kf-arrival'] = svg(680, 230, 'Filter on arrival: the filter treats each result as fresh, so its line runs 220 ms behind the truth',
  ladderBase() +
  path(`M${X(220)},${Y(0)} L${X(NOW)},${Y(NOW - 220)}`, 'ln thick') +
  text(X(220) + 6, Y(0) + 16, 'filter thinks it was taken here', 'start', 'm s') +
  gap(X(NOW) + 14, Y(NOW) + 3, Y(NOW - 220) - 3, '≈ 0.55 m behind') + text(X(500) + 6, Y(500) + 4, 'truth', 'start', 's'));

D['ladder-rewind'] = svg(680, 230, 'Rewind and replay: each result is applied at its capture time, so the estimate sits on the truth line',
  ladderBase() +
  [100, 200].map((tc) => path(`M${X(tc + 220) - 4},${Y(tc) + 6} Q ${(X(tc) + X(tc + 220)) / 2},${Y(tc) + 30} ${X(tc) + 5},${Y(tc) + 7}`, 'mu', true)).join('') +
  path(`M${X(220)},${Y(220)} L${X(NOW)},${Y(NOW)}`, 'ln thick') +
  text(X(170), Y(0) + 20, 'curved arrows: each result goes back to its capture time', 'middle', 'm s') +
  text(X(NOW) + 12, Y(NOW) + 22, 'small error: noise + turns', 'start', 's'));

// 10. History buffer -----------------------------------------------------------------
{
  const cell = (x, label, sub, cls = 'box') => rect(x, 50, 92, 48, cls) + text(x + 46, 70, label, 'middle') + text(x + 46, 88, sub, 'middle', 'm s');
  D.history = svg(680, 190, 'History buffer: snapshots after M1, M3, M4; late M2 captured at 150 ms restores the 100 ms snapshot and replays M3 and M4',
    text(20, 30, 'Before M2 arrives (snapshots in capture order)', 'start', 'm') +
    cell(20, 'start', 't 0 · 0.000') + cell(124, 'after M1', 't 100 · 0.218') + cell(332, 'after M3', 't 200 · 0.401', 'box dash') + cell(436, 'after M4', 't 300 · 0.615', 'box dash') +
    rect(228, 50, 92, 48, 'mubox2') + text(274, 70, 'M2 goes here', 'middle', 's') + text(274, 88, 't 150', 'middle', 'm s') +
    path('M560,104 C 520,150 260,150 222,104', 'ln', true) +
    text(386, 160, 'M2 arrives at 400: restore “after M1”, apply M2, replay M3 and M4', 'middle') +
    text(386, 178, 'dashed snapshots are thrown away and rebuilt', 'middle', 'm s'));
}

// 11. Architecture ---------------------------------------------------------------------
{
  const box = (x, y, w, h, a, b) => rect(x, y, w, h, 'box') + text(x + w / 2, y + (b ? 19 : 22), a, 'middle') + (b ? text(x + w / 2, y + 35, b, 'middle', 'm s') : '');
  D.arch = svg(680, 300, 'Architecture: contracts at the top; the UI and the bench both drive the world; the world owns target, sensors, estimators and robots',
    box(190, 10, 300, 44, 'src/contracts.js', 'config · estimator list · view shape') +
    line(340, 54, 340, 74, 'mu') + line(105, 74, 575, 74, 'mu') +
    [105, 340, 575].map((x) => arrow(x, 74, x, 94, 'mu')).join('') +
    box(20, 96, 170, 48, 'src/ui/', 'canvas · chart · controls') +
    box(255, 96, 170, 48, 'src/sim/world.js', 'the 10 ms tick loop') +
    box(490, 96, 170, 48, 'src/sim/bench.js', 'headless runs') +
    arrow(190, 120, 251, 120) + text(222, 112, 'view()', 'middle', 's') +
    arrow(490, 120, 429, 120) + text(458, 112, 'step()', 'middle', 's') +
    line(340, 144, 340, 162, 'mu') + line(186, 162, 494, 162, 'mu') +
    [['target.js', 186], ['sensors.js', 288], ['estimators/', 390], ['robot.js', 494]].map(([s, x]) => arrow(x, 162, x, 178, 'mu') + rect(x - 46, 180, 92, 32, 'box') + text(x, 201, s, 'middle', 's')).join('') +
    box(20, 240, 170, 44, 'test/', 'node --test') + arrow(190, 256, 251, 222, 'mu') +
    box(490, 240, 170, 44, 'reading.html', 'live results') + arrow(575, 240, 575, 148, 'mu') +
    box(255, 240, 170, 44, 'scripts/bench.mjs', 'npm run bench') + path('M425,262 H470 V226 H545 V148', 'mu', true));
}

// 12. Split brain: the camera frame ---------------------------------------------------
// A sketch, not to scale: the decoys are drawn bigger than life so they're readable.
// This one is a picture of the camera, so it uses the scene's real gray levels (protocol.js
// SCENE: floor 200, grid 185, ball 30, squares 35, pale balls 150 with a 185 rim) in both
// themes instead of following the page colours.
{
  const g = (v) => `rgb(${v},${v},${v})`;
  const F = { x: 30, y: 20, w: 400, h: 240 }; // 20 x 12 m at 20 px per m
  let s = `<rect x="${F.x}" y="${F.y}" width="${F.w}" height="${F.h}" rx="4" style="fill:${g(200)};stroke:currentColor;stroke-width:1.3"/>`;
  for (let m = 1; m < 20; m++) s += `<line x1="${F.x + m * 20}" y1="${F.y + 1}" x2="${F.x + m * 20}" y2="${F.y + F.h - 1}" style="stroke:${g(185)};stroke-width:1"/>`;
  for (let m = 1; m < 12; m++) s += `<line x1="${F.x + 1}" y1="${F.y + m * 20}" x2="${F.x + F.w - 1}" y2="${F.y + m * 20}" style="stroke:${g(185)};stroke-width:1"/>`;
  const squares = [[92, 64], [318, 74], [168, 206], [372, 196], [264, 138]];
  const pales = [[62, 172], [214, 58], [356, 128], [128, 120]];
  s += squares.map(([x, y]) => `<rect x="${x - 9}" y="${y - 9}" width="18" height="18" style="fill:${g(35)}"/>`).join('');
  s += pales.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="10" style="fill:${g(150)};stroke:${g(185)};stroke-width:2"/><circle cx="${x - 3.5}" cy="${y - 3.5}" r="2.5" style="fill:${g(240)}"/>`).join('');
  // the target: dark ball with a small highlight, near a square on purpose
  s += `<circle cx="232" cy="160" r="10" style="fill:${g(30)}"/><circle cx="228.5" cy="156.5" r="2.5" style="fill:${g(235)}"/>`;
  s += line(242, 160, 452, 160, 'mu') + text(458, 156, 'the target: a dark ball') + text(458, 172, 'radius 0.4 m', 'start', 'm s');
  s += line(381, 196, 452, 216, 'mu') + text(458, 212, '5 dark squares: as dark as the') + text(458, 228, 'ball, about the same area', 'start', 'm s');
  s += line(366, 128, 452, 96, 'mu') + text(458, 92, '4 pale balls: right shape,') + text(458, 108, 'wrong shade', 'start', 'm s');
  s += text(F.x, F.y + F.h + 18, '640 × 384 px grayscale = the whole 20 × 12 m world, 32 px per m', 'start', 'm s');
  D.camera = svg(680, 290, 'Sketch of one camera frame: a dark ball, five dark squares and four pale balls on a light gridded floor', s);
}

// 13. Split brain: the pipeline ---------------------------------------------------------
{
  const box = (x, y, a, b) => rect(x, y, 160, 48, 'box') + text(x + 80, y + 19, a, 'middle') + text(x + 80, y + 35, b, 'middle', 'm s');
  D.split = svg(680, 290, 'Split brain pipeline: the laptop renders a frame, runs the local detector and sends a PNG through an SSH tunnel to Grounding DINO on the GPU; both answers are injected with their capture time',
    text(20, 16, 'robot side (the laptop)', 'start', 'm s') + text(660, 16, 'GPU box (Lambda, A10)', 'end', 'm s') +
    line(460, 6, 460, 36, 'mu dash') + line(460, 122, 460, 280, 'mu dash') +
    box(20, 30, 'camera frame', 'drawn at capture time t') +
    box(260, 30, 'PNG encode', '10 per second') +
    box(500, 30, 'Grounding DINO tiny', 'remote/server.py') +
    box(20, 130, 'local detector', 'dark blob near the hint') +
    box(260, 222, 'world.inject', 'measurement taken at t') +
    arrow(180, 54, 256, 54) +
    arrow(420, 46, 496, 46) + text(460, 98, 'SSH tunnel', 'middle', 's') + text(460, 112, 'localhost:8765', 'middle', 'm s') +
    arrow(100, 78, 100, 126) + text(108, 108, '30 per second', 'start', 'm s') +
    path('M100,178 V246 H256', 'ln', true) + text(108, 206, 'about 40 ms later', 'start', 'm s') +
    path('M580,78 V246 H424', 'ln', true) + text(572, 140, 'answer:', 'end', 's') + text(572, 156, 'boxes + the same t', 'end', 'm s') +
    text(340, 206, 'into all five estimators', 'middle', 'm s'));
}

// 14. Split brain: the latency budget (remote-only run, seed 2, wander, medians) ----------
// Upload and return are only measured together (the round trip minus the GPU's own time),
// so they're drawn as two equal, dashed halves of that 39 ms.
{
  const TOTAL = 130, RTT = 115, ENC = 10, INF = 76;
  const UR = RTT - INF, REST = TOTAL - ENC - RTT;
  const PX = 600 / TOTAL, X0 = 40;
  const seg = [
    ['encode', ENC, 'mubox'], ['upload', UR / 2, 'box dash'], ['inference', INF, 'fillbox'],
    ['return', UR / 2, 'box dash'], ['rest', REST, 'mubox'],
  ];
  let s = '', x = X0;
  const mid = [];
  for (const [name, v, cls] of seg) {
    const w = v * PX;
    s += `<rect x="${x.toFixed(1)}" y="70" width="${w.toFixed(1)}" height="34" class="${cls}"/>`;
    mid.push([name, x + w / 2, v]);
    x += w;
  }
  // labels: wide segments inside, the two thin ones with leader lines
  const [enc, up, inf, ret, rest] = mid;
  s += line(enc[1], 66, enc[1] + 18, 50, 'mu') + text(enc[1] + 20, 48, `encode ${ENC}`);
  s += text(up[1], 92, 'upload', 'middle', 's');
  s += `<text x="${inf[1].toFixed(1)}" y="92" text-anchor="middle" class="s" style="fill:var(--bg)">inference ${INF}</text>`;
  s += text(ret[1], 92, 'return', 'middle', 's');
  s += line(rest[1], 66, rest[1] - 18, 50, 'mu') + text(rest[1] - 20, 48, `tick wait ≈ ${REST}`, 'end');
  // round-trip brace
  const r0 = X0 + ENC * PX, r1 = X0 + (ENC + RTT) * PX;
  s += line(r0, 30, r1, 30, 'ln', ' marker-start="url(#ah)" marker-end="url(#ah)"') + text((r0 + r1) / 2, 22, `round trip ${RTT} ms (upload + return together: ${UR})`, 'middle', 's');
  // axis
  s += line(X0, 116, X0 + 600, 116, 'mu');
  for (const t of [0, 25, 50, 75, 100]) s += line(X0 + t * PX, 116, X0 + t * PX, 121, 'mu') + text(X0 + t * PX, 136, String(t), 'middle', 'm s');
  s += line(X0 + 600, 116, X0 + 600, 121, 'mu');
  s += text(X0 + 600, 136, `${TOTAL} ms`, 'end', 's');
  s += text(X0, 162, `capture → arrival in the world: ${TOTAL} ms (median)`, 'start', '');
  D.budget = svg(680, 180, `Latency budget: encode ${ENC} ms, upload and return ${UR} ms together, GPU inference ${INF} ms, tick wait about ${REST} ms, total ${TOTAL} ms`, s);
}

// 15. Split brain: the lock-on loop ---------------------------------------------------------
{
  const box = (x, y, a, b) => rect(x, y, 220, 52, 'box') + text(x + 110, y + 21, a, 'middle') + text(x + 110, y + 38, b, 'middle', 'm s');
  D.lockon = svg(680, 230, 'Lock-on feedback loop: the estimate sets the hint, the detector picks the square near the hint, its readings pull the estimate onto the square',
    box(60, 20, 'the robot’s estimate', 'drifts a little toward a square') +
    box(400, 20, 'the hint for the next frame', 'search within 3 m of the estimate') +
    box(400, 122, 'nearest dark blob', 'is now the square, not the ball') +
    box(60, 122, '30 readings a second', 'all of them on the square') +
    arrow(280, 46, 396, 46) + arrow(510, 72, 510, 118) + arrow(400, 148, 284, 148) + arrow(170, 122, 170, 76) +
    text(340, 104, 'each lap makes it worse', 'middle', 'm') +
    text(340, 206, 'The only thing pulling the other way: the GPU’s answers, 10 a second.', 'middle', 's'));
}

// 16. Split brain: the gate --------------------------------------------------------------
// 100 px per m. Prediction at (190, 125). S = 0.10 m^2 (local sigma 0.30 m, P = 0.01 m^2):
// one typical gap sqrt(S) = 0.32 m, gate edge sqrt(9.21 * 0.10) = 0.96 m.
{
  const cx = 190, cy = 125;
  D.gate = svg(680, 250, 'The gate: readings within about 0.96 m of the prediction are kept, a reading 1.5 m away is rejected',
    `<circle cx="${cx}" cy="${cy}" r="96" class="ln dash"/>` +
    `<circle cx="${cx}" cy="${cy}" r="32" class="mu dot"/>` +
    `<circle cx="${cx}" cy="${cy}" r="4" class="fill"/>` +
    text(cx, cy + 50, 'prediction', 'middle', 's') +
    // honest reading, 0.40 m away
    ring(cx + 28, cy - 28, 4.5) + line(cx + 32, cy - 32, cx + 106, cy - 63, 'mu') + text(cx + 110, cy - 64, 'honest, 0.40 m off', 'start', 's') +
    // square reading, 1.5 m away
    rect(cx + 150 - 7, cy - 7, 14, 14, 'fillbox') + text(cx + 158, cy - 16, 'square, 1.5 m off', 'middle', 's') +
    line(cx + 4, cy, cx + 140, cy, 'mu', ' marker-end="url(#ah)"') + text(cx + 66, cy + 16, 'v', 'middle', 's') +
    text(cx, 18, 'gate edge: 0.96 m', 'middle', 's') + line(cx, 24, cx, cy - 97, 'mu') +
    text(cx - 50, 236, 'dotted: typical spread per direction, √S ≈ 0.32 m', 'start', 'm s') +
    text(420, 44, 'v = reading − prediction', 'start', 'm s') + text(420, 70, 'keep if d² = |v|² / S ≤ 9.21') +
    text(420, 100, 'honest: 0.40² / 0.10 = 1.6', 'start', 's') + text(420, 118, 'kept', 'start', 'm s') +
    text(420, 148, 'square: 1.5² / 0.10 = 22.5', 'start', 's') + text(420, 166, 'rejected', 'start', 'm s') +
    text(420, 196, 'S = 0.30² + P = 0.09 + 0.01', 'start', 'm s'));
}

// 17. Split brain: the authority wins by persistence -------------------------------------
// Three lanes of GPU answers, 100 ms apart. Filled = used; hollow = ignored by the gate, with
// the "ignored in a row" counter above it. On the 3rd in a row the filter resets onto that answer.
{
  const X0 = 236, DX = 58;
  const ax = (i) => X0 + i * DX;
  const lanes = [
    { y: 58, a: 'One wrong GPU answer', b: 'a pale ball, once', pat: 'uuguuuuu', resets: {} },
    { y: 148, a: 'The filter drifted', b: 'onto a square; GPU right', pat: 'uugggu' + 'uu', resets: { 4: 'reset onto it' } },
    { y: 238, a: 'The GPU repeats a mistake', b: '3 in a row on a pale ball', pat: 'uugggggg', resets: { 4: 'reset onto the decoy', 7: 'reset back' } },
  ];
  let s = '';
  for (const L of lanes) {
    s += line(X0 - 24, L.y, ax(7) + 24, L.y, 'mu');
    s += text(20, L.y - 3, L.a) + text(20, L.y + 13, L.b, 'start', 'm s');
    let run = 0;
    for (let i = 0; i < 8; i++) {
      const c = L.pat[i];
      if (c === 'g') {
        run++;
        s += ring(ax(i), L.y, 6) + text(ax(i), L.y - 13, String(run), 'middle', 'm s');
        if (L.resets[i]) {
          s += line(ax(i), L.y + 9, ax(i), L.y + 20, 'ln') + text(ax(i), L.y + 33, L.resets[i], 'middle', 's');
          run = 0;
        }
      } else {
        run = 0;
        s += dot(ax(i), L.y, 5);
      }
    }
  }
  // lane 2: what the 3-in-a-row wait costs
  s += line(ax(2) - 8, 120, ax(4) + 8, 120, 'mu', ' marker-start="url(#ah)" marker-end="url(#ah)"') + text(ax(3), 113, 'still wrong for 3 answers: 200 ms', 'middle', 'm s');
  // lane 3: which object the GPU was looking at
  s += line(ax(2) - 8, 210, ax(4) + 8, 210, 'mu', ' marker-start="url(#ah)" marker-end="url(#ah)"') + text(ax(3), 203, 'GPU on the pale ball', 'middle', 'm s');
  s += line(ax(5) - 8, 210, ax(7) + 8, 210, 'mu', ' marker-start="url(#ah)" marker-end="url(#ah)"') + text(ax(6), 203, 'GPU right again', 'middle', 'm s');
  // legend
  s += dot(X0 - 4, 300, 5) + text(X0 + 8, 304, 'used', 'start', 's');
  s += ring(X0 + 62, 300, 6) + text(X0 + 74, 304, 'ignored by the gate (number: how many in a row)', 'start', 's');
  D.persist = svg(680, 316, 'The authority wins by persistence: one wrong GPU answer is ignored and the count goes back to 0; three ignored answers in a row reset the filter onto the GPU, which pulls back a drifted filter but also snaps onto a decoy the GPU keeps seeing',
    s);
}

// 18. Section 10: checking the local camera against the GPU ------------------------------
// Local readings 30 a second (top), GPU answers 10 a second (bottom). Each GPU answer is
// compared with the local reading taken at the same moment. Circle = on the ball, square =
// on a dark square; filled = used by the filter, hollow = muted by the check.
{
  const X0 = 150, DX = 28, LY = 70, GY = 170;
  const lx = (i) => X0 + i * DX;
  // b: on the ball, used; s: on a square, used; S: on a square, muted; B: on the ball, muted
  const pat = 'bbbbbsSSSSSBbbbbbb';
  const sq = (x, y, cls) => `<rect x="${x - 5.5}" y="${y - 5.5}" width="11" height="11" rx="1.5" class="${cls}"/>`;
  let s = '';
  s += line(X0 - 18, LY, lx(17) + 18, LY, 'mu') + text(20, LY - 3, 'Local camera') + text(20, LY + 13, '30 a second', 'start', 'm s');
  s += line(X0 - 18, GY, lx(17) + 18, GY, 'mu') + text(20, GY - 3, 'GPU') + text(20, GY + 13, '10 a second', 'start', 'm s');
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === 'b') s += dot(lx(i), LY, 5);
    else if (c === 'B') s += ring(lx(i), LY, 5.5);
    else s += sq(lx(i), LY, c === 's' ? 'fillbox' : 'hollow');
  }
  const checks = [
    [0, 'agree', ''], [3, 'agree', ''], [6, '1.6 m apart:', 'mute the local'],
    [9, 'still apart', ''], [12, 'agree again:', 'unmute'], [15, 'agree', ''],
  ];
  for (const [i, a, b] of checks) {
    s += line(lx(i), GY - 7, lx(i), LY + 9, 'mu dash') + dot(lx(i), GY, 5);
    s += text(lx(i), GY + 24, a, 'middle', 's');
    if (b) s += text(lx(i), GY + 39, b, 'middle', 'm s');
  }
  s += line(lx(6) - 8, 36, lx(11) + 8, 36, 'mu', ' marker-start="url(#ah)" marker-end="url(#ah)"') +
    text((lx(6) + lx(11)) / 2, 28, 'muted until the GPU agrees again', 'middle', 'm s');
  s += text(lx(5), 52, 'lock-on', 'middle', 'm s');
  // legend
  s += dot(X0, 252, 5) + text(X0 + 12, 256, 'on the ball, used', 'start', 's');
  s += sq(X0 + 150, 252, 'fillbox') + text(X0 + 162, 256, 'on a dark square, used', 'start', 's');
  s += ring(X0 + 330, 252, 5.5) + sq(X0 + 348, 252, 'hollow') + text(X0 + 360, 256, 'muted by the check', 'start', 's');
  D.localcheck = svg(680, 272, 'Checking the local camera against the GPU: each GPU answer is compared with the local reading from the same moment; when they are 1.6 m apart the local camera is muted, and it is used again once a later GPU answer agrees with it',
    s);
}

// 19. Section 18: the swap twin ------------------------------------------------------------
// Three moments: the twin rides on the target (one blob); they part, with the twin going on
// where a constant-velocity filter expects the target; the fast side follows the twin until
// late answers vote for the target again. Target: filled dot. Twin: filled dot with a halo.
{
  const twinAt = (x, y) => `<circle cx="${x}" cy="${y}" r="10" class="mu"/>` + dot(x, y, 6);
  const trail = (pts) => `<polyline points="${pts.map((q) => q.join(',')).join(' ')}" class="mu dot"/>`;
  let s = '';
  // panel 1: escort
  s += rect(14, 14, 212, 216, 'mu');
  s += trail([[40, 190], [80, 170], [120, 150]]) + trail([[190, 50], [150, 100], [124, 144]]);
  s += twinAt(120, 150) + text(120, 182, 'one blob for 1 s', 'middle', 'm s');
  s += text(28, 36, '1. The twin rides on the target', 'start', 's');
  s += text(40, 208, 'target', 'start', 'm s') + text(178, 50, 'twin', 'end', 'm s');
  // panel 2: parting
  s += rect(234, 14, 212, 216, 'mu');
  s += trail([[250, 190], [290, 170], [320, 155]]);
  s += path('M320,155 L410,110', 'mu', true) + path('M320,155 Q350,165 365,200', 'mu', true);
  s += twinAt(404, 113) + dot(362, 196, 6);
  s += `<circle cx="404" cy="113" r="17" class="ln dash"/>`;
  s += text(248, 36, '2. They part', 'start', 's');
  s += text(370, 64, 'the twin goes on where', 'middle', 'm s') + text(370, 77, 'the filter expects the target', 'middle', 'm s');
  s += text(352, 220, 'the target turns', 'middle', 'm s');
  // panel 3: fast side on the twin, late answers vote back
  s += rect(454, 14, 212, 216, 'mu');
  s += twinAt(600, 76) + ring(522, 178, 11) + dot(522, 178, 6);
  s += rect(626, 116, 16, 16, 'fillbox') + arrow(630, 116, 610, 88);
  s += text(634, 148, 'fast side', 'middle', 'm s');
  s += path('M592,86 Q590,150 534,174', 'ln', true);
  s += text(548, 118, 'identity', 'middle', 'm s') + text(548, 131, 'switches', 'middle', 'm s');
  s += text(468, 36, '3. Late answers vote it back', 'start', 's');
  s += text(468, 212, 'late answers: “that one”', 'start', 'm s');
  D.swap = svg(680, 244, 'The swap twin in three moments: the twin rides on top of the target as one blob; they part, with the twin carrying on where a constant-velocity filter expects the target while the target turns away; the fast detector follows the twin until late answers about the target vote the estimate back',
    s);
}

// Write ------------------------------------------------------------------------------
let html = await readFile(file, 'utf8');
let n = 0;
for (const [name, body] of Object.entries(D)) {
  const re = new RegExp(`<!--svg:${name}-->[\\s\\S]*?<!--/svg:${name}-->`);
  if (!re.test(html)) { console.warn(`missing marker for ${name}`); continue; }
  html = html.replace(re, `<!--svg:${name}-->${body}<!--/svg:${name}-->`);
  n++;
}
await writeFile(file, html);
console.log(`wrote ${n}/${Object.keys(D).length} diagrams`);
