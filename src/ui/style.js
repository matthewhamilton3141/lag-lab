// Shared drawing style: theme colours read from CSS tokens, and one dash pattern per estimator.
// No colour anywhere, so estimators are told apart by dash pattern. The active one is drawn solid and thick.

export const DASH = {
  naive: [2, 4],
  interp: [9, 5],
  extrap: [4, 3],
  'kf-arrival': [10, 3, 2, 3],
  rewind: [16, 4],
  delayed: [16, 4, 6, 4],
  adaptive: [16, 4, 2, 4],
};

let cached = null;
export function theme() {
  if (cached) return cached;
  const cs = getComputedStyle(document.documentElement);
  const get = (n) => cs.getPropertyValue(n).trim();
  cached = { bg: get('--bg'), ink: get('--ink'), ink2: get('--ink-2'), ink3: get('--ink-3'), line: get('--line'), bad: get('--bad') };
  return cached;
}
export function invalidateTheme() { cached = null; }

/** Small inline SVG line in the estimator's dash pattern. Uses currentColor. */
export function swatch(id, { width = 30, active = false } = {}) {
  const dash = active ? '' : DASH[id].join(' ');
  return `<svg class="swatch" width="${width}" height="6" viewBox="0 0 ${width} 6" aria-hidden="true">` +
    `<line x1="0" y1="3" x2="${width}" y2="3" stroke="currentColor" stroke-width="${active ? 2.5 : 1.5}"` +
    (dash ? ` stroke-dasharray="${dash}"` : '') + ` /></svg>`;
}

/** Canvas sized to its CSS box at devicePixelRatio. Returns {ctx, w, h} in CSS pixels. */
export function fitCanvas(canvas, cssW, cssH) {
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const bw = Math.round(cssW * dpr), bh = Math.round(cssH * dpr);
  if (canvas.width !== bw || canvas.height !== bh) {
    canvas.width = bw; canvas.height = bh;
    canvas.style.height = cssH + 'px';
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: cssW, h: cssH };
}

export const fmtM = (v) => (v == null || !Number.isFinite(v) ? '–' : v.toFixed(2) + ' m');
