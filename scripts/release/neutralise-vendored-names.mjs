#!/usr/bin/env node
/**
 * neutralise-vendored-names.mjs — build-time neutralisation of vendored source.
 *
 * Copies the vendored upstream tree (`app_server/_upstream`, MIT-licensed
 * `HKUDS/DeepCode`) into a build output directory and rewrites ONLY the
 * human-readable text that names competitor products — source comments, Python
 * docstrings and other *prose* string literals, and prose data files (Markdown
 * / text) — to neutral descriptions. The rewrite is string-only and is
 * restricted to comment/docstring/prose contexts:
 *
 *   - code identifiers, imports, type annotations and single-token string
 *     literals (everything that participates in executable behaviour) are
 *     never touched;
 *   - every copyright / licence header is preserved verbatim, and the upstream
 *     MIT notice (`app_server/_upstream/LICENSE`) is copied byte-for-byte;
 *   - the vendored source in git is never modified — only the build copy is.
 *
 * The source of truth for *what* is a competitor name remains the denylist at
 * `scripts/release/names.denylist.txt` (read via the shared loader in
 * `check-competitor-names.mjs`); this script only supplies the neutral wording
 * with which each name is replaced. It is internal release tooling and, like
 * the denylist, is never shipped.
 *
 * Deterministic and idempotent: output depends only on input, and re-running
 * against already-neutralised output is a no-op. After writing the copy the
 * script re-scans the output with the same denylist + matching as the existing
 * neutral-name scanner and exits non-zero if any denylisted name remains in a
 * shipped path (i.e. any file in the output).
 *
 * Usage:
 *   node scripts/release/neutralise-vendored-names.mjs [options]
 *     --src <dir>       vendored source (default: <repo>/app_server/_upstream)
 *     --out <dir>       output directory (required); receives <out>/app_server/_upstream
 *     --denylist <file> denylist (default: scripts/release/names.denylist.txt)
 *     --json            emit machine-readable report to stdout
 *     --help            show this help
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadDenylist, termRegex } from "./check-competitor-names.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");
export const DEFAULT_SRC = path.join(REPO_ROOT, "app_server", "_upstream");
export const DEFAULT_DENYLIST = path.join(SCRIPT_DIR, "names.denylist.txt");

// Neutral wording for each denylist term. These are human-readable descriptions
// (mirroring the "neutral description" language in docs/release/NAME-POLICY.md),
// never another brand name. Any term absent here, or any future denylist entry,
// falls back to FALLBACK_PHRASE.
export const NEUTRAL_PHRASES = {
  Cursor: "companion IDE",
  "Claude Code": "reference agent",
  Codex: "reference agent",
  Windsurf: "reference agent",
  "GitHub Copilot": "reference agent",
  Copilot: "reference agent",
  Devin: "reference agent",
  Aider: "reference agent",
  Cline: "reference agent",
  Zed: "reference agent",
  Replit: "reference agent",
  Traycer: "reference agent",
  OpenHands: "reference agent",
  "Roo Code": "reference agent",
};
export const FALLBACK_PHRASE = "reference agent";

// Files copied byte-for-byte, never rewritten. These are attribution/licence
// surfaces the charter protects; the upstream MIT notice must survive.
const ATTRIBUTION_BASENAMES = new Set([
  "LICENSE",
  "LICENCE",
  "LICENSE.md",
  "LICENSE.txt",
  "COPYING",
  "COPYRIGHT",
  "NOTICE",
  "AUTHORS",
]);

// Extensions whose whole content is human-readable prose and can be neutralised
// textually. Structured data (JSON/YAML/XML) and everything else is copied
// verbatim: rewriting a JSON key or enum value could alter behaviour, and the
// denylist names do not occur there in this tree.
const PROSE_EXTENSIONS = new Set([".md", ".markdown", ".txt", ".rst"]);

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Mirrors termRegex() in check-competitor-names.mjs (whole-word / whole-phrase,
// case-sensitive, and a `.` in the lookbehind so a qualified member such as
// `sqlite3.Cursor` is not mistaken for the product name).
export function termMatcher(term) {
  const body = escapeRegExp(term).replace(/\s+/g, "\\s+");
  return new RegExp(`(?<![A-Za-z0-9_.])${body}(?![A-Za-z0-9_])`, "g");
}

/** Replaces every denylist term in `text` with its neutral phrase. */
export function neutraliseText(text, terms) {
  return neutraliseTextWithCount(text, terms).text;
}

