#!/usr/bin/env node
/**
 * Cross-surface design-token drift checker. Apache-2.0.
 *
 * Reads the canonical token source in this repo (`design/tokens.json`) and one
 * or more surface token files (CSS custom properties or JSON token trees),
 * then reports, per surface:
 *
 *   missing   canonical tokens the surface does not provide
 *   divergent canonical tokens the surface provides with a different value
 *   extra     surface tokens with no canonical counterpart
 *
 * Surfaces are independent products, so a surface may declare a manifest
 * (`design/surfaces/<name>.json`) that maps local names onto canonical paths,
 * documents intentional local-only tokens, and records canonical tokens that
 * have no counterpart yet. Without a manifest the comparison is purely by
 * name (exact path, then unique dotted suffix).
 *
 * Missing surface files are skipped, never fatal: the same command runs in a
 * checkout where only some products are present.
 *
 * Usage:
 *   node scripts/design-drift.mjs                       # canonical only
 *   node scripts/design-drift.mjs --strict \
 *     --surface desktop=desktop/src/styles/tokens.css \
 *     --manifest desktop=design/surfaces/desktop.json
 *   node scripts/design-drift.mjs --format json \
 *     --surface web=../dirgha-web/src/styles/tokens.css
 *
 * Exit codes: 0 clean (or report-only), 1 drift under --strict, 2 usage/parse
 * error.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const HELP = `design-drift: compare surface design tokens against design/tokens.json

Options:
  --canonical <file>     canonical token source (default design/tokens.json)
  --surface <n>=<file>   surface name and token CSS/JSON file (repeatable)
  --manifest <n>=<file>  per-surface manifest JSON (repeatable)
  --strict              exit 1 when a present surface has missing/divergent/extra
  --format <fmt>        text | json | markdown (default text)
  --include-cli         also compare the canonical cli.* palettes
  --help                show this help
`;

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = {
    canonical: path.join(ROOT, "design", "tokens.json"),
    surfaces: [],
    manifests: new Map(),
    strict: false,
    format: "text",
    includeCli: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[index];
    };
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(HELP);
      process.exit(0);
    } else if (arg === "--canonical") {
      options.canonical = path.resolve(value());
    } else if (arg === "--surface") {
      options.surfaces.push(pair(value(), "--surface"));
    } else if (arg === "--manifest") {
      const [name, file] = pair(value(), "--manifest");
      options.manifests.set(name, path.resolve(file));
    } else if (arg === "--strict") {
      options.strict = true;
    } else if (arg === "--format") {
      options.format = value();
      if (!["text", "json", "markdown"].includes(options.format)) {
        throw new Error(`unknown format: ${options.format}`);
      }
    } else if (arg === "--include-cli") {
      options.includeCli = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  options.surfaces = options.surfaces.map(([name, file]) => [name, path.resolve(file)]);
  return options;
}

function pair(raw, flag) {
  const at = raw.indexOf("=");
  if (at <= 0 || at === raw.length - 1) {
    throw new Error(`${flag} expects <name>=<path>, got ${JSON.stringify(raw)}`);
  }
  return [raw.slice(0, at), raw.slice(at + 1)];
}

// ---------------------------------------------------------------------------
// Token sources
// ---------------------------------------------------------------------------

const ROOT_METADATA = new Set(["name", "version", "description"]);

/** Flattens a JSON token tree to dotted paths. DTCG `$value` wrappers become leaves. */
export function flattenTokens(node, prefix = [], out = new Map()) {
  if (Array.isArray(node)) {
    out.set(prefix.join("."), JSON.stringify(node));
    return out;
  }
  if (node && typeof node === "object") {
    if (Object.hasOwn(node, "$value")) {
      out.set(prefix.join("."), node.$value);
      return out;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key.startsWith("$")) continue;
      if (prefix.length === 0 && ROOT_METADATA.has(key)) continue;
      flattenTokens(value, [...prefix, key], out);
    }
    return out;
  }
  out.set(prefix.join("."), node);
  return out;
}

