#!/usr/bin/env node
/**
 * Deterministic host-side relay evaluator for numeric artifact files.
 *
 * Contract: reads the artifact file at argv[2] (relative to the throwaway
 * evaluation directory, default `artifact.txt`), parses it as a finite number,
 * and prints one JSON line `{ ok, score?, error? }` on stdout.
 */

import { readFileSync } from "node:fs";

const artifactPath = process.argv[2] ?? "artifact.txt";

try {
  const content = readFileSync(artifactPath, "utf8").trim();
  const score = Number(content);
  if (content.length === 0 || !Number.isFinite(score)) {
    console.log(JSON.stringify({ ok: false, error: "not_a_number" }));
  } else {
    console.log(JSON.stringify({ ok: true, score }));
  }
} catch {
  console.log(JSON.stringify({ ok: false, error: "artifact_unreadable" }));
}
