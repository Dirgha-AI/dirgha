#!/usr/bin/env node
/**
 * data-room.mjs — versioned, hash-manifested evidence bundles (T-311).
 *
 * Copies configured sources (deck, pilot evidence, security artefacts,
 * model cards, submissions) into a versioned bundle directory:
 *
 *   <out>/v<timestamp>/<category>/<file>
 *   <out>/v<timestamp>/MANIFEST.json   per-file SHA-256, size, category, source
 *   <out>/v<timestamp>/INDEX.md        human-readable summary
 *
 * Verification re-hashes every bundled file and fails on any size/hash
 * mismatch, missing file, or unlisted file.
 *
 * Secrets are never copied: a simple denylist (.env*, *.key, *.pem,
 * *.p12, *.pfx) excludes them and records the exclusion in the manifest.
 * Missing sources are skipped with an explicit note in MANIFEST.json and
 * INDEX.md — never silently.
 *
 * Usage:
 *   node scripts/data-room.mjs create --config data-room.config.json [--out data-room] [--version v1]
 *   node scripts/data-room.mjs verify <bundleDir>
 *
 * Config format (JSON):
 *   {
 *     "title": "Dirgha data room",
 *     "out": "data-room",
 *     "sources": [
 *       { "category": "deck",          "path": "docs/deck.pdf" },
 *       { "category": "pilots",        "path": "evidence/pilots" },
 *       { "category": "security",      "path": "evidence/security" },
 *       { "category": "model-cards",   "path": "evidence/model-cards" },
 *       { "category": "submissions",   "path": "evidence/submissions" }
 *     ]
 *   }
 * A source may be a file or a directory (copied recursively, preserving
 * paths relative to the source directory). Relative paths resolve against
 * the config file's directory.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MANIFEST_SCHEMA = "dirgha.data-room.v1";
export const MANIFEST_NAME = "MANIFEST.json";
export const INDEX_NAME = "INDEX.md";

/** Basenames / suffixes that must never enter an evidence bundle. */
export function isSecretPath(filePath) {
  const base = path.basename(filePath).toLowerCase();
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (base.endsWith(".key") || base.endsWith(".pem")) return true;
  if (base.endsWith(".p12") || base.endsWith(".pfx")) return true;
  return false;
}

export function sha256File(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function toPosix(p) {
  return p.split(path.sep).join("/");
}

function sanitizeCategory(category) {
  const c = String(category ?? "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(c) || c.includes("..")) {
    throw new Error(`invalid category "${category}" (expected [A-Za-z0-9._-], no "..")`);
  }
  return c;
}

export function normalizeVersion(version, now = new Date()) {
  let v = version ? String(version).trim() : "";
  if (!v) {
    v = now.toISOString().replace(/[:.]/g, "-").replace(/Z$/, "");
  }
  if (!v.startsWith("v")) v = `v${v}`;
  if (!/^v[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v) || v.includes("..")) {
    throw new Error(`invalid version "${version}"`);
  }
  return v;
}

/** Recursively list files under a directory, sorted, as absolute paths. */
function walkFiles(dirAbs) {
  const out = [];
  const entries = fs
    .readdirSync(dirAbs, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const abs = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(abs));
    else if (entry.isFile() || entry.isSymbolicLink()) out.push(abs);
  }
  return out;
}

function normalizeSource(entry) {
  if (typeof entry === "string") return { category: "misc", source: entry };
  if (entry && typeof entry === "object") {
    const source = entry.path ?? entry.source ?? entry.file;
    if (typeof source !== "string" || !source) {
      throw new Error(`source entry missing "path": ${JSON.stringify(entry)}`);
    }
    return { category: sanitizeCategory(entry.category ?? "misc"), source };
  }
  throw new Error(`invalid source entry: ${JSON.stringify(entry)}`);
}

/**
 * Create a versioned bundle.
 * @param {{sources: Array, outRoot: string, version?: string, title?: string,
 *          baseDir?: string, now?: Date}} opts
 * @returns {{bundleDir: string, version: string, manifest: object,
 *            manifestPath: string, indexPath: string}}
 */
