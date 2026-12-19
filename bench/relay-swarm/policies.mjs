/**
 * Scripted, deterministic agent policies for the relay benchmark self-test.
 *
 * These are NOT language models. They encode two behaviours so the real relay
 * loop, runner, workspace hygiene and host evaluator can be exercised offline:
 *
 * - Relay leg policy: a fresh leg inherits only the current best artifact. It
 *   either jumps to a different idea basin (clean-context exploration) or
 *   locally refines the inherited idea toward that idea's center.
 * - Solo policy: one long-running agent keeps its initial idea ("grid_search")
 *   and only local-tweaks x toward that basin's center (lock-in).
 */

import { IDEAS, SEED_ARTIFACT } from "./eval-score.mjs";

export { IDEAS, SEED_ARTIFACT, SEED_SCORE, BEST_KNOWN_SCORE } from "./eval-score.mjs";

export const SEED_JSON = SEED_ARTIFACT;
export const IDEA_NAMES = Object.freeze(Object.keys(IDEAS));

/** Small deterministic PRNG (mulberry32) for reproducible per-run policies. */
export function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * One relay leg: starts from the artifact string seeded by the host, returns
 * the candidate artifact JSON string. Deterministic per (seed, legNumber).
 */
export function relayLegPolicy(seed, legNumber, baseArtifactContent) {
  const rng = makeRng((seed * 1000 + legNumber * 97 + 13) >>> 0);
  const base = JSON.parse(baseArtifactContent);
  const baseIdea = typeof base.idea === "string" && IDEAS[base.idea] ? base.idea : "grid_search";
  const baseX = typeof base.x === "number" && Number.isFinite(base.x) ? base.x : IDEAS[baseIdea].center;

  if (rng() < 0.55) {
    const others = IDEA_NAMES.filter((name) => name !== baseIdea);
    const picked = others[Math.floor(rng() * others.length)];
    return JSON.stringify({ x: IDEAS[picked].center, idea: picked });
  }

  const spec = IDEAS[baseIdea];
  let x = baseX;
  if (x > spec.center) x = Math.max(spec.center, x - spec.step);
  else if (x < spec.center) x = Math.min(spec.center, x + spec.step);
  return JSON.stringify({ x: Number(x.toFixed(4)), idea: baseIdea });
}

/** Solo local step size for one run; deterministic per seed, locked to the initial idea. */
export function soloStepFor(seed) {
  const rng = makeRng((seed * 7919 + 17) >>> 0);
  const factor = 0.85 + 0.3 * rng();
  return IDEAS.grid_search.step * factor;
}

/**
 * Solo arm: one long-running invocation that performs `steps` local tweaks of
 * x inside the initial idea basin and returns the final artifact JSON string.
 */
export function soloPolicy(seed, steps, seedArtifactContent = SEED_JSON) {
  const base = JSON.parse(seedArtifactContent);
  const idea = "grid_search";
  const spec = IDEAS[idea];
  const step = soloStepFor(seed);
  let x = base.x;
  for (let index = 0; index < steps; index += 1) {
    if (x > spec.center) x = Math.max(spec.center, x - step);
    else if (x < spec.center) x = Math.min(spec.center, x + step);
  }
  return JSON.stringify({ x: Number(x.toFixed(4)), idea });
}