/** Resolves DTCG `{path.to.token}` aliases in a flat token map. */
export function resolveAliases(tokens) {
  const resolved = new Map();
  const visiting = new Set();
  const resolve = (name) => {
    if (resolved.has(name)) return resolved.get(name);
    const value = tokens.get(name);
    if (typeof value !== "string") return value;
    const match = /^\{([^}]+)\}$/.exec(value.trim());
    if (!match) return value;
    const target = match[1];
    if (!tokens.has(target)) return value; // dangling alias stays visible as drift
    if (visiting.has(target)) return value; // cycle: leave the reference in place
    visiting.add(target);
    const next = resolve(target);
    visiting.delete(target);
    resolved.set(name, next);
    return next;
  };
  return new Map([...tokens.keys()].map((name) => [name, resolve(name)]));
}

/** Reads `--name: value;` custom properties; first declaration wins (the default scheme). */
export function parseCssTokens(text) {
  const css = text.replace(/\/\*[\s\S]*?\*\//g, "");
  const tokens = new Map();
  for (const match of css.matchAll(/--([\w-]+)\s*:\s*([^;{}]+);/g)) {
    const [, name, value] = match;
    if (!tokens.has(name)) tokens.set(name, value.trim());
  }
  return tokens;
}

function readSurface(file) {
  const text = fs.readFileSync(file, "utf8");
  if (/\.json$/i.test(file)) return resolveAliases(flattenTokens(JSON.parse(text)));
  return parseCssTokens(text);
}

// ---------------------------------------------------------------------------
// Normalisation and matching
// ---------------------------------------------------------------------------

/** `fontSizeBase` / `font-size-base` / `--font_size_base` all become `font.size.base`. */
export function normalizeName(name) {
  return String(name)
    .replace(/^--/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/_/g, "-")
    .replace(/-+/g, ".")
    .replace(/\.+/g, ".")
    .replace(/^\.|\.$/g, "");
}

/** Manifest glob (`surface-*`) in the same dotted vocabulary. */
function normalizePattern(pattern) {
  return normalizeName(pattern.replace(/\*/g, "§")).replace(/§/g, "*");
}

function globMatches(pattern, name) {
  const source = normalizePattern(pattern)
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`).test(name);
}

export function normalizeValue(value) {
  let text = value === undefined || value === null ? "" : String(value);
  text = text.trim().replace(/\s+/g, " ");
  text = text.replace(/\s*,\s*/g, ", ");
  text = text.replace(/\(\s+/g, "(").replace(/\s+\)/g, ")");
  text = text.replace(/#[0-9a-fA-F]{6}\b/g, (match) => match.toLowerCase());
  text = text.replace(/#[0-9a-fA-F]{3}\b/g, (match) => {
    const digits = match.slice(1);
    return `#${[...digits].map((digit) => digit + digit).join("")}`.toLowerCase();
  });
  const rgb = /^rgb\(\s*(\d{1,3})\s*[ ,]\s*(\d{1,3})\s*[ ,]\s*(\d{1,3})\s*\)$/i.exec(text);
  if (rgb) {
    text = `#${rgb
      .slice(1)
      .map((channel) => Math.min(255, Number(channel)).toString(16).padStart(2, "0"))
      .join("")}`;
  }
  return text;
}

