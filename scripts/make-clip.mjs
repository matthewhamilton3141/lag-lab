// Render before/after MP4 clips of live recordings, headless (nothing opens on screen).
//   node scripts/make-clip.mjs            all clips in CLIPS below -> media/*.mp4 (+ media/lag-lab.mp4, all of them)
//   node scripts/make-clip.mjs teleport   just one
// Needs Google Chrome and ffmpeg. Starts the static server (server.mjs) itself if 5190 is free.
// Drives scripts/clip/clip.html over the Chrome DevTools protocol: draw frame i, read the
// canvas as PNG, repeat; then ffmpeg encodes the frames at 30 fps.

import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'media');
const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 5190, DEVTOOLS = 9333;

const OLD = { estimators: { maxSpeedMps: 0, associate: false, localCheck: null } };
const NOCHECK = { estimators: { localCheck: null } };
// Each window was picked by searching all 28 live recordings for where 'before' goes
// furthest wrong while 'after' stays close (scratch search, numbers are replays of the
// same recorded readings on both sides; nothing is edited).
export const CLIPS = {
  headline: {
    rec: 'data/recordings/alts/own-wander-s1.json', from: 38500, to: 42500, speed: 1,
    title: 'Two late, lying cameras. Two ways to listen.',
    sub: 'Live run, real GPU. Left: trust whichever reading arrived last. Right: everything in this project (rewind & replay, outlier gate, speed limit, cross-check).',
    a: { label: 'Newest reading wins', short: 'Newest reading', id: 'naive' },
    b: { label: 'Rewind & replay + checks', short: 'Rewind & replay', id: 'rewind', patch: {} },
  },
  lag: {
    rec: 'data/recordings/remote-only-wander-s1.json', from: 28000, to: 32000, speed: 0.5, view: 7,
    title: 'Every GPU answer is ~200 ms old',
    sub: 'Zoomed in on the ball. Left: a standard filter that treats each answer as taken when it arrived. Right: rewind to when the photo was taken, replay, predict to now.',
    a: { label: 'Filter on arrival (the common bug)', short: 'On arrival', id: 'kf-arrival' },
    b: { label: 'Rewind & replay', short: 'Rewind & replay', id: 'rewind' },
  },
  teleport: {
    rec: 'data/recordings/alts/estimate-wander-s5.json', from: 49800, to: 53800, speed: 0.5,
    title: 'The GPU picks a pale ball, several frames in a row',
    sub: 'Left: after 3 disagreements, believe the GPU, with a velocity from two answers on different objects. Right: nothing in this room moves faster than 6 m/s.',
    a: { label: 'Before: believe the GPU', short: 'Before', id: 'rewind', patch: OLD },
    b: { label: 'After: + speed limit', short: 'After', id: 'rewind', patch: {} },
  },
  decoy: {
    rec: 'data/recordings/alts/estimate-wander-s2.json', from: 53500, to: 57500, speed: 0.5, view: 10,
    title: 'The local camera slides onto a dark square',
    sub: 'Left: it drags the guess along, and the honest GPU answers start to look like outliers. Right: every GPU answer cross-checks the local camera.',
    a: { label: 'Before: no cross-check', short: 'Before', id: 'rewind', patch: NOCHECK },
    b: { label: 'After: local cross-check', short: 'After', id: 'rewind', patch: {} },
  },
  // Simulated (scripts/sim-recordings.mjs): conditions dialed past the live ones, latency effects only.
  'sim-jitter': {
    rec: 'data/recordings/sim/jitter-s2.json', from: 40000, to: 44000, speed: 0.5, sim: true,
    title: 'Answers arriving out of order',
    sub: 'The GPU\u2019s delay swings 100-500 ms, so a newer photo often lands first. Over the whole 60 s run: 88 cm average error (left) vs 26 cm (right).',
    a: { label: 'Filter on arrival (the common bug)', short: 'On arrival', id: 'kf-arrival' },
    b: { label: 'Rewind & replay', short: 'Rewind & replay', id: 'rewind' },
  },
  'sim-late': {
    rec: 'data/recordings/sim/late-gpu-s5.json', from: 50500, to: 54500, speed: 0.5, sim: true, view: 9,
    title: 'A GPU twice as late',
    sub: 'Only the GPU, answering ~400 ms late. Zoomed in. Over the whole 60 s run: 123 cm average error (left) vs 63 cm (right).',
    a: { label: 'Newest answer, as if it were now', short: 'Newest answer', id: 'naive' },
    b: { label: 'Rewind & replay', short: 'Rewind & replay', id: 'rewind' },
  },
  // Real footage (scripts/footage.mjs): a video played in real time against the GPU detector.
  // page: 'footage' draws the video itself with each side's "twin" on top (scripts/clip/footage.js).
  // The frames are not in git: run `node scripts/footage.mjs extract drift` first.
  // Both start at 0.84 s: the very first GPU answer picked the parked car, and the filter needed
  // until then to be pulled onto the real one (a start-up transient, not shown).
  'real-drift': {
    page: 'footage', rec: 'data/recordings/footage/drift-s1.json', from: 840, to: 2920, speed: 0.5, max: 1.5,
    title: 'Real footage, real GPU: where is the car right now?',
    sub: 'GPU answers are ~240 ms old and sometimes pick a parked car. Left: the newest answer, as if it were now. Right: rewind to the photo, replay, predict to now.',
    a: { label: 'Without: newest answer wins', short: 'Without', id: 'naive' },
    b: { label: 'With: rewind & replay + checks', short: 'With', id: 'rewind' },
  },
  // The whole run, including the half second where the GPU picks the parked car 7 times
  // in a row and BOTH sides follow it (3 disagreements in a row = believe the GPU).
  'real-drift-full': {
    page: 'footage', rec: 'data/recordings/footage/drift-s1.json', from: 840, to: 4560, speed: 0.5, max: 1.5,
    title: 'The whole run, failure included',
    sub: 'Around 3 s the GPU picks the parked car 7 answers in a row. Both sides follow it for half a second: after 3 disagreements the filter believes the GPU.',
    a: { label: 'Without: newest answer wins', short: 'Without', id: 'naive' },
    b: { label: 'With: rewind & replay + checks', short: 'With', id: 'rewind' },
  },
};

