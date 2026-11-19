// Compact per-estimator stats table. Rows are built once; cells are updated in place.
import { ESTIMATORS } from '../contracts.js';
import { swatch, fmtM } from './style.js';

export function createTable(tbody) {
  const rows = {};
  for (const e of ESTIMATORS) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td><span class="sw"></span>${e.label}</td><td></td><td></td><td></td><td></td><td></td><td></td><td></td>`;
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
        st.recoveries == null ? '–' : String(st.recoveries)]; // times the filter jumped back onto the remote model after N ignored in a row
      vals.forEach((v, i) => { const cell = r.cells[i + 1]; if (cell.textContent !== v) cell.textContent = v; });
    }
  }
  return { update };
}