/** Splits a CSS font stack into family names, dropping `var()` injections. */
export function fontFamilies(value) {
  const text = String(value);
  if (!text.includes(",")) return null;
  if (!/(sans-serif|serif|monospace|system-ui|cursive|fantasy)/i.test(text)) return null;
  return text
    .replace(/var\([^)]*\)/g, "")
    .split(",")
    .map((family) => family.trim().replace(/^["']|["']$/g, "").toLowerCase())
    .filter(Boolean);
}

/**
 * Values are equal when they normalise the same, or when both are font stacks
 * and the canonical families are an in-order prefix of the surface's: a
 * surface may append platform or CJK fallbacks, but not reorder the shared
 * faces.
 */
export function valuesEqual(canonicalValue, surfaceValue) {
  if (normalizeValue(canonicalValue) === normalizeValue(surfaceValue)) return true;
  const canonicalFamilies = fontFamilies(canonicalValue);
  const surfaceFamilies = fontFamilies(surfaceValue);
  if (canonicalFamilies && surfaceFamilies) {
    return (
      canonicalFamilies.length <= surfaceFamilies.length &&
      canonicalFamilies.every((family, index) => family === surfaceFamilies[index])
    );
  }
  return false;
}

function indexCanonical(tokens) {
  const byName = new Map();
  for (const [rawName, value] of tokens) {
    byName.set(normalizeName(rawName), { rawName, value });
  }
  return byName;
}

/**
 * A dotted suffix is not enough on its own: `--hairline: 1px` (a width) must
 * not satisfy `color.hairline` (a colour). Category comes from the canonical
 * root, and the surface value has to look like it belongs to that category.
 */
function categoryOf(name) {
  return name.split(".")[0];
}

function plausible(category, value) {
  const text = normalizeValue(value);
  if (text === "" || /^var\(/.test(text) || /^\{[^}]+\}$/.test(text)) return true;
  switch (category) {
    case "color":
      return /^(#[0-9a-f]{3,8}|rgba?\(|hsla?\(|hwb\(|lab\(|lch\(|oklab\(|oklch\(|color\(|color-mix\(|transparent$|currentcolor$|[a-z]+$)/i.test(
        text,
      ) && !/^\d/.test(text);
    case "radius":
      return /^(0|\d*\.?\d+(px|rem|em|%)?)$/.test(text);
    case "motion":
      return /\d+(ms|s)\b/.test(text) || /^(cubic-bezier|steps|linear|ease)/.test(text);
    case "spacing":
      return /^(0|\d*\.?\d+(px|rem|em|%|ch|vw|vh))$/.test(text);
    case "shadow":
      return text === "none" || /\d+px/.test(text);
    case "typography":
      return true;
    default:
      return true;
  }
}

function matchToken(localName, localValue, canonicalByName, aliases) {
  const name = normalizeName(localName);
  if (aliases.has(name)) return { canonical: aliases.get(name), how: "alias" };
  if (canonicalByName.has(name)) return { canonical: name, how: "exact" };
  const candidates = [...canonicalByName.keys()].filter(
    (key) =>
      key.endsWith(`.${name}`) &&
      plausible(categoryOf(key), canonicalByName.get(key).value) &&
      plausible(categoryOf(key), localValue),
  );
  if (candidates.length === 1) return { canonical: candidates[0], how: "suffix" };
  if (candidates.length > 1) return { ambiguous: candidates };
  return null;
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

function loadManifest(file) {
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  return {
    label: manifest.label,
    aliases: new Map(
      Object.entries(manifest.aliases ?? {}).map(([local, canonical]) => [
        normalizeName(local),
        normalizeName(canonical),
      ]),
    ),
    ignoreCanonical: (manifest.ignoreCanonical ?? []).map((entry) =>
      typeof entry === "string" ? { pattern: entry, reason: "ignored by manifest" } : entry,
    ),
    local: (manifest.local ?? []).map((entry) =>
      typeof entry === "string" ? { pattern: entry, reason: "local by manifest" } : entry,
    ),
  };
}

function compareSurface(name, file, canonicalByName, manifest) {
  const surfaceTokens = readSurface(file);
  const aliases = manifest?.aliases ?? new Map();
  const ignoredCanonical = new Set(
    [...canonicalByName.keys()].filter((canonicalName) =>
      manifest?.ignoreCanonical.some((entry) => globMatches(entry.pattern, canonicalName)),
    ),
  );
  const activeCanonical = new Map(
    [...canonicalByName].filter(([canonicalName]) => !ignoredCanonical.has(canonicalName)),
  );
  const mapped = new Map();
  const extras = [];
  const ambiguous = [];

  for (const [localName, value] of surfaceTokens) {
    const match = matchToken(localName, value, activeCanonical, aliases);
    if (!match) {
      extras.push({ name: normalizeName(localName), rawName: localName, value });
      continue;
    }
    if (match.ambiguous) {
      ambiguous.push({ name: normalizeName(localName), rawName: localName, candidates: match.ambiguous });
      continue;
    }
    if (!canonicalByName.has(match.canonical)) {
      // Alias points at a canonical path that no longer exists: stale alias.
      extras.push({
        name: normalizeName(localName),
        rawName: localName,
        value,
        staleAlias: match.canonical,
      });
      continue;
    }
    if (!mapped.has(match.canonical)) {
      mapped.set(match.canonical, { localName, value, how: match.how });
    }
  }

  const ignored = [];
  const missing = [];
  for (const [canonicalName, { rawName, value }] of canonicalByName) {
    if (mapped.has(canonicalName)) continue;
    const ignore = manifest?.ignoreCanonical.find((entry) =>
      globMatches(entry.pattern, canonicalName),
    );
    if (ignore) {
      ignored.push({ name: canonicalName, rawName, value, reason: ignore.reason });
    } else {
      missing.push({ name: canonicalName, rawName, value });
    }
  }

  const divergent = [];
  for (const [canonicalName, hit] of mapped) {
    const canonicalValue = canonicalByName.get(canonicalName).value;
    if (!valuesEqual(canonicalValue, hit.value)) {
      divergent.push({
        name: canonicalName,
        localName: hit.localName,
        canonical: normalizeValue(canonicalValue),
        surface: normalizeValue(hit.value),
        how: hit.how,
      });
    }
  }

  const allowedExtras = [];
  const unallowed = [];
  for (const extra of extras) {
    const allowance = manifest?.local.find((entry) => globMatches(entry.pattern, extra.name));
    if (allowance) allowedExtras.push({ ...extra, reason: allowance.reason });
    else unallowed.push(extra);
  }

  return {
    name,
    file,
    skipped: false,
    label: manifest?.label ?? name,
    tokenCount: surfaceTokens.size,
    mapped: mapped.size,
    missing,
    divergent,
    extra: unallowed,
    allowedExtra: allowedExtras,
    ignored,
    ambiguous,
  };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function groupByPrefix(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const prefix = entry.name.split(".")[0] || "(root)";
    if (!groups.has(prefix)) groups.set(prefix, []);
    groups.get(prefix).push(entry);
  }
  return groups;
}

function renderText(report) {
  const lines = [];
  lines.push("Dirgha Design token drift");
  lines.push(
    `canonical: ${path.relative(ROOT, report.canonical.file) || report.canonical.file} (${report.canonical.name} v${report.canonical.version}, ${report.canonical.count} tokens)`,
  );
  let drift = 0;
  for (const surface of report.surfaces) {
    lines.push("");
    if (surface.skipped) {
      lines.push(`${surface.label}: skipped (${surface.file} not found)`);
      continue;
    }
    const total =
      surface.missing.length + surface.divergent.length + surface.extra.length;
    drift += total;
    lines.push(
      `${surface.label}: ${surface.tokenCount} tokens, ${surface.mapped} mapped, ${total} drift${surface.ignored.length ? `, ${surface.ignored.length} documented-ignore` : ""}`,
    );
    lines.push(`  file: ${surface.file}`);
    if (surface.missing.length) {
      lines.push(`  missing (${surface.missing.length}): ${surface.missing.map((entry) => entry.rawName).join(", ")}`);
    }
    if (surface.divergent.length) {
      lines.push(`  divergent (${surface.divergent.length}):`);
      for (const entry of surface.divergent) {
        lines.push(
          `    ${entry.name}: canonical ${entry.canonical} vs ${entry.localName} ${entry.surface}`,
        );
      }
    }
    if (surface.extra.length) {
      lines.push(`  extra (${surface.extra.length}):`);
      for (const [prefix, entries] of groupByPrefix(surface.extra)) {
        const names = entries.slice(0, 12).map((entry) => entry.rawName);
        const more = entries.length > 12 ? `, +${entries.length - 12} more` : "";
        lines.push(`    ${prefix}: ${names.join(", ")}${more}`);
      }
    }
    if (surface.ambiguous.length) {
      lines.push(`  ambiguous (${surface.ambiguous.length}): ${surface.ambiguous.map((entry) => `${entry.rawName} → ${entry.candidates.join(" | ")}`).join("; ")}`);
    }
    if (surface.ignored.length) {
      lines.push(`  documented-ignore (${surface.ignored.length}): ${surface.ignored.map((entry) => entry.rawName).join(", ")}`);
    }
  }
  lines.push("");
  lines.push(
    drift === 0
      ? "result: no drift"
      : `result: ${drift} drift item${drift === 1 ? "" : "s"} (${report.strict ? "strict: failing" : "report-only: not failing"})`,
  );
  return `${lines.join("\n")}\n`;
}

function renderMarkdown(report) {
  const lines = [];
  lines.push("# Dirgha Design cross-surface drift report");
  lines.push("");
  lines.push("Generated by `node scripts/design-drift.mjs --format markdown`.");
  lines.push("");
  lines.push(
    `Canonical source: \`${path.relative(ROOT, report.canonical.file)}\` — ${report.canonical.name} v${report.canonical.version}, ${report.canonical.count} tokens.`,
  );
  for (const surface of report.surfaces) {
    lines.push("");
    if (surface.skipped) {
      lines.push(`## ${surface.label}`);
      lines.push("");
      lines.push(`Skipped: \`${surface.file}\` is not present in this checkout.`);
      continue;
    }
    lines.push(`## ${surface.label}`);
    lines.push("");
    lines.push(`Source: \`${surface.file}\` — ${surface.tokenCount} tokens, ${surface.mapped} mapped.`);
    lines.push("");
    lines.push("| bucket | count | tokens |");
    lines.push("| --- | ---: | --- |");
    const row = (bucket, entries) => {
      const names = entries.map((entry) => `\`${entry.rawName}\``);
      const shown = names.slice(0, 30).join(", ");
      const more = names.length > 30 ? `, +${names.length - 30} more` : "";
      lines.push(`| ${bucket} | ${entries.length} | ${shown || "—"}${more} |`);
    };
    row("missing", surface.missing);
    row("divergent", surface.divergent.map((entry) => ({ rawName: `${entry.name} (${entry.canonical} vs ${entry.surface})` })));
    row("extra", surface.extra);
    row("documented-ignore", surface.ignored);
    if (surface.ambiguous.length) row("ambiguous", surface.ambiguous);
  }
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  const options = parseArgs(process.argv.slice(2));

  if (!fs.existsSync(options.canonical)) {
    throw new Error(`canonical token file not found: ${options.canonical}`);
  }
  const canonicalRaw = JSON.parse(fs.readFileSync(options.canonical, "utf8"));
  const canonicalTokens = resolveAliases(flattenTokens(canonicalRaw));
  if (!options.includeCli) {
    for (const name of [...canonicalTokens.keys()]) {
      if (normalizeName(name).startsWith("cli.")) canonicalTokens.delete(name);
    }
  }
  const canonicalByName = indexCanonical(canonicalTokens);

  const surfaces = [];
  for (const [name, file] of options.surfaces) {
    const manifest = options.manifests.has(name)
      ? loadManifest(options.manifests.get(name))
      : null;
    if (!fs.existsSync(file)) {
      surfaces.push({ name, label: manifest?.label ?? name, file, skipped: true });
      continue;
    }
    surfaces.push(compareSurface(name, file, canonicalByName, manifest));
  }

  const report = {
    canonical: {
      file: options.canonical,
      name: canonicalRaw.name ?? path.basename(options.canonical),
      version: canonicalRaw.version ?? "unversioned",
      count: canonicalTokens.size,
    },
    strict: options.strict,
    surfaces,
  };

  const drift = surfaces.some(
    (surface) =>
      !surface.skipped &&
      surface.missing.length + surface.divergent.length + surface.extra.length > 0,
  );

  if (options.format === "json") {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (options.format === "markdown") {
    process.stdout.write(renderMarkdown(report));
  } else {
    process.stdout.write(renderText(report));
  }
  return options.strict && drift ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`design-drift: ${error.message}\n`);
    process.exitCode = 2;
  }
}
