// Perception switches: the opt-in live.* checks on the live models, as plain on/off state.
// No DOM here (tested in test/perception-ui.test.js); controls.js draws the checkboxes.
//
// Each switch only does something where the live driver runs it:
//   needs 'fast' = only with the live local model (it changes how the local detector reads a frame)
//   needs 'slow' = only with the live remote model (it changes the frames sent to the GPU)
//   needs 'any'  = with either live model (both see the moving camera's window)
// requires = another switch that must be on first (turning that one off turns this one off).

/** The moving camera the README measures: 3% odometry scale error, a small random walk, 1 cm jitter. */
export const ROBOT_CAMERA = {
  mode: 'robot',
  odometry: { scale: 0.03, walkM2PerM: 0.0004, jitterM: 0.01 },
  register: { radiusPx: 3 },
};

export const PERCEPTION_SWITCHES = [
  { id: 'scenery', label: 'Scenery map', needs: 'fast',
    note: 'The local model learns what never moves and ignores dark blobs that are scenery.' },
  { id: 'appearance', label: 'Appearance check', needs: 'fast',
    note: 'The local model drops blobs that don\'t look like the ball (no highlight, not round).' },
  { id: 'identity', label: 'Identity from late answers', needs: 'fast', requires: 'scenery',
    note: 'Every blob is tracked; each late answer votes for the one that was there when it was taken.' },
  { id: 'mirror', label: 'Mirror test', needs: 'slow', requires: 'identity',
    note: 'Every other frame goes to the GPU flipped; identity counts only while both views agree.' },
  { id: 'camera', label: 'Moving camera', needs: 'any',
    note: 'The camera rides on the robot and sees a quarter of the world, placed by drifting odometry.' },
];

export const PERCEPTION_OFF = { scenery: false, appearance: false, identity: false, mirror: false, camera: false };

/** Switch state from a config's live section (to paint the checkboxes after a reset). */
export function perceptionState(live = {}) {
  const l = live ?? {};
  return {
    scenery: Boolean(l.sceneryMap),
    appearance: Boolean(l.localAppearance),
    identity: Boolean(l.localIdentity),
    mirror: l.remoteMirror === 'alternate',
    camera: l.camera?.mode === 'robot',
  };
}

/** Apply the dependencies: no identity without the scenery map, no mirror test without identity. */
export function normalizePerception(state) {
  const s = { ...PERCEPTION_OFF, ...state };
  if (!s.scenery) s.identity = false;
  if (!s.identity) s.mirror = false;
  return s;
}

/**
 * Switch state -> a world.setConfig patch. Every key is always written, so turning a switch
 * off really clears it. `remoteLive`: the mirror test only counts when the remote model is
 * live (a simulated remote sensor has no mirrored view), so without it identity stays plain
 * (views: 2 with no mirrored answers would never trust a vote).
 */
export function perceptionPatch(state, { remoteLive = false } = {}) {
  const s = normalizePerception(state);
  const mirror = s.mirror && remoteLive;
  return {
    live: {
      sceneryMap: s.scenery,
      localAppearance: s.appearance,
      localIdentity: s.identity ? (mirror ? { views: 2 } : true) : false,
      remoteMirror: mirror ? 'alternate' : null,
      camera: s.camera ? structuredClone(ROBOT_CAMERA) : null,
    },
  };
}

/**
 * Whether a switch can be used right now, and why not.
 * @returns {{ enabled: boolean, why: string }}
 */
export function perceptionAvailability(id, state, { fastLive = false, slowLive = false } = {}) {
  const sw = PERCEPTION_SWITCHES.find((x) => x.id === id);
  if (!sw) return { enabled: false, why: '' };
  const s = normalizePerception(state);
  if (sw.needs === 'fast' && !fastLive) return { enabled: false, why: 'Needs the live local model.' };
  if (sw.needs === 'slow' && !slowLive) return { enabled: false, why: 'Needs the live remote model.' };
  if (sw.needs === 'any' && !fastLive && !slowLive) return { enabled: false, why: 'Needs a live model.' };
  if (sw.requires && !s[sw.requires]) {
    const req = PERCEPTION_SWITCHES.find((x) => x.id === sw.requires);
    return { enabled: false, why: `Needs ${req.label} on.` };
  }
  // The mirror test also changes identity, which only runs with the live local model.
  if (id === 'mirror' && !fastLive) return { enabled: false, why: 'Needs the live local model too.' };
  return { enabled: true, why: '' };
}
