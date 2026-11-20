// Compact per-estimator stats table. Rows are built once; cells are updated in place.
import { ESTIMATORS } from '../contracts.js';
import { swatch, fmtM } from './style.js';

// Columns added after index.html's header was written: appended to the header here (if
// the page doesn't have them yet), so header and rows always have the same cell count.
const EXTRA_HEADS = [
  ['Implausible', 'Remote answers too far from the last accepted one to be reachable at the speed limit (a teleport, e.g. the GPU jumping to a decoy): they don\'t count toward a recovery'],
  ['Associated', 'Frames where a filter used one of the remote model\'s runner-up detections instead of its top pick, because that one matched the prediction'],
];

export function createTable(tbody) {
  const headRow = tbody.parentElement?.querySelector('thead tr');
  if (headRow) {
    const have = new Set([...headRow.children].map((th) => th.textContent));
    for (const [text, title] of EXTRA_HEADS) {
      if (have.has(text)) continue;
      const th = document.createElement('th');
      th.textContent = text;
      th.title = title;
      headRow.append(th);
    }
  }
  const rows = {};
  for (const e of ESTIMATORS) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td><span class="sw"></span>${e.label}</td>${'<td></td>'.repeat(7 + EXTRA_HEADS.length)}`;
    tbody.append(tr);
    rows[e.id] = { tr, cells: [...tr.children], sw: tr.querySelector('.sw'), wasActive: null };
  }

  function update(view) {
    for (const e of ESTIMATORS) {
      const r = rows[e.id];
      const isActive = view.config.active === e.id;
      if (r.wasActive !== isActive) {
        r.tr.classList.toggle('active', isActive);
        r.sw.innerHTML = swatch(e.id, { width: 22, active: isActive });
        r.wasActive = isActive;
      }
      const st = view.stats[e.id] ?? { rewinds: 0, dropped: 0 };
      const vals = [fmtM(view.err[e.id]), fmtM(view.rmse[e.id]), fmtM(view.chase[e.id]), String(st.rewinds ?? 0), String(st.dropped ?? 0),
        st.gated == null ? '–' : String(st.gated),         // readings the outlier gate ignored ('–' if the estimator doesn't count them)
        st.recoveries == null ? '–' : String(st.recoveries), // times the filter jumped back onto the remote model after N ignored in a row
        st.implausible == null ? '–' : String(st.implausible), // remote answers that would need a teleport: ignored, not even counted toward a recovery
        st.associated == null ? '–' : String(st.associated)];  // frames where a filter took a runner-up detection over the top pick
      vals.forEach((v, i) => { const cell = r.cells[i + 1]; if (cell.textContent !== v) cell.textContent = v; });
    }
  }
  return { update };
}