/** As `neutraliseText`, but also reports how many replacements were made. */
export function neutraliseTextWithCount(text, terms) {
  let out = text;
  let count = 0;
  // Longest terms first so multi-word names ("GitHub Copilot") win over their
  // single-word suffix ("Copilot").
  for (const term of [...terms].sort((a, b) => b.length - a.length)) {
    const replacement = NEUTRAL_PHRASES[term] || FALLBACK_PHRASE;
    const matcher = termMatcher(term);
    let delta = 0;
    out = out.replace(matcher, () => {
      delta += 1;
      return replacement;
    });
    count += delta;
  }
  return { text: out, count };
}

const LICENCE_COMMENT_RE =
  /copyright|permission is hereby|mit license|spdx-license-identifier|all rights reserved|licensed under|redistribut/i;

/**
 * A lightweight Python lexical scanner. Returns the comment ranges and string
 * literal ranges (with their content span and prefix) so the rewrite can be
 * applied only inside comments and prose strings — never to identifiers,
 * imports, or single-token strings. It is deliberately simple and is validated
 * against the real vendored tree by the test suite; it does not need to parse
 * the whole grammar, only to find `#` comments and quote-delimited literals.
 */
export function scanPython(src) {
  const comments = [];
  const strings = [];
  const n = src.length;
  let i = 0;
  while (i < n) {
    const ch = src[i];

    if (ch === "#") {
      let j = i;
      while (j < n && src[j] !== "\n") j += 1;
      comments.push({ start: i, end: j });
      i = j;
      continue;
    }

    if (ch === '"' || ch === "'") {
      // Determine any literal prefix directly before the quote (r/b/u/f).
      let prefixStart = i;
      while (prefixStart > 0 && /[a-zA-Z]/.test(src[prefixStart - 1])) prefixStart -= 1;
      const prefix = src.slice(prefixStart, i);
      const isFString = /f/i.test(prefix);

      const triple = src.startsWith(ch + ch + ch, i);
      const quote = triple ? ch + ch + ch : ch;
      let j = i + quote.length;
      let closed = false;
      while (j < n) {
        if (triple) {
          if (src.startsWith(quote, j)) {
            j += quote.length;
            closed = true;
            break;
          }
        } else {
          if (src[j] === "\\") {
            j += 2;
            continue;
          }
          if (src[j] === ch) {
            j += 1;
            closed = true;
            break;
          }
          if (src[j] === "\n") break; // unterminated single-line literal
        }
        j += 1;
      }
      const end = closed ? j : n;
      strings.push({
        start: i,
        end,
        contentStart: i + quote.length,
        contentEnd: closed ? j - quote.length : n,
        isFString,
      });
      i = end;
      continue;
    }

    i += 1;
  }
  return { comments, strings };
}

/** Rewrites denylist names inside comments and prose string literals only. */
export function neutralisePythonSource(src, terms) {
  const { comments, strings } = scanPython(src);
  const edits = []; // { start, end, replacement }
  let count = 0;

  for (const c of comments) {
    const text = src.slice(c.start, c.end);
    if (LICENCE_COMMENT_RE.test(text)) continue; // preserve copyright headers
    const { text: replaced, count: n } = neutraliseTextWithCount(text, terms);
    if (replaced !== text) {
      edits.push({ start: c.start, end: c.end, replacement: replaced });
      count += n;
    }
  }

  for (const s of strings) {
    if (s.isFString) continue; // f-string content may embed executable expressions
    const text = src.slice(s.contentStart, s.contentEnd);
    // Only rewrite prose strings; a single-token string ("Codex") is code-shaped
    // and is left untouched so identifiers/enum values/behavior strings survive.
    if (!/\s/.test(text)) continue;
    const { text: replaced, count: n } = neutraliseTextWithCount(text, terms);
    if (replaced !== text) {
      edits.push({ start: s.contentStart, end: s.contentEnd, replacement: replaced });
      count += n;
    }
  }

  if (edits.length === 0) return { text: src, changed: false, edits: 0 };

  // Apply edits from the end of the buffer backwards so offsets stay valid.
  let out = src;
  edits.sort((a, b) => b.start - a.start);
  for (const e of edits) out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  return { text: out, changed: true, edits: count };
}

/** Decides how a single file should be transformed, or null to copy verbatim. */
function transformForFile(relPath, contents) {
  if (contents.includes(0)) return null; // binary
  const base = path.basename(relPath);
  if (ATTRIBUTION_BASENAMES.has(base)) return null; // licence / attribution
  if (base === "PROVENANCE.json") return null; // provenance record is verbatim
  const ext = path.extname(relPath).toLowerCase();
  if (ext === ".py") return "python";
  if (PROSE_EXTENSIONS.has(ext)) return "prose";
  return null;
}

function walkFiles(root) {
  const out = [];
  const walk = (relDir) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, relDir), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile() || entry.isSymbolicLink()) out.push(rel);
    }
  };
  walk("");
  return out;
}

/**
 * Copies `src` into `outRoot` preserving the repo-relative path
 * (`app_server/_upstream/...` by default) and neutralises the human-readable
 * text. Returns a report; never mutates `src`.
 */
