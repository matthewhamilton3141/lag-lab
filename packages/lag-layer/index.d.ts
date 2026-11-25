// Types for lag-layer (hand-written; the code is plain JavaScript in src/).
// Units: time in milliseconds, distance in meters, speed in m/s.

/** One position reading from one sensor. */
export interface Reading {
  /** Which sensor took it. The one named by `authority` is the slow, usually-right one. */
  sensor: string;
  /** When the image was captured (ms, the robot's clock). Not when the answer arrived. */
  tCapture: number;
  x: number;
  y: number;
  /** The sensor's 1-sigma position noise, meters. */
  sigma: number;
  /** Other candidates from the same frame, best first (used when `associate` is on). */
  alts?: { x: number; y: number; score?: number }[];
  /** Which view of the frame the answer was about (identity option `views`): 0 as sent, 1 mirrored. */
  view?: number;
}

export interface Candidate {
  x: number;
  y: number;
  /** Overrides the frame's sigma for this candidate. */
  sigma?: number;
}

export interface Estimate {
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** Rough 1-sigma position uncertainty, meters. */
  sigma: number;
}

export interface LocalCheckOptions {
  mult: number;
  window?: number;
  maxDtMs?: number;
  freshMs?: number;
  muteMs?: number;
  rejoinSigmaM?: number;
  isolate?: null | 'persist' | 'auto';
  [k: string]: unknown;
}

export interface LayerOptions {
  /** 'adaptive' (default): rewind & replay that predicts only as far as it has paid off. */
  estimator?: 'adaptive' | 'rewind' | 'delayed';
  /** Name of the slow, usually-right sensor. null = none. Default 'slow'. */
  authority?: string | null;
  /** Fastest the target can move. 0 = off. Default 6. Set it for your target. */
  maxSpeedMps?: number;
  accelNoise?: number;
  historyMs?: number;
  autoHistory?: { intervals?: number; maxMs?: number } | null;
  delayHorizonMs?: number;
  gateChi2?: number;
  authorityRecover?: number;
  associate?: boolean;
  /** Cross-check of fast readings against the authority. null = off (recommended with identity). */
  localCheck?: LocalCheckOptions | null;
  /** Learn the fast sensor's sigma, e.g. { window: 100 }. Only for a fast side that checks itself. */
  /** No reading for this long (ms): stop extrapolating (zero velocity, sigma keeps growing). */
  maxCoastMs?: number | null;
  learnSigma?: { window?: number; minSamples?: number; maxDtMs?: number; minM?: number; maxM?: number; quantile?: number } | null;
  adaptive?: { prior?: number };
  /** Track identity from late answers. objectWidthM scales its distances. */
  identity?: boolean | (Partial<IdentityOptions> & { objectWidthM?: number });
  /** candidates() without an identity opinion: nearest to the estimate within this. Default Infinity. */
  gateM?: number;
}

export interface IdentityOptions {
  assocM: number;
  assocGrowM: number;
  maxSpeedMps: number;
  velAlpha: number;
  dropMs: number;
  reviveMs: number;
  historyMs: number;
  voteM: number;
  voteSepM: number;
  halfLifeMs: number;
  minVotes: number;
  switchMargin: number;
  mixM: number;
  maxTracks: number;
  waitIfSeveral: boolean;
  absentWeight: number;
  rejectBelow: number;
  /** 2: answers are tagged view 0 / 1 (every other frame mirrored), and identity has an opinion only while answers in different views pick the same track often enough. 0 = off. */
  views: number;
  /** With views: the share of mirror tests that must agree (with the prior below). */
  minConsistency: number;
  /** With views: two answers this close in capture time (ms) make a mirror test. */
  pairMs: number;
  /** With views: the share of contested votes that must go to the track already leading ((lead + 1) / (votes + 2)). */
  minPurity: number;
  /** With views: consistency = (agree + priorAgree) / (tests + priorAgree + priorDisagree). */
  priorAgree: number;
  priorDisagree: number;
}

export interface LayerStats {
  rewinds: number;
  replayed: number;
  dropped: number;
  gated: number;
  recoveries: number;
  implausible: number;
  associated: number;
  identity?: Record<string, number | null>;
}

export interface IdentityTracker {
  opts: IdentityOptions;
  update(t: number, cands: { x: number; y: number }[]): void;
  /** view: with opts.views, which view (0 .. views-1) the answer was about. */
  vote(tCapture: number, x: number, y: number, view?: number): void;
  /** Votes against every track that was inside the answered frame at tCapture. */
  absent(tCapture: number, inside: (p: { x: number; y: number }) => boolean): void;
  /** After update(): whether candidate i's track is known not to be the target. */
  rejected(i: number): boolean;
  /** Index of the target's candidate, -1 if not seen this frame, null if no opinion yet. */
  pick(): number | null;
  reset(): void;
  target(): { id: number; x: number; y: number; score: number } | null;
  tracks(): { id: number; x: number; y: number; score: number }[];
  stats(): Record<string, number | null>;
}

export interface LagLayer {
  /** Feed one reading, at nowMs = when it reached you. Any order, any lateness within the history. */
  push(reading: Reading, nowMs: number): void;
  /** One fast-detector frame with all its candidates (best first). Returns the one used, or null. */
  candidates(sensor: string, tCapture: number, cands: Candidate[], opts: { sigma: number; nowMs?: number }): Candidate | null;
  /** The authority found no target in the frame captured at tCapture; inside(p): was p in that frame. Identity only. */
  absent(tCapture: number, inside: (p: { x: number; y: number }) => boolean): boolean;
  /** Where the target is at nowMs, or null before any reading. */
  estimate(nowMs: number): Estimate | null;
  stats(): LayerStats;
  reset(): void;
  options(): Required<Omit<LayerOptions, 'estimator' | 'identity' | 'gateM' | 'adaptive'>> & { adaptive?: { prior?: number } };
  identity(): IdentityTracker | null;
}

export function createLagLayer(options?: LayerOptions): LagLayer;
export function createIdentityTracker(opts?: Partial<IdentityOptions>): IdentityTracker;
export function identityOptions(identity: true | (Partial<IdentityOptions> & { objectWidthM?: number }), maxSpeedMps: number): Partial<IdentityOptions>;
export const LAYER_DEFAULTS: Required<Omit<LayerOptions, 'estimator' | 'identity' | 'gateM' | 'adaptive'>>;
export const IDENTITY_DEFAULTS: IdentityOptions;
export const IDENTITY_PER_WIDTH: Pick<IdentityOptions, 'assocM' | 'assocGrowM' | 'voteM' | 'voteSepM' | 'mixM'>;

export interface Pose { x: number; y: number; heading?: number }

export interface PoseHistory {
  /** Store the pose at time t (any order; heading in radians, default 0). Throws on a non-finite t. */
  add(t: number, pose: Pose): void;
  /** Interpolated pose at t, or null outside the history or inside a gap longer than maxGapMs. */
  at(t: number): Required<Pose> | null;
  /** A camera-frame point at time t in world coordinates, or null if there is no pose then. */
  toWorld(t: number, p: { x: number; y: number }): { x: number; y: number } | null;
  /** A world point in the camera frame at time t, or null if there is no pose then. */
  toCamera(t: number, p: { x: number; y: number }): { x: number; y: number } | null;
  size(): number;
  reset(): void;
}

export function createPoseHistory(opts?: { historyMs?: number; maxGapMs?: number }): PoseHistory;
