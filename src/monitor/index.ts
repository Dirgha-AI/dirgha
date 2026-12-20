/**
 * Production/on-call monitor loop (`dirgha monitor`).
 *
 * Deterministic log/alert ingestion → redacted root-cause grouping with burst
 * dedupe → rule-based draft fix proposals staged in isolated git worktrees,
 * gated by an approval record bound to the patch SHA-256. Never auto-pushes.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export * from "./types.js";
export * from "./redact.js";
export * from "./ingest.js";
export * from "./triage.js";
export * from "./fix.js";
