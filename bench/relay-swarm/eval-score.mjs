#!/usr/bin/env node
/**
 * Deterministic host-side evaluator for the solo-vs-relay benchmark.
 *
 * Artifact: JSON `{"x": number, "idea": string}` where `x` is in [0, 100].
 * Each `idea` names a different local basin: a penalized quadratic centered on
 * that idea's local optimum with its own ceiling. Moving `x` within one basin
 * is local hill-climbing; escaping to another basin requires changing `idea`.
 * The global optimum is idea "hybrid" at x = 52, score = 2.0 (minimize).
 *
 * Prints one JSON line `{ ok, score?, error? }` on stdout.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const IDEAS = Object.freeze({
  grid_search: Object.freeze({ center: 76, ceiling: 26, step: 1.2 }),
  greedy: Object.freeze({ center: 80, ceiling: 22, step: 1.5 }),
  coordinate: Object.freeze({ center: 70, ceiling: 18, step: 1.8 }),
  annealing: Object.freeze({ center: 58, ceiling: 8, step: 2.4 }),
  surrogate: Object.freeze({ center: 49, ceiling: 4, step: 3 }),
  hybrid: Object.freeze({ center: 52, ceiling: 2, step: 2 }),
});

export const SEED_ARTIFACT = JSON.stringify({ x: 95, idea: "grid_search" });
export const SEED_SCORE = 206.5;
export const BEST_KNOWN_SCORE = 2;

export function scoreArtifact(artifact) {
  if (typeof artifact !== "object" || artifact === null || Array.isArray(artifact)) {
    return { ok: false, error: "artifact_not_object" };
  }
  const idea = IDEAS[artifact.idea];
  if (!idea) return { ok: false, error: "unknown_idea" };
  const x = artifact.x;
  if (typeof x !== "number" || !Number.isFinite(x) || x < 0 || x > 100) {
    return { ok: false, error: "x_out_of_range" };
  }
  const score = idea.ceiling + 0.5 * (x - idea.center) ** 2;
  return { ok: true, score: Math.round(score * 10000) / 10000 };
}

function main() {
  const artifactPath = process.argv[2] ?? "artifact.txt";
  let content;
  try {
    content = readFileSync(artifactPath, "utf8");
  } catch {
    console.log(JSON.stringify({ ok: false, error: "artifact_unreadable" }));
    return;
  }
  let artifact;
  try {
    artifact = JSON.parse(content);
  } catch {
    console.log(JSON.stringify({ ok: false, error: "artifact_not_json" }));
    return;
  }
  console.log(JSON.stringify(scoreArtifact(artifact)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
