// Record the playground to an MP4, frame by frame: headless Chrome steps the sim exactly 1/fps
// per frame through ?record (window.__lab.advance), screenshots each one, and ffmpeg encodes.
// The video is smooth however slow the machine is. Needs Chrome and ffmpeg; the server running.
//
//   node scripts/record.mjs [--url "/?demo"] [--secs 9] [--fps 30] [--w 1280] [--h 720] [--scale 2]
//                           [--vw 1920] [--base http://localhost:5190] [--out demo.mp4]
// --vw scales the video to that width (e.g. render 1600x900 at 2x, deliver 1920x1080).
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const base = arg('base', 'http://localhost:5190'), path = arg('url', '/?demo');
const secs = Number(arg('secs', 9)), fps = Number(arg('fps', 30));
const W = Number(arg('w', 1280)), H = Number(arg('h', 720)), scale = Number(arg('scale', 2));
const out = arg('out', 'demo.mp4'), vw = arg('vw', null);
const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = 9300 + Math.floor(Math.random() * 500);
const url = new URL(path, base);
url.searchParams.set('record', '');

const profile = mkdtempSync(join(tmpdir(), 'laglab-rec-'));
const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`, `--window-size=${W},${H}`, 'about:blank'], { stdio: 'ignore' });
const cleanup = () => { try { chrome.kill(); } catch {} try { rmSync(profile, { recursive: true, force: true }); } catch {} };
process.on('exit', cleanup);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target = null;
for (let i = 0; i < 100 && !target; i++) {
  try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page'); } catch {}
  if (!target) await sleep(100);
}
if (!target) throw new Error('Chrome did not start');

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let id = 0;
const waiting = new Map();
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && waiting.has(m.id)) { const { res, rej } = waiting.get(m.id); waiting.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
};
// Every call times out, so a stalled Chrome fails loudly instead of hanging the recording.
const send = (method, params = {}, ms = 60000) => new Promise((res, rej) => {
  const i = ++id;
  const timer = setTimeout(() => { waiting.delete(i); rej(new Error(`${method} timed out after ${ms} ms`)); }, ms);
  waiting.set(i, { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } });
  ws.send(JSON.stringify({ id: i, method, params }));
});
/** A screenshot, retried: headless Chrome now and then never answers one. */
async function shoot() {
  for (let k = 0; ; k++) {
    try { return (await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, 15000)).data; }
    catch (e) { if (k >= 3) throw e; process.stdout.write(`\n(screenshot stalled, retrying: ${e.message})\n`); }
  }
}
const evaluate = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};

await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: scale, mobile: false });
await send('Page.enable');
await send('Page.navigate', { url: url.href });
for (let i = 0; i < 600; i++) { // the pixel preroll (?at) runs synchronously on load
  if (await evaluate('Boolean(window.__lab)').catch(() => false)) break;
  await sleep(100);
}
await evaluate('document.fonts.ready.then(() => true)');
await evaluate('window.__lab.advance(0)');

const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-i', '-',
  ...(vw ? ['-vf', `scale=${vw}:-2:flags=lanczos`] : []), '-c:v', 'libx264', '-preset', 'slow', '-crf', '16', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out], { stdio: ['pipe', 'inherit', 'inherit'] });
const done = new Promise((r, j) => ff.on('close', (c) => (c ? j(new Error(`ffmpeg exited ${c}`)) : r())));

const n = Math.round(secs * fps);
let t = 0;
for (let f = 0; f < n; f++) {
  if (f) t = await evaluate(`window.__lab.advance(${1000 / fps})`);
  const data = await shoot();
  if (!ff.stdin.write(Buffer.from(data, 'base64'))) await new Promise((r) => ff.stdin.once('drain', r));
  if (f % fps === 0) console.log(`${(f / fps).toFixed(0)}/${secs} s  (sim ${(t / 1000).toFixed(1)} s)`);
}
ff.stdin.end();
await done;
ws.close();
cleanup();
console.log(`wrote ${out}: ${n} frames, ${vw ? `${vw} wide` : `${W * scale}x${H * scale}`} @ ${fps} fps`);
process.exit(0);