export function neutraliseTree({
  src = DEFAULT_SRC,
  outRoot,
  denylistPath = DEFAULT_DENYLIST,
}) {
  if (!outRoot) throw new Error("outRoot is required");
  const srcAbs = path.resolve(src);
  const outAbs = path.resolve(outRoot);

  let terms;
  try {
    terms = loadDenylist(denylistPath);
  } catch (err) {
    throw new Error(
      `cannot read denylist ${denylistPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Preserve the repo-relative destination so the copy drops in where the
  // package/import machinery expects it (`<out>/app_server/_upstream`).
  const repoRel = srcAbs.startsWith(REPO_ROOT)
    ? path.relative(REPO_ROOT, srcAbs).split(path.sep).join("/")
    : path.basename(srcAbs);
  const destRoot = path.join(outAbs, repoRel);

  const files = walkFiles(srcAbs);
  const report = {
    src: srcAbs,
    out: destRoot,
    filesCopied: 0,
    filesChanged: 0,
    edits: 0,
    licenceFiles: 0,
    shippingHits: [],
    terms: terms.length,
  };

  for (const rel of files) {
    const abs = path.join(srcAbs, rel);
    let contents;
    try {
      const stat = fs.lstatSync(abs);
      const dest = path.join(destRoot, rel);
      if (stat.isSymbolicLink()) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.symlinkSync(fs.readlinkSync(abs), dest);
        report.filesCopied += 1;
        continue;
      }
      contents = fs.readFileSync(abs);
      const kind = transformForFile(rel, contents);
      if (kind === null) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, contents, { mode: stat.mode & 0o777 });
        if (isLicenceOrAttribution(rel, contents)) report.licenceFiles += 1;
        report.filesCopied += 1;
        continue;
      }
      const text = contents.toString("utf8");
      const result =
        kind === "python"
          ? neutralisePythonSource(text, terms)
          : (() => {
              const r = neutraliseTextWithCount(text, terms);
              return { text: r.text, changed: r.text !== text, edits: r.count };
            })();
      const changed = result.changed;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, result.text, { mode: stat.mode & 0o777 });
      report.filesCopied += 1;
      if (changed) {
        report.filesChanged += 1;
        report.edits += result.edits;
      }
    } catch (err) {
      if (err && err.code === "EISDIR") continue;
      throw err;
    }
  }

  // Verify: the output is itself the "shipped" artifact, so every remaining
  // denylist match is a shipped hit.
  const compiled = terms.map((term) => ({ term, regex: termMatcher(term) }));
  report.shippingHits = scanOutput(destRoot, compiled);
  report.ok = report.shippingHits.length === 0;
  return report;
}

function isLicenceOrAttribution(relPath, contents) {
  if (ATTRIBUTION_BASENAMES.has(path.basename(relPath))) return true;
  const head = contents.toString("utf8").slice(0, 2048);
  return LICENCE_COMMENT_RE.test(head);
}

function scanOutput(root, compiled) {
  const hits = [];
  for (const rel of walkFiles(root)) {
    const abs = path.join(root, rel);
    let buffer;
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size > 5 * 1024 * 1024) continue;
      buffer = fs.readFileSync(abs);
    } catch {
      continue;
    }
    if (buffer.includes(0)) continue;
    const text = buffer.toString("utf8");
    const lines = text.split(/\r?\n/);
    for (let lineNo = 0; lineNo < lines.length; lineNo += 1) {
      for (const { term, regex } of compiled) {
        regex.lastIndex = 0;
        let match;
        while ((match = regex.exec(lines[lineNo])) !== null) {
          hits.push({ file: rel, line: lineNo + 1, term });
          if (match[0].length === 0) regex.lastIndex += 1;
        }
      }
    }
  }
  return hits;
}

/** Asserts upstream attribution survives neutralisation (licence + provenance). */
export function verifyAttribution({ src = DEFAULT_SRC, outRoot, report }) {
  const srcAbs = path.resolve(src);
  const outAbs = path.resolve(outRoot);
  const repoRel = srcAbs.startsWith(REPO_ROOT)
    ? path.relative(REPO_ROOT, srcAbs).split(path.sep).join("/")
    : path.basename(srcAbs);
  const problems = [];
  for (const rel of ["LICENSE", "PROVENANCE.json"]) {
    const a = path.join(srcAbs, rel);
    const b = path.join(outAbs, repoRel, rel);
    if (!fs.existsSync(b)) {
      problems.push(`${rel} missing from neutralised output`);
      continue;
    }
    if (!fs.readFileSync(a).equals(fs.readFileSync(b))) {
      problems.push(`${rel} differs from the vendored source (must be preserved verbatim)`);
    }
  }
  if (report && report.licenceFiles === 0) {
    problems.push("no licence/attribution file was detected in the neutralised output");
  }
  return { ok: problems.length === 0, problems };
}

/**
 * Confirms the repository's attribution surfaces (NOTICE,
 * THIRD_PARTY_NOTICES.md, and the vendored PROVENANCE.json) still cite the
 * upstream project after neutralisation. Neutralisation only rewrites the
 * human-readable prose inside `app_server/_upstream`; these legal/provenance
 * records are never touched, and this check makes that an enforceable gate.
 */
export function verifyRepoAttribution({ src = DEFAULT_SRC } = {}) {
  const problems = [];
  const notices = path.join(REPO_ROOT, "THIRD_PARTY_NOTICES.md");
  const notice = path.join(REPO_ROOT, "NOTICE");
  const provenance = path.join(src, "PROVENANCE.json");

  try {
    const text = fs.readFileSync(notices, "utf8");
    if (!/HKUDS\/DeepCode/.test(text)) {
      problems.push("THIRD_PARTY_NOTICES.md no longer cites the upstream HKUDS/DeepCode project");
    }
    if (!/54f8a5d97aac1a9bd59ec8e3560adca80788cb9e/.test(text)) {
      problems.push("THIRD_PARTY_NOTICES.md no longer cites the pinned upstream commit");
    }
    if (!/MIT License/.test(text)) {
      problems.push("THIRD_PARTY_NOTICES.md no longer states the upstream MIT licence");
    }
  } catch {
    problems.push("cannot read THIRD_PARTY_NOTICES.md");
  }

  try {
    const text = fs.readFileSync(notice, "utf8");
    if (!/THIRD_PARTY_NOTICES\.md/.test(text)) {
      problems.push("NOTICE no longer points at THIRD_PARTY_NOTICES.md");
    }
  } catch {
    problems.push("cannot read NOTICE");
  }

  try {
    const record = JSON.parse(fs.readFileSync(provenance, "utf8"));
    if (record.license !== "MIT") problems.push("PROVENANCE.json licence is not MIT");
    if (!record.commit || !record.source) problems.push("PROVENANCE.json is missing source/commit");
  } catch {
    problems.push("cannot read/parse PROVENANCE.json");
  }

  return { ok: problems.length === 0, problems };
}

const USAGE = `Usage: node scripts/release/neutralise-vendored-names.mjs [options]
  --src <dir>       vendored source (default: <repo>/app_server/_upstream)
  --out <dir>       output directory (required)
  --denylist <file> denylist (default: scripts/release/names.denylist.txt)
  --json            emit machine-readable report to stdout
  --help            show this help
Exit 0 when neutralised with no denylisted name left in the output; 1 otherwise.`;

function parseArgs(argv) {
  const args = { src: DEFAULT_SRC, outRoot: null, denylistPath: DEFAULT_DENYLIST, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--src" || arg === "--out" || arg === "--denylist") {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      if (arg === "--src") args.src = path.resolve(value);
      else if (arg === "--out") args.outRoot = path.resolve(value);
      else args.denylistPath = path.resolve(value);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return args;
}

function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  if (!args.outRoot) {
    console.error(`error: --out is required\n${USAGE}`);
    return 2;
  }

  const report = neutraliseTree({
    src: args.src,
    outRoot: args.outRoot,
    denylistPath: args.denylistPath,
  });
  const attribution = verifyAttribution({ src: args.src, outRoot: args.outRoot, report });
  const repoAttribution = verifyRepoAttribution({ src: args.src });

  if (args.json) {
    process.stdout.write(`${JSON.stringify({ ...report, attribution, repoAttribution }, null, 2)}\n`);
  } else {
    console.error(
      `neutralise-vendored-names: copied ${report.filesCopied} file(s), changed ${report.filesChanged} (${report.edits} edit(s)), ${report.licenceFiles} licence file(s) preserved`,
    );
    for (const hit of report.shippingHits) {
      console.error(`FAIL ${hit.file}:${hit.line}: denylisted term "${hit.term}" remains in output`);
    }
    for (const p of attribution.problems) console.error(`FAIL ${p}`);
    for (const p of repoAttribution.problems) console.error(`FAIL ${p}`);
  }

  if (!report.ok || !attribution.ok || !repoAttribution.ok || report.shippingHits.length > 0) {
    if (!args.json) {
      console.error(
        `neutralise-vendored-names FAILED: ${report.shippingHits.length} remaining denylisted name(s), ${attribution.problems.length + repoAttribution.problems.length} attribution problem(s)`,
      );
    }
    return 1;
  }
  if (!args.json) {
    console.error(`neutralise-vendored-names ok: 0 denylisted names remain, attribution preserved`);
  }
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = main(process.argv.slice(2));
}