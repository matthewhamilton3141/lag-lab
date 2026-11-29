// Scenes for the offline gate comparison (scripts/vlm-gates/gates.py): PNGs plus a JSON
// index with where the target and the twin are, in the pixels of the image as sent.
//
//   node scripts/vlm-gates/scenes.mjs <outdir> [--n 60]
//
// Kinds (each n scenes):
//   crop-ring  the moving camera's crop at 2x, target + thin-ring twin both in view
//   crop-halo  the same with the halo twin
//   full-ring  the fixed camera's whole frame (640 x 384), target + thin-ring twin
//   absent     the crop at 2x with only the halo twin in view (the target is out of frame)
//   empty      the crop at 2x with neither ball
//   alone      the crop at 2x with only the target in view (the halo twin is out of frame)
// The scene layout is the one twinq.mjs used: ball positions vary with k, the scene seed is 1-5.
import { mkdirSync, writeFileSync } from 'node:fs';
import { renderCameraFrame, renderFrame } from '../../src/live/scene.js';
import { encodeGrayPng } from '../../src/live/png.js';

const out = process.argv[2];
const ni = process.argv.indexOf('--n');
const N = ni > 0 ? Number(process.argv[ni + 1]) : 60;
if (!out) throw new Error('usage: scenes.mjs <outdir> [--n 60]');
mkdirSync(out, { recursive: true });

const RING = { ringGray: 225, ringFrom: 0.9 }, HALO = { haloGray: 225 };
const up2 = (f) => { const w = f.width * 2, h = f.height * 2, d = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d[y * w + x] = f.data[(y >> 1) * f.width + (x >> 1)];
  return { width: w, height: h, data: d, pxPerM: f.pxPerM * 2 }; };

const index = [];
for (const kind of ['crop-ring', 'crop-halo', 'full-ring', 'absent', 'empty', 'alone']) {
  for (let k = 0; k < N; k++) {
    const seed = 1 + (k % 5), t = k * 1000;
    const x = 8 + (k * 1.37) % 5, y = 5 + (k * 0.71) % 2;
    const ang = k * 2.4, dist = 1.5 + (k % 3) * 0.7;
    const dx = x + dist * Math.cos(ang), dy = y + 0.6 * dist * Math.sin(ang);
    const style = kind === 'crop-ring' || kind === 'full-ring' ? RING : HALO;
    let img, origin, tgt = { x, y }, twin = { x: dx, y: dy };
    if (kind === 'full-ring') {
      origin = { x: 0, y: 0 };
      img = { ...renderFrame({ seed, t, x, y, extras: [{ kind: 'ball', x: dx, y: dy, ...style }] }), pxPerM: 32 };
    } else {
      // absent / empty / alone: the crop is centred on the twin (absent), on empty floor (empty)
      // or on the target (alone), with the other ball(s) drawn well outside it.
      const c = kind === 'absent' ? twin : kind === 'alone' ? tgt : kind === 'empty' ? { x: (k % 2 ? 4 : 15), y: 6 } : { x: (x + dx) / 2, y: (y + dy) / 2 };
      origin = { x: c.x - 5, y: c.y - 3 };
      if (kind === 'alone') twin = { x: c.x + (k % 2 ? 7 : -7), y: c.y };
      else if (kind !== 'crop-ring' && kind !== 'crop-halo') tgt = { x: c.x + (k % 2 ? 7 : -7), y: c.y };
      if (kind === 'empty') twin = { x: c.x + (k % 2 ? -7.5 : 7.5), y: c.y + 2 };
      img = up2(renderCameraFrame({ seed, t, x: tgt.x, y: tgt.y, origin, extras: [{ kind: 'ball', x: twin.x, y: twin.y, ...style }] }));
    }
    const px = (p) => ({ x: (p.x - origin.x) * img.pxPerM, y: (p.y - origin.y) * img.pxPerM });
    const inside = (p) => { const q = px(p); return q.x >= 0 && q.y >= 0 && q.x < img.width && q.y < img.height; };
    const file = `${kind}-${String(k).padStart(3, '0')}.png`;
    writeFileSync(`${out}/${file}`, await encodeGrayPng(img));
    index.push({ file, kind, k, width: img.width, height: img.height, pxPerM: img.pxPerM, radiusPx: 0.4 * img.pxPerM,
      target: inside(tgt) ? px(tgt) : null, twin: inside(twin) ? px(twin) : null });
  }
}
writeFileSync(`${out}/index.json`, JSON.stringify(index, null, 1));
console.log(`${index.length} scenes in ${out}`);
