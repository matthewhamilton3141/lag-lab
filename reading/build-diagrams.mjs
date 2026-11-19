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