async function up(url) { try { await fetch(url); return true; } catch { return false; } }
async function until(fn, what, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 150)); }
}

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0; const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const open = new Promise((r) => { ws.onopen = r; });
  return {
    open,
    send: (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); }),
    async eval(expr) {
      const m = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description ?? 'eval failed');
      return m.result?.result?.value;
    },
    close: () => ws.close(),
  };
}

async function main() {
  const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(CLIPS);
  mkdirSync(OUT, { recursive: true });
  const procs = [];
  if (!(await up(`http://localhost:${PORT}/`))) {
    procs.push(spawn(process.execPath, [join(ROOT, 'server.mjs')], { cwd: ROOT, stdio: 'ignore' }));
    await until(() => up(`http://localhost:${PORT}/`), 'the static server');
  }
  const profile = join(tmpdir(), `lag-lab-clip-${process.pid}`);
  procs.push(spawn(CHROME, ['--headless=new', '--disable-gpu', `--remote-debugging-port=${DEVTOOLS}`, `--user-data-dir=${profile}`,
    '--window-size=1920,1080', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' }));
  const cleanup = async () => {
    await Promise.all(procs.map((p) => new Promise((r) => { if (p.exitCode !== null) return r(); p.once('exit', r); p.kill(); })));
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* Chrome may still be flushing; it's a temp dir */ }
  };
  try {
    const target = await until(async () => {
      try { return (await (await fetch(`http://127.0.0.1:${DEVTOOLS}/json/list`)).json()).find((t) => t.type === 'page'); } catch { return null; }
    }, 'Chrome');
    const page = cdp(target.webSocketDebuggerUrl);
    await page.open;
    const made = [];
    for (const name of names) {
      const c = CLIPS[name];
      if (!c) throw new Error(`unknown clip "${name}" (have: ${Object.keys(CLIPS).join(', ')})`);
      const qs = new URLSearchParams({ rec: c.rec, from: c.from, to: c.to, speed: c.speed, title: c.title, sub: c.sub, a: JSON.stringify(c.a), b: JSON.stringify(c.b), ...(c.view ? { view: c.view } : {}), ...(c.sim ? { sim: '1' } : {}), ...(c.max ? { max: c.max } : {}) });
      await page.send('Page.navigate', { url: `http://localhost:${PORT}/scripts/clip/${c.page ?? 'clip'}.html?${qs}` });
      await until(() => page.eval('window.clipReady === true').catch(() => false), `clip ${name} to load`, 60000);
      const n = await page.eval('clip.frameCount');
      const dir = join(tmpdir(), `lag-lab-frames-${process.pid}-${name}`);
      rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
      for (let i = 0; i < n; i++) {
        const url = await page.eval(`(clip.drawFrame(${i}), clip.png())`);
        writeFileSync(join(dir, `${String(i).padStart(5, '0')}.png`), Buffer.from(url.split(',')[1], 'base64'));
        if (i % 60 === 0) process.stdout.write(`\r${name}: frame ${i + 1}/${n}`);
      }
      // Hold the last frame for 1.5 s so the final numbers can be read.
      const out = join(OUT, `${name}.mp4`);
      execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', '30', '-i', join(dir, '%05d.png'),
        '-vf', 'tpad=stop_mode=clone:stop_duration=1.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-movflags', '+faststart', out]);
      rmSync(dir, { recursive: true, force: true });
      console.log(`\r${name}: ${n} frames -> ${out}`);
      made.push(out);
    }
    page.close();
    if (made.length > 1) {
      const list = join(tmpdir(), `lag-lab-concat-${process.pid}.txt`);
      writeFileSync(list, made.map((f) => `file '${f}'`).join('\n'));
      const all = join(OUT, 'lag-lab.mp4');
      execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', all]);
      rmSync(list, { force: true });
      console.log(`all: ${all}`);
    }
  } finally { await cleanup(); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().catch((e) => { console.error(e.message); process.exit(1); });
