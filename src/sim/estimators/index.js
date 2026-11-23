import { createNaive } from './naive.js';
import { createInterp } from './interp.js';
import { createExtrap } from './extrap.js';
import { createKfArrival } from './kfArrival.js';
import { createRewind } from './rewind.js';
import { createAdaptive } from './adaptive.js';
import { createDelayed } from './delayed.js';
import { DEFAULTS, mergeConfig } from '../../contracts.js';

const FACTORIES = {
  naive: createNaive,
  interp: createInterp,
  extrap: createExtrap,
  'kf-arrival': createKfArrival,
  rewind: createRewind,
  adaptive: createAdaptive,
  delayed: createDelayed,
};

/**
 * @param {string} id  one of ESTIMATOR_IDS
 * @param {object|(() => object)} [config]  full world config, or a getter for live updates.
 *   A plain object is merged over DEFAULTS, so a partial config is fine.
 */
export function createEstimator(id, config) {
  const make = FACTORIES[id];
  if (!make) throw new Error(`unknown estimator "${id}"`);
  const getConfig = typeof config === 'function' ? config : constant(mergeConfig(DEFAULTS, config ?? {}));
  return make(getConfig);
}

function constant(v) {
  return () => v;
}