export function createBundle({ sources, outRoot, version, title, baseDir, now } = {}) {
  if (!Array.isArray(sources)) throw new Error("createBundle: sources must be an array");
  if (!outRoot) throw new Error("createBundle: outRoot is required");
  const createdAt = (now ?? new Date()).toISOString();
  const ver = normalizeVersion(version, now ?? new Date());
  const root = path.resolve(outRoot);
  const bundleDir = path.join(root, ver);
  if (fs.existsSync(bundleDir)) {
    throw new Error(`bundle already exists: ${bundleDir} (refusing to overwrite evidence)`);
  }
  const base = baseDir ? path.resolve(baseDir) : process.cwd();

  const files = [];
  const missing = [];
  const excluded = [];
  const seenDest = new Map(); // posix bundle-relative path -> source label

  for (const raw of sources) {
    const { category, source } = normalizeSource(raw);
    const sourceAbs = path.resolve(base, source);

    if (!fs.existsSync(sourceAbs)) {
      missing.push({
        category,
        source,
        reason: "missing",
        note: `source not found, skipped: ${source}`,
      });
      continue;
    }

    const stat = fs.statSync(sourceAbs);
    let members; // [{abs, relToSource}]
    if (stat.isDirectory()) {
      members = walkFiles(sourceAbs).map((abs) => ({
        abs,
        relToSource: path.relative(sourceAbs, abs),
      }));
    } else if (stat.isFile()) {
      members = [{ abs: sourceAbs, relToSource: path.basename(sourceAbs) }];
    } else {
      missing.push({
        category,
        source,
        reason: "unsupported",
        note: `source is neither file nor directory, skipped: ${source}`,
      });
      continue;
    }

    for (const { abs, relToSource } of members) {
      const displaySource = stat.isDirectory()
        ? `${source.replace(/[\\/]+$/, "")}/${toPosix(relToSource)}`
        : source;
      if (isSecretPath(abs)) {
        excluded.push({
          category,
          source: displaySource,
          reason: "secret_denylist",
          note: `excluded by secret denylist (.env*, *.key, *.pem, *.p12, *.pfx): ${displaySource}`,
        });
        continue;
      }
      const destRel = toPosix(path.join(category, relToSource));
      if (seenDest.has(destRel)) {
        throw new Error(
          `destination collision: ${destRel} from "${displaySource}" already provided by "${seenDest.get(destRel)}"`,
        );
      }
      seenDest.set(destRel, displaySource);
      const destAbs = path.join(bundleDir, ...destRel.split("/"));
      fs.mkdirSync(path.dirname(destAbs), { recursive: true });
      fs.copyFileSync(abs, destAbs);
      const st = fs.statSync(destAbs);
      files.push({
        path: destRel,
        category,
        source: displaySource,
        sha256: sha256File(destAbs),
        size: st.size,
      });
    }
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  const totalSize = files.reduce((n, f) => n + f.size, 0);
  const manifest = {
    schema: MANIFEST_SCHEMA,
    title: title ?? "Dirgha data room",
    version: ver,
    createdAt,
    files,
    missing,
    excluded,
    stats: {
      fileCount: files.length,
      totalSize,
      missingCount: missing.length,
      excludedCount: excluded.length,
    },
  };

  fs.mkdirSync(bundleDir, { recursive: true });
  const manifestPath = path.join(bundleDir, MANIFEST_NAME);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const indexPath = path.join(bundleDir, INDEX_NAME);
  fs.writeFileSync(indexPath, buildIndexMarkdown(manifest), "utf8");

  return { bundleDir, version: ver, manifest, manifestPath, indexPath };
}

export function buildIndexMarkdown(manifest) {
  const lines = [];
  lines.push(`# ${manifest.title}`, "");
  lines.push(`- Version: \`${manifest.version}\``);
  lines.push(`- Created: ${manifest.createdAt}`);
  lines.push(`- Schema: \`${manifest.schema}\``);
  lines.push(
    `- Files: ${manifest.stats.fileCount} (${manifest.stats.totalSize} bytes) · ` +
      `missing sources noted: ${manifest.stats.missingCount} · ` +
      `secrets excluded: ${manifest.stats.excludedCount}`,
    "",
  );
  lines.push("## Files", "");
  if (manifest.files.length === 0) lines.push("_No files were included._", "");
  else {
    lines.push("| Path | Category | Size (bytes) | SHA-256 | Source |", "|---|---|---:|---|---|");
    for (const f of manifest.files) {
      lines.push(`| \`${f.path}\` | ${f.category} | ${f.size} | \`${f.sha256.slice(0, 16)}…\` | ${f.source} |`);
    }
    lines.push("");
  }
  lines.push("## Missing sources (noted, not included)", "");
  if (manifest.missing.length === 0) lines.push("_None._", "");
  else {
    for (const m of manifest.missing) lines.push(`- ${m.note} (category: ${m.category})`);
    lines.push("");
  }
  lines.push("## Excluded by secret denylist", "");
  if (manifest.excluded.length === 0) lines.push("_None._", "");
  else {
    for (const e of manifest.excluded) lines.push(`- ${e.note}`);
    lines.push("");
  }
  lines.push(
    "## Verify",
    "",
    "```sh",
    `node scripts/data-room.mjs verify <bundle-dir>   # e.g. data-room/${manifest.version}`,
    "```",
    "",
    "Verification re-hashes every file and fails on any mismatch, missing file, or unlisted file.",
    "",
  );
  return lines.join("\n");
}

/**
 * Verify a bundle: re-hash every manifest entry and compare size + SHA-256.
 * Fails on mismatch, missing file, or any unlisted file in the bundle.
 * @returns {{ok: boolean, bundleDir: string, version: string|null,
 *            checked: number, errors: string[]}}
 */
export function verifyBundle(bundleDir) {
  const root = path.resolve(bundleDir ?? "");
  const errors = [];
  const manifestPath = path.join(root, MANIFEST_NAME);
  let manifest = null;
  if (!fs.existsSync(manifestPath)) {
    return {
      ok: false,
      bundleDir: root,
      version: null,
      checked: 0,
      errors: [`missing ${MANIFEST_NAME} in ${root}`],
    };
  }
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    return {
      ok: false,
      bundleDir: root,
      version: null,
      checked: 0,
      errors: [`unparseable ${MANIFEST_NAME}: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
  if (!Array.isArray(manifest.files)) {
    return {
      ok: false,
      bundleDir: root,
      version: manifest.version ?? null,
      checked: 0,
      errors: [`${MANIFEST_NAME} has no files array`],
    };
  }

  const listed = new Set();
  let checked = 0;
  for (const entry of manifest.files) {
    const rel = String(entry.path ?? "");
    if (!rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || rel.split("/").includes("..")) {
      errors.push(`unsafe manifest path: ${JSON.stringify(entry.path)}`);
      continue;
    }
    if (listed.has(rel)) {
      errors.push(`duplicate manifest entry: ${rel}`);
      continue;
    }
    listed.add(rel);
    const abs = path.join(root, ...rel.split("/"));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      errors.push(`missing file: ${rel}`);
      continue;
    }
    checked += 1;
    const st = fs.statSync(abs);
    if (typeof entry.size === "number" && st.size !== entry.size) {
      errors.push(
        `size mismatch: ${rel} (manifest ${entry.size}, actual ${st.size})`,
      );
      continue;
    }
    const actual = sha256File(abs);
    if (actual !== entry.sha256) {
      errors.push(`hash mismatch: ${rel} (manifest ${entry.sha256}, actual ${actual})`);
    }
  }

  if (fs.existsSync(root)) {
    for (const abs of walkFiles(root)) {
      const rel = toPosix(path.relative(root, abs));
      if (rel === MANIFEST_NAME || rel === INDEX_NAME) continue;
      if (!listed.has(rel)) errors.push(`unlisted file in bundle: ${rel}`);
    }
  }

  return {
    ok: errors.length === 0,
    bundleDir: root,
    version: manifest.version ?? null,
    checked,
    errors,
  };
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        args[key] = next;
        i += 1;
      } else args[key] = true;
    } else args._.push(a);
  }
  return args;
}

const USAGE = `Usage:
  node scripts/data-room.mjs create --config <data-room.config.json> [--out <dir>] [--version <vN>]
  node scripts/data-room.mjs verify <bundleDir>`;

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const command = args._[0];

  if (!command || command === "--help" || command === "-h" || command === "help") {
    console.log(USAGE);
    return command ? 0 : 2;
  }

  try {
    if (command === "create") {
      let configPath = args.config;
      if (!configPath) {
        const candidate = path.join(process.cwd(), "data-room.config.json");
        if (fs.existsSync(candidate)) configPath = candidate;
        else throw new Error("create requires --config <path> (or data-room.config.json in cwd)");
      }
      const configAbs = path.resolve(configPath);
      const config = JSON.parse(fs.readFileSync(configAbs, "utf8"));
      if (!Array.isArray(config.sources)) throw new Error(`config ${configAbs} has no "sources" array`);
      const outRoot = args.out ?? config.out ?? "data-room";
      const result = createBundle({
        sources: config.sources,
        outRoot: path.resolve(path.dirname(configAbs), outRoot),
        version: args.version ?? config.version,
        title: args.title ?? config.title,
        baseDir: path.dirname(configAbs),
      });
      const m = result.manifest;
      console.log(`bundle: ${result.bundleDir}`);
      console.log(
        `files: ${m.stats.fileCount} (${m.stats.totalSize} bytes), ` +
          `missing noted: ${m.stats.missingCount}, secrets excluded: ${m.stats.excludedCount}`,
      );
      for (const x of m.missing) console.log(`  MISSING: ${x.note}`);
      for (const x of m.excluded) console.log(`  EXCLUDED: ${x.note}`);
      console.log(`manifest: ${result.manifestPath}`);
      console.log(`index:    ${result.indexPath}`);
      return 0;
    }

    if (command === "verify") {
      const target = args._[1] ?? args.bundle;
      if (!target) throw new Error("verify requires a bundle directory argument");
      const result = verifyBundle(target);
      if (result.ok) {
        console.log(`OK ${result.bundleDir} version=${result.version} checked=${result.checked}`);
        return 0;
      }
      console.error(`FAIL ${result.bundleDir} version=${result.version} checked=${result.checked}`);
      for (const e of result.errors) console.error(`  - ${e}`);
      return 1;
    }

    console.error(`unknown command "${command}"`);
    console.error(USAGE);
    return 2;
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = main();
}
