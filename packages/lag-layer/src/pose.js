// Pose history: where the camera was when each frame was captured.
//
// A late answer is about the image, so it is in the camera's frame AT CAPTURE TIME. To put
// it in the world, use the pose the camera had then, not the pose it has when the answer
// arrives. A robot that moves 0.6 m/s and gets a VLM answer 1.2 s late would otherwise misplace
// the target by about 0.7 m, however good the filter is. (ROS does the same with a tf lookup at
// the message's stamp.)
//
//   const poses = createPoseHistory();
//   poses.add(tCapture, { x, y, heading });        // every frame (or every odometry tick)
//   const w = poses.toWorld(tCapture, { x: cx, y: cy }); // camera -> world, at that time
//
// A pose is { x, y, heading? }: the camera frame's origin in the world (meters) and its
// rotation (radians, counter-clockwise from the world x axis; 0 when absent). A point p in
// the camera frame is at  origin + R(heading) p  in the world. Between two stored poses the
// pose is interpolated linearly (heading along the shorter way round).

export function createPoseHistory({ historyMs = 30000, maxGapMs = 1000 } = {}) {
  let rows = []; // { t, x, y, heading }, sorted by t

  function add(t, pose) {
    if (!Number.isFinite(t) || !Number.isFinite(pose?.x) || !Number.isFinite(pose?.y)) {
      throw new Error('pose history: add(t, { x, y, heading? }) needs finite numbers');
    }
    const row = { t, x: pose.x, y: pose.y, heading: pose.heading ?? 0 };
    let i = rows.length;
    while (i > 0 && rows[i - 1].t > t) i--;
    if (i > 0 && rows[i - 1].t === t) rows[i - 1] = row;
    else rows.splice(i, 0, row);
    const cut = rows.at(-1).t - historyMs;
    while (rows.length > 1 && rows[0].t < cut) rows.shift();
  }

  /**
   * The pose at time t, or null if t is outside the history (or in a gap longer than
   * maxGapMs). Exactly at a stored time, that pose.
   */
  function at(t) {
    if (!rows.length || t < rows[0].t || t > rows.at(-1).t) return null;
    let lo = 0, hi = rows.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (rows[m].t <= t) lo = m; else hi = m; }
    const a = rows[lo], b = rows[hi];
    if (a.t === t || a === b) return { x: a.x, y: a.y, heading: a.heading };
    if (b.t === t) return { x: b.x, y: b.y, heading: b.heading };
    if (b.t - a.t > maxGapMs) return null;
    const u = (t - a.t) / (b.t - a.t);
    let dh = b.heading - a.heading;
    dh = Math.atan2(Math.sin(dh), Math.cos(dh));
    return { x: a.x + u * (b.x - a.x), y: a.y + u * (b.y - a.y), heading: a.heading + u * dh };
  }

  /** A point in the camera frame at time t, in world coordinates (null if no pose then). */
  function toWorld(t, p) {
    const q = at(t);
    if (!q) return null;
    const c = Math.cos(q.heading), s = Math.sin(q.heading);
    return { x: q.x + c * p.x - s * p.y, y: q.y + s * p.x + c * p.y };
  }

  /** A world point in the camera frame at time t (null if no pose then). */
  function toCamera(t, p) {
    const q = at(t);
    if (!q) return null;
    const c = Math.cos(q.heading), s = Math.sin(q.heading);
    const dx = p.x - q.x, dy = p.y - q.y;
    return { x: c * dx + s * dy, y: -s * dx + c * dy };
  }

  return {
    add,
    at,
    toWorld,
    toCamera,
    size: () => rows.length,
    reset() { rows = []; },
  };
}
