// The world in 3D (config.world.dims 3), drawn in perspective on the same 2D canvas: no
// libraries. The floor is the 2D map (x, y) with its grid; z is height. Every object gets
// a shadow on the floor and a dotted line down to it, which is what lets the eye read
// height from a flat picture. Drag to turn the view (unless the target follows the
// pointer: then dragging steers it across the floor); double-click to reset the view.
// Each reading is drawn with its doubt: a streak along its long axis (two sigma each way),
// which for a camera is the line of sight, since size says distance far worse than position
// in the picture says direction. With the local camera on real pixels, a picture-in-picture
// shows the frame it saw, its field of view is drawn in the room, and the blob it found is
// ringed, with the distance its size gave.
import { ESTIMATOR_IDS } from '../contracts.js';
import { DASH, theme, fitCanvas } from './style.js';
import { placeLabels } from './draw-world.js';

const VIEW0 = { yaw: -1.2, pitch: 0.7 };

export function createWorld3dRenderer(canvas, view0 = VIEW0) {
  const cam = { ...view0 };
  let proj = null; // the last projection, for toMeters

  // tight: fit the floor and the cameras, not the ceiling's far corners (a closer view, for demo).
  function setup(view, cssW, cssH, extra = [], tight = false, focus = null, zoom = 1) {
    const { width: W, height: H, depth: D } = view.config.world;
    const C = [W / 2, H / 2, D * 0.3];
    const R = Math.max(W, H) * 1.3;
    const cp = Math.cos(cam.pitch);
    const eye = [C[0] + R * cp * Math.cos(cam.yaw), C[1] + R * cp * Math.sin(cam.yaw), C[2] + R * Math.sin(cam.pitch)];
    const f = norm(sub(C, eye));
    const r = norm(cross(f, [0, 0, 1]));
    const u = cross(r, f);
    const raw = (p) => { const d = sub(p, eye); const zc = dot(d, f); return [dot(d, r) / zc, dot(d, u) / zc, zc]; };
    // Fit the room's eight corners into the canvas.
    const corners = [];
    for (const x of [0, W]) for (const y of [0, H]) for (const z of tight ? [0, D * 0.5] : [0, D]) corners.push(raw([x, y, z]));
    for (const p of extra) corners.push(raw(p)); // cameras mounted outside the room stay in the picture
    const minX = Math.min(...corners.map((c) => c[0])), maxX = Math.max(...corners.map((c) => c[0]));
    const minY = Math.min(...corners.map((c) => c[1])), maxY = Math.max(...corners.map((c) => c[1]));
    let F = Math.min((cssW - 24) / (maxX - minX), (cssH - 24) / (maxY - minY));
    let ox = cssW / 2 - (F * (minX + maxX)) / 2, oy = cssH / 2 + (F * (minY + maxY)) / 2;
    if (focus) { // zoom in on a point, centered (clean mode follows the action)
      const q = raw(focus);
      F *= zoom; ox = cssW / 2 - F * q[0]; oy = cssH / 2 + F * q[1];
    }
    const P = (x, y, z) => { const q = raw([x, y, z]); return { x: ox + F * q[0], y: oy - F * q[1], zc: q[2], s: F / q[2] }; };
    proj = { eye, f, r, u, F, ox, oy };
    return P;
  }

  // height: a fixed canvas height (demo mode fills the window); demo: narrate what the look-alike does.
  // Side by side (duel.html): pipAt 'bottom' puts the pictures in a row under the room, with two
  // slots even for one camera so both panes draw the room at the same scale; fitExtra adds points
  // (the other pane's camera) to the fit; story marks readings on the look-alike and the robot's
  // error in red, and labels how old the newest remote answer is. clean (with pipAt 'none'): for a
  // video seen on a phone. No pictures, streaks or small labels; big ball labels, a thick red
  // line while the robot is off; focus/zoom follow the action.
  function draw(view, { compare = false, pixels = null, height = null, demo = false, pipAt = 'right', fitExtra = [], story = false, clean = false, focus = null, zoom = 1 } = {}) {
    const { width: W, height: H, depth: D } = view.config.world;
    const cssW = canvas.parentElement.clientWidth || 600;
    const cssH = height ? Math.max(240, Math.round(height)) : Math.round(cssW * 0.62);
    const { ctx } = fitCanvas(canvas, cssW, cssH);
    const c = theme();
    // With pictures in the top right corner, fit the room in the space to their left (and left of
    // their caption, which can be wider than they are, plus room for a camera's label).
    const two = Boolean(pixels?.camB), narrow = cssW < 600;
    const caption = pixels?.last ? pipCaption(pixels, two, narrow) : [];
    ctx.font = FONT;
    const capW = Math.max(0, ...caption.map((l) => ctx.measureText(l).width));
    const bottom = pipAt === 'bottom' && pixels?.cam;
    const strip = bottom ? stripOf(pixels, cssW) : null;
    const reserve = pixels?.last && !narrow && !bottom && pipAt !== 'none' ? Math.max(pipWidth(cssW, two), capW) + 30 : 0;
    const P = setup(view, cssW - reserve, cssH - (strip?.h ?? 0), [pixels?.cam?.pos, pixels?.camB?.pos, ...fitExtra].filter(Boolean), demo || bottom || clean, focus, zoom);
    const bad = c.bad || '#e5484d';
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.fillStyle = c.bg; ctx.fillRect(0, 0, cssW, cssH);

    // Floor grid, then the room's edges.
    ctx.lineWidth = 1;
    const gk = clean ? 0.6 : 1;
    for (let x = 0; x <= W; x++) seg(ctx, P(x, 0, 0), P(x, H, 0), c.line, gk * (x % 5 === 0 || x === W ? 1 : 0.55));
    for (let y = 0; y <= H; y++) seg(ctx, P(0, y, 0), P(W, y, 0), c.line, gk * (y % 5 === 0 || y === H ? 1 : 0.55));
    for (const [x, y] of [[0, 0], [W, 0], [0, H], [W, H]]) seg(ctx, P(x, y, 0), P(x, y, D), c.line, 0.8);
    ctx.setLineDash([3, 4]);
    for (const [a, b] of [[[0, 0], [W, 0]], [[W, 0], [W, H]], [[W, H], [0, H]], [[0, H], [0, 0]]]) seg(ctx, P(a[0], a[1], D), P(b[0], b[1], D), c.line, 0.8);
    ctx.setLineDash([]);
    ctx.font = '11px Inter, system-ui, sans-serif'; ctx.fillStyle = c.ink2; ctx.textBaseline = 'middle';
    const tick = P(0, 0, D);
    ctx.globalAlpha = 0.8; if (!clean) ctx.fillText(`${D} m`, tick.x + 5, tick.y);
    ctx.globalAlpha = 0.6; if (!demo && pipAt === 'right') ctx.fillText('drag to turn', 10, cssH - 10);

    // Cameras (world.camera3d.pos, or a sensor's own pos; world.camera3d2 when there is a second).
    const camAt = (name) => view.config.sensors[name]?.pos ?? view.config.world.camera3d?.pos ?? [W / 2, -1, 4];
    const cams = new Map();
    for (const n of ['fast', 'slow']) if (view.config.sensors[n]?.enabled) cams.set(camAt(n).join(','), { p: camAt(n), label: two ? 'camera 1' : 'camera' });
    if (pixels?.camB) cams.set(pixels.camB.pos.join(','), { p: pixels.camB.pos, label: 'camera 2' });
    for (const { p, label } of cams.values()) {
      const q = P(p[0], p[1], p[2]);
      ctx.globalAlpha = 0.85; ctx.strokeStyle = c.ink; ctx.lineWidth = 1.2;
      ctx.strokeRect(q.x - 6, q.y - 4, 12, 8);
      ctx.beginPath(); ctx.moveTo(q.x + 6, q.y); ctx.lineTo(q.x + 11, q.y - 4); ctx.lineTo(q.x + 11, q.y + 4); ctx.closePath(); ctx.stroke();
      if (clean) ctx.font = '600 15px Inter, system-ui, sans-serif';
      ctx.globalAlpha = clean ? 0.85 : 0.6; ctx.fillStyle = c.ink2; ctx.textAlign = 'center'; ctx.fillText(label, q.x + 2, q.y + (clean ? 18 : 14)); ctx.textAlign = 'left';
      ctx.font = '11px Inter, system-ui, sans-serif';
    }

    // The pixel cameras' fields of view (a short pyramid along the four corner rays), and each
    // one's line of sight to the ball it found in the newest frame the robot has received (seen;
    // not the newest captured, which is still on its way): with two, they cross there.
    const sn = pixels?.seen !== undefined ? pixels.seen : pixels?.last;
    for (const [pc, det] of [[pixels?.cam, sn?.det], [pixels?.camB, sn?.detB]]) {
      if (!pc) continue;
      const o = P(...pc.pos), L = 0.7;
      const far = [[0, 0], [pc.widthPx, 0], [pc.widthPx, pc.heightPx], [0, pc.heightPx]]
        .map(([u, v]) => { const d = pc.ray(u, v); const k = L / dot(d, pc.forward); return P(pc.pos[0] + k * d[0], pc.pos[1] + k * d[1], pc.pos[2] + k * d[2]); });
      ctx.setLineDash([]); ctx.lineWidth = 1; ctx.strokeStyle = c.ink2; ctx.globalAlpha = 0.5;
      for (const h of far) line(ctx, o, h);
      ctx.beginPath(); far.forEach((h, i) => (i ? ctx.lineTo(h.x, h.y) : ctx.moveTo(h.x, h.y))); ctx.closePath(); ctx.stroke();
      if (det) {
        const d = pc.ray(det.u, det.v), k = det.rangeM + 1.5;
        ctx.globalAlpha = 0.35; ctx.setLineDash([2, 3]);
        const e = P(pc.pos[0] + k * d[0], pc.pos[1] + k * d[1], pc.pos[2] + k * d[2]);
        line(ctx, o, e);
        ctx.setLineDash([]);
        // clean zooms in, so the camera is usually off screen: name the line where it comes in.
        const m = 14, inside = (p) => p.x >= m && p.x <= cssW - m && p.y >= m && p.y <= cssH - m;
        if (clean && !inside(o) && inside(e)) {
          let lo = 0, hi = 1; // e + s (o - e): inside at lo, outside at hi
          for (let i = 0; i < 24; i++) { const s = (lo + hi) / 2; (inside({ x: e.x + s * (o.x - e.x), y: e.y + s * (o.y - e.y) }) ? (lo = s) : (hi = s)); }
          const s = Math.max(0, lo - 12 / Math.max(1, Math.hypot(o.x - e.x, o.y - e.y)));
          const lx = e.x + s * (o.x - e.x), ly = e.y + s * (o.y - e.y);
          ctx.font = '600 17px Inter, system-ui, sans-serif'; ctx.fillStyle = c.ink2; ctx.globalAlpha = 0.9;
          ctx.textBaseline = 'middle'; ctx.textAlign = lx > cssW / 2 ? 'right' : 'left';
          ctx.fillText(two ? (pc === pixels.camB ? 'camera 2' : 'camera 1') : 'camera', lx + (lx > cssW / 2 ? -10 : 10), ly);
          ctx.textAlign = 'left'; ctx.font = '11px Inter, system-ui, sans-serif';
        }
      }
    }

    // Trail, with its shadow.
    const trail = view.trail;
    if (trail.length > 1) {
      const t0 = trail[0].t, span = Math.max(1, view.t - t0);
      ctx.lineCap = 'round';
      for (let i = 1; i < trail.length; i++) {
        const a = trail[i - 1], b = trail[i], k = (b.t - t0) / span;
        ctx.globalAlpha = 0.05 + 0.4 * k; ctx.strokeStyle = c.ink; ctx.lineWidth = 1.5;
        line(ctx, P(a.x, a.y, a.z ?? 0), P(b.x, b.y, b.z ?? 0));
        ctx.globalAlpha = 0.04 + 0.12 * k; ctx.lineWidth = 1;
        line(ctx, P(a.x, a.y, 0), P(b.x, b.y, 0));
      }
    }

    // Everything else, far to near.
    const items = [];
    for (const m of view.recent) {
      const age = Math.max(0, view.t - m.tArrive);
      items.push({ p: [m.x, m.y, m.z ?? 0], kind: 'recent', m, alpha: Math.max(0, 0.7 * (1 - age / 1000)) });
    }
    for (const m of [...view.inFlight, ...(pixels?.pending ?? [])]) {
      const dur = Math.max(1, m.tArrive - m.tCapture);
      items.push({ p: [m.x, m.y, m.z ?? 0], kind: 'flight', m, prog: Math.min(1, Math.max(0, (view.t - m.tCapture) / dur)) });
    }
    const active = view.config.active;
    const ids = compare ? ESTIMATOR_IDS : [active];
    for (const id of ids) {
      const on = id === active;
      const e = view.est[id], rb = view.robots[id];
      if (e) items.push({ p: [e.x, e.y, e.z ?? 0], kind: 'est', id, on });
      if (rb) items.push({ p: [rb.x, rb.y, rb.z ?? 0], kind: 'robot', id, on, r: rb });
    }
    const tr = view.truth;
    items.push({ p: [tr.x, tr.y, tr.z ?? 0], kind: 'truth' });
    const dc = pixels?.decoy;
    if (dc) items.push({ p: [dc.x, dc.y, dc.z], kind: 'decoy' });
    for (const it of items) it.q = P(...it.p);
    items.sort((a, b) => b.q.zc - a.q.zc);

    // Shadows and drop lines first, so no object is hidden by another's shadow.
    for (const it of items) {
      if (it.kind === 'recent' || it.kind === 'flight') continue;
      const g = P(it.p[0], it.p[1], 0);
      const big = it.kind === 'truth' || it.kind === 'decoy' || it.on;
      ctx.globalAlpha = big ? 0.18 : 0.08; ctx.fillStyle = c.ink;
      ctx.beginPath(); ctx.ellipse(g.x, g.y, Math.max(2.5, g.s * 0.16), Math.max(1.2, g.s * 0.07), 0, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = big ? 0.35 : 0.15; ctx.strokeStyle = c.ink2; ctx.lineWidth = 1; ctx.setLineDash([1, 3]);
      line(ctx, it.q, g); ctx.setLineDash([]);
    }

    // The active estimate's error line.
    const ea = view.est[active];
    const late = []; // labels drawn over everything
    if (ea) {
      const off = Math.hypot(ea.x - tr.x, ea.y - tr.y, (ea.z ?? 0) - (tr.z ?? 0));
      const a = P(ea.x, ea.y, ea.z ?? 0), b = P(tr.x, tr.y, tr.z ?? 0);
      if (story && off > 0.5) {
        ctx.globalAlpha = 0.95; ctx.strokeStyle = bad; ctx.lineWidth = clean ? 4 : 2; ctx.setLineDash(clean ? [] : [5, 4]); ctx.lineCap = 'round';
        line(ctx, a, b); ctx.setLineDash([]);
        // At the robot's end of the line, on the side away from the target (not in clean: the line says it).
        const dx = a.x - b.x, dy = a.y - b.y, n = Math.hypot(dx, dy) || 1;
        if (!clean) late.push(() => tag(ctx, c, `robot ${off.toFixed(1)} m off`, a.x + (dx / n) * 22, a.y + (dy / n) * 22 - 4, bad, dx < 0 ? 'right' : 'left'));
      } else {
        ctx.globalAlpha = 0.5; ctx.strokeStyle = c.ink2; ctx.lineWidth = 1; ctx.setLineDash([1, 3]);
        line(ctx, a, b); ctx.setLineDash([]);
      }
    }
    // How late the newest remote answer is: where it says the ball was, a line to where it is now.
    if (story && !clean) {
      const rm = view.recent.filter((m) => m.sensor === 'slow').at(-1);
      if (rm) {
        const q = P(rm.x, rm.y, rm.z ?? 0), b = P(tr.x, tr.y, tr.z ?? 0);
        ctx.globalAlpha = 0.8; ctx.strokeStyle = c.ink; ctx.lineWidth = 1.2;
        ctx.strokeRect(q.x - 4, q.y - 4, 8, 8);
        ctx.globalAlpha = 0.5; ctx.setLineDash([2, 3]); line(ctx, q, b); ctx.setLineDash([]);
        // Off to the side on a leader line, so it doesn't sit on the readings.
        const lx = q.x + 60, ly = q.y + 56;
        ctx.globalAlpha = 0.45; ctx.strokeStyle = c.ink2; ctx.lineWidth = 1; line(ctx, { x: q.x + 4, y: q.y + 4 }, { x: lx - 4, y: ly - 8 });
        late.push(() => tag(ctx, c, `cloud AI answer, ${((view.t - rm.tCapture) / 1000).toFixed(2)} s old`, lx, ly, c.ink2, 'left'));
      }
    }

    const labels = [];
    for (const it of items) {
      const { q } = it;
      ctx.setLineDash([]);
      if (it.kind === 'recent') {
        const ax = it.m.cov && longAxis(it.m.cov);
        if (ax && ax.sd > 0.02 && !clean) {
          const k = 2 * ax.sd, p = it.p;
          ctx.globalAlpha = it.alpha * 0.45; ctx.strokeStyle = c.ink; ctx.lineWidth = 1;
          line(ctx, P(p[0] - k * ax.v[0], p[1] - k * ax.v[1], p[2] - k * ax.v[2]), P(p[0] + k * ax.v[0], p[1] + k * ax.v[1], p[2] + k * ax.v[2]));
        }
        const wr = story && it.m.sensor === 'fast' && pixels?.wrongSet?.has(it.m.tCapture);
        ctx.globalAlpha = wr ? Math.min(1, it.alpha * 1.4) : it.alpha * (clean ? 0.6 : 1); ctx.fillStyle = wr ? bad : c.ink;
        mark(ctx, it.m.sensor, q.x, q.y, wr ? (clean ? 5 : 3.4) : 2.4, true);
      } else if (it.kind === 'flight') {
        ctx.strokeStyle = story && it.m.wrong ? bad : c.ink; ctx.lineWidth = 1.2;
        ctx.globalAlpha = 0.85; mark(ctx, it.m.sensor, q.x, q.y, 3.4, false);
        if (clean) continue;
        ctx.globalAlpha = 0.25; ctx.beginPath(); ctx.arc(q.x, q.y, 7, 0, Math.PI * 2); ctx.stroke();
        ctx.globalAlpha = 0.9; ctx.beginPath(); ctx.arc(q.x, q.y, 7, -Math.PI / 2, -Math.PI / 2 + it.prog * Math.PI * 2); ctx.stroke();
      } else if (it.kind === 'decoy') {
        // The look-alike: the same size, drawn hollow so the eye can tell which is which.
        const rad = Math.max(6, q.s * 0.3) * (clean ? 1.6 : 1);
        ctx.globalAlpha = 0.9; ctx.strokeStyle = c.ink; ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.arc(q.x, q.y, rad - 0.8, 0, Math.PI * 2); ctx.stroke();
        late.push(() => sideLabel(ctx, c, clean ? 'fake ball' : 'look-alike', q, rad, q.x >= P(tr.x, tr.y, tr.z ?? 0).x, clean));
      } else if (it.kind === 'truth') {
        const rad = Math.max(6, q.s * 0.3) * (clean ? 1.6 : 1);
        ctx.globalAlpha = 1; ctx.fillStyle = c.ink;
        ctx.beginPath(); ctx.arc(q.x, q.y, rad, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = c.bg; ctx.lineWidth = 1.5; ctx.stroke();
        if (dc) late.push(() => (clean ? tag(ctx, c, 'real ball', q.x, q.y + rad + 18, c.ink, 'center', 24) : sideLabel(ctx, c, 'target', q, rad, q.x > P(dc.x, dc.y, dc.z).x)));
      } else if (it.kind === 'est') {
        if (clean && it.on) {
          // clean: the robot is where it thinks the ball is. Drawn last, over the balls, bigger than
          // them and outlined, so it shows even on the real ball; always labeled, red when off.
          const off = Math.hypot(it.p[0] - tr.x, it.p[1] - tr.y, it.p[2] - (tr.z ?? 0)) > 0.5;
          late.unshift(() => {
            const col = off ? bad : c.ink, k = 26, lx = q.x - 70, ly = q.y - 62;
            const cross = () => { ctx.beginPath(); ctx.moveTo(q.x - k, q.y); ctx.lineTo(q.x + k, q.y); ctx.moveTo(q.x, q.y - k); ctx.lineTo(q.x, q.y + k); ctx.stroke(); };
            ctx.setLineDash([]); ctx.globalAlpha = 1; ctx.lineCap = 'round';
            ctx.strokeStyle = c.bg; ctx.lineWidth = 9; cross();
            ctx.beginPath(); ctx.arc(q.x, q.y, 11, 0, Math.PI * 2); ctx.stroke();
            ctx.strokeStyle = col; ctx.lineWidth = 4; cross();
            ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(q.x, q.y, 11, 0, Math.PI * 2); ctx.stroke();
            ctx.lineWidth = 1.5; ctx.globalAlpha = 0.9; line(ctx, { x: q.x - 14, y: q.y - 14 }, { x: lx + 4, y: ly + 12 });
            tag(ctx, c, 'robot', lx, ly, col, 'right', 24);
          });
          continue;
        }
        const k = it.on ? 10 : 7;
        ctx.globalAlpha = it.on ? 1 : 0.5; ctx.strokeStyle = c.ink; ctx.lineWidth = it.on ? 2 : 1.2;
        ctx.setLineDash(it.on ? [] : DASH[it.id]);
        ctx.beginPath(); ctx.moveTo(q.x - k, q.y); ctx.lineTo(q.x + k, q.y); ctx.moveTo(q.x, q.y - k); ctx.lineTo(q.x, q.y + k); ctx.stroke();
        if (!it.on) labels.push({ id: it.id, ax: q.x, ay: q.y });
      } else if (it.kind === 'robot') {
        if (clean) continue;
        // A drone: four rotors on a cross, seen from above in perspective.
        const s = Math.max(7, q.s * (it.on ? 0.5 : 0.4));
        ctx.globalAlpha = it.on ? 1 : 0.5; ctx.strokeStyle = c.ink; ctx.lineWidth = it.on ? 1.6 : 1;
        ctx.setLineDash(it.on ? [] : [2, 2]);
        ctx.beginPath(); ctx.moveTo(q.x - s, q.y - s * 0.45); ctx.lineTo(q.x + s, q.y + s * 0.45);
        ctx.moveTo(q.x - s, q.y + s * 0.45); ctx.lineTo(q.x + s, q.y - s * 0.45); ctx.stroke();
        for (const [dx, dy] of [[-1, -0.45], [1, 0.45], [-1, 0.45], [1, -0.45]]) {
          ctx.beginPath(); ctx.ellipse(q.x + dx * s, q.y + dy * s, s * 0.42, s * 0.2, 0, 0, Math.PI * 2);
          if (it.on) { ctx.fillStyle = c.ink; ctx.fill(); } else ctx.stroke();
        }
      }
    }
    ctx.setLineDash([]);
    placeLabels(ctx, labels, c, cssW, cssH);
    for (const f of late) f();
    if (strip && pixels.last) drawStrip(ctx, c, view, pixels, strip, cssW, cssH, story ? bad : null);
    else if (pixels?.last && pipAt !== 'none') drawPip(ctx, c, view, pixels, cssW, caption);
    if (demo && pixels) narrate(ctx, c, pixels, cssH);
    ctx.globalAlpha = 1;
  }

  // Picture-in-picture: the frames the local camera(s) saw, top right, with what they found.
  const pips = [0, 1].map(() => ({ canvas: typeof document !== 'undefined' ? document.createElement('canvas') : null, t: null, img: null }));
  function drawPip(ctx, c, view, { cam, camB, last }, cssW, caption) {
    const panes = [{ cam, frame: last.frame, det: last.det }];
    if (camB && last.frameB) panes.push({ cam: camB, frame: last.frameB, det: last.detB });
    const two = Boolean(camB);
    const w = pipWidth(cssW, two);
    const x0 = cssW - w - 10;
    let y0 = 10, h = 0;
    panes.forEach((pn, i) => {
      h = Math.round((w * pn.frame.height) / pn.frame.width);
      drawPane(ctx, c, view, pn, pips[i], last.t, x0, y0, w, h, two ? `camera ${i + 1}` : null);
      y0 += h + 6;
    });
    y0 -= 6;
    // Caption: what was found, and how sure the reading is.
    ctx.font = FONT; ctx.textBaseline = 'top'; ctx.textAlign = 'right';
    ctx.fillStyle = c.ink2; ctx.globalAlpha = 0.95;
    caption.forEach((l, i) => ctx.fillText(l, x0 + w, y0 + 5 + 14 * i));
    ctx.textAlign = 'left';
  }

  // The pictures in a row along the bottom: two slots (an empty one says there is no second
  // camera), a caption under them. A detection on the look-alike is ringed in red.
  function drawStrip(ctx, c, view, { cam, camB, last }, { w, h }, cssW, cssH, bad) {
    const y0 = cssH - h + 4, ph = h - 40;
    const slots = [{ cam, frame: last.frame, det: last.det, ring: bad && last.wrongA ? bad : null }, camB && last.frameB ? { cam: camB, frame: last.frameB, det: last.detB, ring: bad && last.wrongB ? bad : null } : null];
    slots.forEach((pn, i) => {
      const x0 = 10 + i * (w + 10);
      if (pn) drawPane(ctx, c, view, pn, pips[i], last.t, x0, y0, w, ph, `camera ${i + 1}`);
      else {
        ctx.globalAlpha = 0.6; ctx.strokeStyle = c.line; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
        ctx.strokeRect(x0 + 0.5, y0 + 0.5, w - 1, ph - 1); ctx.setLineDash([]);
        ctx.fillStyle = c.ink2; ctx.font = '13px Inter, system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText('no second camera', x0 + w / 2, y0 + ph / 2); ctx.textAlign = 'left';
      }
    });
    const r = last.reading;
    const sd = (x) => { const v = 100 * longAxis(x.cov).sd; return v.toFixed(v < 1 ? 1 : 0); };
    let cap = 'no ball found';
    if (r?.nCams === 2) cap = `Lines of sight meet: fused to ±${sd(r)} cm (each camera alone: ±${sd(last.det)}, ±${sd(last.detB)} cm)`;
    else if (r) cap = `Distance from the ball's size alone: ${r.rangeM?.toFixed(1) ?? '?'} m, ±${sd(r)} cm`;
    if (bad && last.wrong) cap += '  ·  on the look-alike';
    ctx.globalAlpha = 1; ctx.font = '13px Inter, system-ui, sans-serif'; ctx.textBaseline = 'top';
    ctx.fillStyle = bad && last.wrong ? bad : c.ink2; ctx.fillText(cap, 10, y0 + ph + 10);
  }

  function drawPane(ctx, c, view, { cam: pc, frame: fr, det: d, ring = null }, cache, t, x0, y0, w, h, label) {
    const pip = cache.canvas;
    if (cache.t !== t) {
      cache.t = t;
      if (pip.width !== fr.width || pip.height !== fr.height) { pip.width = fr.width; pip.height = fr.height; cache.img = null; }
      const pctx = pip.getContext('2d');
      cache.img ??= pctx.createImageData(fr.width, fr.height);
      const src = fr.data, dst = cache.img.data;
      for (let i = 0, j = 0; i < src.length; i++, j += 4) { dst[j] = dst[j + 1] = dst[j + 2] = src[i]; dst[j + 3] = 255; }
      pctx.putImageData(cache.img, 0, 0);
    }
    const s = w / fr.width;
    ctx.globalAlpha = 1; ctx.setLineDash([]);
    ctx.drawImage(pip, x0, y0, w, h);
    ctx.strokeStyle = c.line; ctx.lineWidth = 1; ctx.strokeRect(x0 - 0.5, y0 - 0.5, w + 1, h + 1);
    ctx.save();
    ctx.beginPath(); ctx.rect(x0, y0, w, h); ctx.clip();
    // The active estimate, where this camera would see it now: a small cross.
    const e = view.est[view.config.active];
    if (e) {
      const q = pc.project([e.x, e.y, e.z ?? 0]);
      if (q.depth > 0) {
        const ex = x0 + q.u * s, ey = y0 + q.v * s, k = 5;
        haloed(ctx, () => { ctx.beginPath(); ctx.moveTo(ex - k, ey); ctx.lineTo(ex + k, ey); ctx.moveTo(ex, ey - k); ctx.lineTo(ex, ey + k); ctx.stroke(); }, 1.2);
      }
    }
    if (d) {
      const dx = x0 + d.u * s, dy = y0 + d.v * s, r = Math.max(5, d.rPx * s + 4);
      if (ring) { ctx.globalAlpha = 1; ctx.strokeStyle = ring; ctx.lineWidth = 2.5; ctx.beginPath(); ctx.arc(dx, dy, r + 1, 0, Math.PI * 2); ctx.stroke(); }
      else haloed(ctx, () => { ctx.beginPath(); ctx.arc(dx, dy, r, 0, Math.PI * 2); ctx.stroke(); }, 1.4);
    }
    ctx.restore();
    ctx.font = '10px Inter, system-ui, sans-serif'; ctx.textBaseline = 'top';
    // A loupe on the blob, pixel for pixel: a single camera's distance comes from its size alone.
    if (d) {
      const n = 21, z = Math.round(Math.min(5, Math.max(3, (h * 0.42) / n))), L = n * z;
      const sx = Math.round(d.u - n / 2), sy = Math.round(d.v - n / 2);
      const lx = x0 + 6, ly = y0 + h - L - 6;
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(pip, sx, sy, n, n, lx, ly, L, L);
      ctx.imageSmoothingEnabled = true;
      ctx.globalAlpha = 1; ctx.strokeStyle = '#111'; ctx.lineWidth = 1; ctx.strokeRect(lx - 0.5, ly - 0.5, L + 1, L + 1);
      ctx.fillStyle = 'rgba(0,0,0,0.55)'; ctx.fillRect(lx, ly, 22, 13);
      ctx.fillStyle = '#fff'; ctx.fillText(`×${z}`, lx + 3, ly + 1.5);
    }
    if (label) {
      const tw = ctx.measureText(label).width + 8;
      ctx.globalAlpha = 1; ctx.fillStyle = 'rgba(0,0,0,0.55)'; ctx.fillRect(x0 + w - tw, y0, tw, 14);
      ctx.fillStyle = '#fff'; ctx.fillText(label, x0 + w - tw + 4, y0 + 2);
    }
  }

  /** Canvas pixel -> the point on the floor under it (z = 0), for 'pointer' motion. */
  function toMeters(cx, cy) {
    if (!proj) return { x: 0, y: 0 };
    const { eye, f, r, u, F, ox, oy } = proj;
    const a = (cx - ox) / F, b = -(cy - oy) / F;
    const d = [f[0] + a * r[0] + b * u[0], f[1] + a * r[1] + b * u[1], f[2] + a * r[2] + b * u[2]];
    const t = d[2] < -1e-6 ? -eye[2] / d[2] : 1e6;
    return { x: eye[0] + t * d[0], y: eye[1] + t * d[1] };
  }

  function orbit(dx, dy) {
    cam.yaw -= dx * 0.008;
    cam.pitch = Math.min(1.45, Math.max(0.08, cam.pitch + dy * 0.006));
  }
  function resetView() { Object.assign(cam, VIEW0); }

  return { draw, toMeters, orbit, resetView };
}

const FONT = '11px Inter, system-ui, sans-serif';

/** The lines under the pictures: what was found, and how sure the reading is. */
function pipCaption({ last, stats }, two, narrow) {
  const r = last.reading, d = last.det ?? last.detB;
  const sd = (x) => { const v = 100 * longAxis(x.cov).sd; return v.toFixed(v < 1 ? 1 : 0); };
  if (r?.nCams === 2) {
    if (narrow) return [`fused: ±${sd(r)} cm`];
    return [`Lines of sight meet within ${(100 * last.gap).toFixed(1)} cm`, `fused ±${sd(r)} cm · alone ±${sd(last.det)}, ±${sd(last.detB)} cm`];
  }
  const found = stats?.frames ? `found in ${Math.round((100 * stats.found) / stats.frames)}% of frames` : null;
  if (r && d) {
    const which = two ? `camera ${last.det ? 1 : 2} only: ` : '';
    if (narrow) return [`${which}${d.rangeM.toFixed(1)} m ±${sd(d)} cm`];
    return [`${which}ball ${(2 * d.rPx).toFixed(1)} px across`, `so ${d.rangeM.toFixed(1)} m away, ±${sd(d)} cm`];
  }
  return narrow ? ['no ball found'] : ['Local camera: no ball found', found].filter(Boolean);
}

/** The picture strip's size: two slots across the bottom, as tall as the frames plus a caption. */
function stripOf({ cam }, cssW) {
  const w = Math.min(360, Math.floor((cssW - 30) / 2));
  return { w, h: Math.round((w * cam.heightPx) / cam.widthPx) + 44 };
}

/** A haloed label at (x, y). */
function tag(ctx, c, text, x, y, color, align = 'left', size = 13) {
  ctx.setLineDash([]); ctx.font = `${size > 13 ? 700 : 600} ${size}px Inter, system-ui, sans-serif`; ctx.textBaseline = 'middle'; ctx.textAlign = align;
  ctx.globalAlpha = 1; ctx.strokeStyle = c.bg; ctx.lineWidth = 4; ctx.lineJoin = 'round'; ctx.strokeText(text, x, y);
  ctx.fillStyle = color; ctx.fillText(text, x, y);
  ctx.textAlign = 'left';
}

/** A label beside a ball, on the left or the right. */
function sideLabel(ctx, c, text, q, rad, right, big = false) {
  // big (clean): level with the ball, beside it; otherwise above it.
  const x = q.x + (right ? rad + (big ? 10 : 6) : -rad - (big ? 10 : 6)), y = big ? q.y : q.y - rad - 4;
  ctx.setLineDash([]); ctx.font = big ? '700 24px Inter, system-ui, sans-serif' : FONT; ctx.textBaseline = 'middle'; ctx.textAlign = right ? 'left' : 'right';
  ctx.globalAlpha = 0.9; ctx.strokeStyle = c.bg; ctx.lineWidth = 3; ctx.lineJoin = 'round'; ctx.strokeText(text, x, y);
  ctx.fillStyle = c.ink; ctx.fillText(text, x, y);
  ctx.textAlign = 'left';
}

/** Demo mode: one line, bottom left, on what the look-alike is up to and why it fails. */
function narrate(ctx, c, { camB, last }, cssH) {
  const ph = last?.decoyPhase;
  const lines = {
    roam: ['A robot follows a ball it sees through cameras whose readings arrive late.', camB ? 'Two cameras: their lines of sight must meet on the ball.' : 'One camera: it judges distance from size alone.'],
    approach: ['A look-alike flies in…', ''],
    escort: [`…and rides in front of the target, hiding it from ${camB ? 'camera 1' : 'the camera'}.`, camB ? 'Camera 2 sees both balls apart, so the robot keeps the one it was tracking.' : 'To the camera it looks just like the target, a little nearer.'],
    leave: ['It peels off.', camB ? 'The robot stays on the real one.' : 'One camera can\'t tell them apart.'],
  }[ph] ?? (ph ? null : ['A robot follows a ball it sees through cameras whose readings arrive late.', '']);
  if (!lines) return;
  ctx.globalAlpha = 1; ctx.fillStyle = c.ink; ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left';
  ctx.font = '600 16px Inter, system-ui, sans-serif'; ctx.fillText(lines[0], 16, cssH - (lines[1] ? 36 : 16));
  if (lines[1]) { ctx.font = '14px Inter, system-ui, sans-serif'; ctx.fillStyle = c.ink2; ctx.fillText(lines[1], 16, cssH - 14); }
}

const pipWidth = (cssW, two) => Math.round(two ? Math.min(240, Math.max(120, cssW * 0.24)) : Math.min(300, Math.max(130, cssW * 0.3)));

/** A covariance's long axis: unit vector v and the sigma along it (power iteration). */
function longAxis(C) {
  let v = [0.36, 0.8, 0.48];
  for (let i = 0; i < 12; i++) {
    const w = [0, 1, 2].map((r) => C[r][0] * v[0] + C[r][1] * v[1] + C[r][2] * v[2]);
    const n = Math.hypot(...w);
    if (!(n > 0)) return null;
    v = [w[0] / n, w[1] / n, w[2] / n];
  }
  const q = [0, 1, 2].reduce((acc, r) => acc + v[r] * (C[r][0] * v[0] + C[r][1] * v[1] + C[r][2] * v[2]), 0);
  return { v, sd: Math.sqrt(Math.max(0, q)) };
}

/** Stroke twice: a wide light halo, then the dark line, so it reads on any gray. */
function haloed(ctx, path, w) {
  ctx.globalAlpha = 0.9; ctx.strokeStyle = '#fff'; ctx.lineWidth = w + 2.4; path();
  ctx.globalAlpha = 1; ctx.strokeStyle = '#111'; ctx.lineWidth = w; path();
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const n = Math.hypot(...a) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };

function seg(ctx, a, b, color, alpha) {
  ctx.globalAlpha = alpha; ctx.strokeStyle = color;
  line(ctx, a, b);
}
function line(ctx, a, b) {
  ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
}
/** fast sensor = circle, slow sensor = square (as in 2D) */
function mark(ctx, sensor, x, y, r, filled) {
  ctx.beginPath();
  if (sensor === 'slow') ctx.rect(x - r, y - r, r * 2, r * 2);
  else ctx.arc(x, y, r, 0, Math.PI * 2);
  filled ? ctx.fill() : ctx.stroke();
}
