/**
 * Bounded, read-only directory scan for Lab JSON artifacts.
 *
 * The scan never follows symlinks, never leaves the root, and skips vendored
 * or generated trees. Files are parsed only after a stat size check, so a
 * multi-gigabyte JSON file cannot be pulled into memory by the console.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { classifySchema } from "./schema.js";
export const DEFAULT_MAX_DEPTH = 8;
export const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
/** Directory names pruned at any depth. */
export const SKIPPED_DIRECTORIES = ["node_modules", ".git", "dist", "sbom"];
/** Validate and fill in scan limits. Throws RangeError for invalid values. */
export function resolveScanLimits(limits = {}) {
    const maxDepth = limits.maxDepth ?? DEFAULT_MAX_DEPTH;
    const maxFileBytes = limits.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    if (!Number.isInteger(maxDepth) || maxDepth < 0) {
        throw new RangeError("maxDepth must be a non-negative integer");
    }
    if (!Number.isInteger(maxFileBytes) || maxFileBytes <= 0) {
        throw new RangeError("maxFileBytes must be a positive integer");
    }
    return { maxDepth, maxFileBytes };
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function relativePosix(root, absolute) {
    return relative(root, absolute).split(sep).join("/");
}
function scanFile(state, absolute) {
    let size;
    try {
        const stats = statSync(absolute);
        if (!stats.isFile())
            return;
        size = stats.size;
    }
    catch {
        return;
    }
    if (size > state.limits.maxFileBytes)
        return;
    let parsed;
    try {
        parsed = JSON.parse(readFileSync(absolute, "utf8"));
    }
    catch {
        return;
    }
    if (!isRecord(parsed))
        return;
    const category = classifySchema(parsed.schema);
    if (category === null)
        return;
    const path = relativePosix(state.root, absolute);
    if (path === "" || path.startsWith("../") || path === "..")
        return;
    state.artifacts.push({ path, schema: String(parsed.schema), category, size });
}
function walk(state, directory, depth) {
    if (depth > state.limits.maxDepth)
        return;
    let entries;
    try {
        entries = readdirSync(directory, { withFileTypes: true });
    }
    catch {
        return;
    }
    for (const entry of entries) {
        // Symlinks are skipped outright: following one could leave the root.
        if (entry.isSymbolicLink())
            continue;
        const absolute = join(directory, entry.name);
        if (entry.isDirectory()) {
            if (state.skipped.has(entry.name))
                continue;
            walk(state, absolute, depth + 1);
            continue;
        }
        if (!entry.isFile())
            continue;
        if (!entry.name.toLowerCase().endsWith(".json"))
            continue;
        scanFile(state, absolute);
    }
}
function comparePaths(a, b) {
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}
/** Scan a root directory and return recognized artifacts sorted by path. */
export function scanArtifacts(root, limits = {}) {
    const state = {
        root: resolve(root),
        limits: resolveScanLimits(limits),
        skipped: new Set(SKIPPED_DIRECTORIES),
        artifacts: [],
    };
    walk(state, state.root, 0);
    return state.artifacts.sort(comparePaths);
}
/** Scan a root and build the inventory payload served by /api/artifacts. */
export function buildInventory(root, limits = {}) {
    const absoluteRoot = resolve(root);
    const artifacts = scanArtifacts(absoluteRoot, limits);
    const tally = new Map();
    for (const artifact of artifacts) {
        tally.set(artifact.category, (tally.get(artifact.category) ?? 0) + 1);
    }
    const byCategory = {};
    for (const category of [...tally.keys()].sort()) {
        byCategory[category] = tally.get(category) ?? 0;
    }
    return {
        root: absoluteRoot,
        counts: { total: artifacts.length, byCategory },
        artifacts,
    };
}
