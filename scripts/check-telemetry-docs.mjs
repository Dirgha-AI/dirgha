#!/usr/bin/env node
/**
 * check-telemetry-docs.mjs — keep docs/privacy/CLI-TELEMETRY.md true to the senders.
 *
 * The CLI telemetry page is a trust document: a reader decides whether to opt
 * in from it. It drifts in two directions and both are lies:
 *
 *   - a new sender ships (a module that POSTs somewhere) and the page never
 *     mentions it, so the reader is not told they are being measured;
 *   - the page describes a field, endpoint or flow the code no longer has, so
 *     the reader is told they are measured in a way they are not.
 *
 * The page is the claim, the code is the evidence. Every sender module carries
 * a machine-readable claim in an HTML comment the page renders as nothing:
 *
 *   <!-- telemetry-sender: path=src/telemetry/sender.ts
 *        endpoint=https://t.dirgha.ai/v1/cli gate=opt-in
 *        events=cli_command fields=api_key,event,distinct_id,properties,timestamp
 *        call_sites=src/cli/main.ts:trackCommand -->
 *
 * Checks, all mechanical:
 *
 *   1. every non-test module under the sender roots that performs a network
 *      send has a claim naming exactly that module (new sender -> fail);
 *   2. every claim points at a file that exists and still sends (removed
 *      sender -> fail);
 *   3. the claimed endpoint host appears in the module, and `endpoint=config`
 *      only for a module that reads its endpoint from config;
 *   4. the claimed `fields` cover the literal keys of the module's request
 *      body, and name nothing the module does not contain;
 *   5. every `call_sites` entry exists and mentions the symbol (a documented
 *      flow with no caller -> fail);
 *   6. claimed `events` are event names the module actually accepts, and the
 *      page's prose names each one;
 *   7. the set of hosts the page names equals the set of hosts the senders
 *      use, minus two documented exemptions (the repository link and the
 *      self-hosting example);
 *   8. every backticked repository path in the page resolves, so an "audit it
 *      here" pointer cannot point at a directory that was deleted.
 *
 * `fields=` is exact for the modules listed in EXACT_FIELDS (the envelope the
 * page publishes field by field); for the others it must merely be a superset
 * of the body keys, because a bundle can add a conditional section.
 *
 * Usage:
 *   node scripts/check-telemetry-docs.mjs [--root <dir>] [--json]
 *
 * Exit codes: 0 page and senders agree, 1 drift found, 2 usage error.
 * Apache-2.0.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, "..");
export const DOC_PATH = "docs/privacy/CLI-TELEMETRY.md";

/** Directories that hold outbound senders for the CLI and its companions. */
export const SENDER_ROOTS = [
  "src/telemetry",
  "src/observability",
  "mobile/src/observability",
  "desktop/src/features/telemetry",
];

/** Senders that live outside those directories and still belong to the page. */
export const EXTRA_SENDERS = ["src/cli/update-check.ts"];

/** Modules whose `fields=` claim must equal the body keys exactly. */
const EXACT_FIELDS = new Set(["src/telemetry/sender.ts"]);

/** Request-body literals to read keys from, per module. */
const BODY_ANCHORS = {
  "src/telemetry/sender.ts": /const body = \{/,
  "src/telemetry/crash-report.ts": /function buildBundle\([\s\S]{0,200}?return \{/,
  "src/telemetry/gateway-push.ts": /const body = JSON\.stringify\(\{/,
};

/** Hosts the page may name that no sender in this tree posts to. */
const EXEMPT_DOC_HOSTS = new Map([
  ["github.com", "link to the public repository, not an egress"],
  ["collector.your-corp.example", "self-hosting example URL, not a real host"],
]);

const EGRESS = [
  /\bfetch\s*\(/,
  /\bhttps?\.request\s*\(/,
  /\bhttps?\.get\s*\(/,
  /\bnew\s+WebSocket\s*\(/,
];
const SKIP_DIR = /(^|\/)(node_modules|dist|coverage|\.git|__tests__)(\/|$)/;
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const URL_RE = /https?:\/\/[^\s`)'>"]+/g;
const FENCE_RE = /```[\s\S]*?```/g;
const CLAIM_RE = /<!--\s*telemetry-sender:\s*([\s\S]*?)-->/g;
const BACKTICK_RE = /`([^`\n]+)`/g;

function walk(dir, root, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const rel = path.relative(root, abs).split(path.sep).join("/");
    if (entry.isDirectory()) {
      if (SKIP_DIR.test(rel + "/")) continue;
      walk(abs, root, out);
    } else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !TEST_FILE.test(entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

function read(root, rel) {
  try {
    return fs.readFileSync(path.join(root, rel), "utf8");
  } catch {
    return null;
  }
}

function exists(root, rel) {
  return fs.existsSync(path.join(root, rel));
}

export function performsEgress(text) {
  return EGRESS.some((re) => re.test(text));
}

function hostsIn(text) {
  const hosts = new Set();
  for (const match of text.match(URL_RE) ?? []) {
    try {
      hosts.add(new URL(match).hostname);
    } catch {
      /* not a URL we can parse */
    }
  }
  return hosts;
}

/** Top-level keys of the object literal that opens at `text[openIndex]`. */
export function topLevelKeys(text, openIndex) {
  const keys = [];
  let depth = 0;
  let i = openIndex;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < text.length && text[i] !== quote) {
        if (text[i] === "\\") i += 1;
        i += 1;
      }
      i += 1;
      continue;
    }
    if (ch === "{" || ch === "[" || ch === "(") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === "}" || ch === "]" || ch === ")") {
      depth -= 1;
      i += 1;
      if (depth === 0) break;
      continue;
    }
    if (depth === 1 && /[A-Za-z_$]/.test(ch)) {
      let end = i;
      while (end < text.length && /[\w$]/.test(text[end])) end += 1;
      let after = end;
      while (after < text.length && /\s/.test(text[after])) after += 1;
      if (text[after] === ":") keys.push(text.slice(i, end));
      i = end;
      continue;
    }
    i += 1;
  }
  return keys;
}

export function bodyKeys(text, anchor) {
  if (!anchor) return null;
  const match = anchor.exec(text);
  if (!match) return null;
  const open = match.index + match[0].length - 1;
  return topLevelKeys(text, open);
}

export function parseClaims(docText) {
  const claims = [];
  CLAIM_RE.lastIndex = 0;
  let match;
  while ((match = CLAIM_RE.exec(docText)) !== null) {
    const fields = {};
    for (const token of match[1].trim().split(/\s+/)) {
      const eq = token.indexOf("=");
      if (eq <= 0) continue;
      fields[token.slice(0, eq)] = token.slice(eq + 1);
    }
    const list = (value) =>
      value === undefined || value === "none" || value === ""
        ? []
        : value.split(",").filter(Boolean);
    claims.push({
      raw: match[0],
      path: fields.path ?? "",
      endpoint: fields.endpoint ?? "",
      gate: fields.gate ?? "",
      events: list(fields.events),
      fields: list(fields.fields),
      callSites: list(fields.call_sites),
    });
  }
  return claims;
}

function proseOf(docText) {
  return docText
    .replace(CLAIM_RE, "")
    .replace(FENCE_RE, (block) => block.replace(BACKTICK_RE, ""));
}

export function backtickedPaths(docText) {
  const spans = [];
  const prose = docText.replace(FENCE_RE, "");
  BACKTICK_RE.lastIndex = 0;
  let match;
  while ((match = BACKTICK_RE.exec(prose)) !== null) {
    const span = match[1].trim();
    if (!/^[\w./<>-]+$/.test(span)) continue;
    if (!span.includes("/")) continue;
    if (span.startsWith("~") || span.startsWith("/") || span.startsWith("$")) continue;
    if (span.includes("*") || span.includes("{") || span.includes("<")) continue;
    if (/^https?:/.test(span)) continue;
    spans.push(span);
  }
  return spans;
}

/**
 * Run every check. Pure in (root, docPath, options) so the tests can feed a
 * synthetic tree and a synthetic page.
 */
export function checkTelemetryDocs(options = {}) {
  const root = options.root ?? DEFAULT_ROOT;
  const docPath = options.docPath ?? DOC_PATH;
  const senderRoots = options.senderRoots ?? SENDER_ROOTS;
  const extraSenders = options.extraSenders ?? EXTRA_SENDERS;
  const findings = [];
  const fail = (code, message) => findings.push({ code, message });

  const docText = read(root, docPath);
  if (docText === null) {
    return {
      ok: false,
      findings: [
        { code: "missing-doc", message: `${docPath} does not exist; the readers' page is the claim this gate checks.` },
      ],
      stats: {},
    };
  }

  const claims = parseClaims(docText);
  const claimed = new Set();
  const codeHosts = new Set();
  const modules = [];
  for (const rel of extraSenders) {
    if (!exists(root, rel)) fail("missing-sender", `EXTRA_SENDERS names ${rel}, which does not exist.`);
  }

  for (const dirRel of senderRoots) {
    for (const rel of walk(path.join(root, dirRel), root, [])) {
      const text = read(root, rel);
      if (text === null) continue;
      // A host literal anywhere in these directories is an endpoint claim the
      // page has to cover, even when the send itself lives in another module.
      for (const host of hostsIn(text)) codeHosts.add(host);
      if (!performsEgress(text)) continue;
      modules.push(rel);
    }
  }
  for (const rel of extraSenders) {
    const text = read(root, rel);
    if (text === null) continue;
    modules.push(rel);
    for (const host of hostsIn(text)) codeHosts.add(host);
  }
  const seen = new Set();
  for (const rel of modules) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (!claims.some((claim) => claim.path === rel)) {
      fail(
        "undocumented-sender",
        `${rel} sends over the network but ${docPath} has no claim for it. Document what it sends, to which host, and when it is on, then add ` +
          `<!-- telemetry-sender: path=${rel} endpoint=<host> gate=<when> fields=<body keys> call_sites=<file:symbol> -->`,
      );
    }
  }

  for (const claim of claims) {
    if (!claim.path) {
      fail("malformed-claim", `A telemetry-sender claim has no path=: ${claim.raw}`);
      continue;
    }
    if (claimed.has(claim.path)) fail("duplicate-claim", `${claim.path} has more than one telemetry-sender claim.`);
    claimed.add(claim.path);

    const text = read(root, claim.path);
    if (text === null) {
      fail("stale-sender-claim", `${docPath} documents ${claim.path}, which does not exist. Remove the claim or restore the sender.`);
      continue;
    }
    if (!performsEgress(text)) {
      fail(
        "stale-sender-claim",
        `${docPath} documents ${claim.path} as a sender, but that module no longer performs a network send. Remove or rewrite the claim.`,
      );
    }

    if (claim.endpoint === "config") {
      if (!/endpoint/i.test(text)) {
        fail("endpoint-drift", `${claim.path} claims endpoint=config, but the module never reads an endpoint from config.`);
      }
    } else {
      const host = hostsIn(claim.endpoint).values().next().value;
      if (!host) {
        fail("malformed-claim", `${claim.path} claim has no usable endpoint= value: ${claim.endpoint}`);
      } else if (!text.includes(host)) {
        fail("endpoint-drift", `${claim.path} claims endpoint host ${host}, which does not appear in the module.`);
      }
    }

    if (claim.fields.length > 0) {
      const keys = bodyKeys(text, BODY_ANCHORS[claim.path]);
      if (keys && keys.length > 0) {
        const missing = keys.filter((key) => !claim.fields.includes(key));
        if (missing.length > 0) {
          fail("field-drift", `${claim.path} sends fields the claim omits: ${missing.join(", ")}. Add them to the claim and to the page.`);
        }
        if (EXACT_FIELDS.has(claim.path)) {
          const extra = claim.fields.filter((field) => !keys.includes(field));
          if (extra.length > 0) {
            fail("field-drift", `${docPath} documents fields ${claim.path} does not send: ${extra.join(", ")}.`);
          }
        }
      }
      const absent = claim.fields.filter((field) => !new RegExp(`\\b${field}\\b`).test(text));
      if (absent.length > 0) {
        fail("field-drift", `${claim.path} claim names fields the module does not contain: ${absent.join(", ")}.`);
      }
    }

    if (claim.events.length > 0) {
      const prose = proseOf(docText);
      for (const event of claim.events) {
        if (!text.includes(event)) {
          fail("event-drift", `${claim.path} claim lists event ${event}, which the module no longer accepts.`);
        }
        if (!prose.includes(event)) {
          fail("event-drift", `${docPath} claims ${claim.path} can send ${event}, but the page prose never names it.`);
        }
      }
    }

    if (claim.callSites.length === 0) {
      fail("missing-call-site", `${claim.path} claim has no call_sites=; a documented flow needs the file that triggers it, or "none" with prose saying nothing calls it.`);
    }
    for (const site of claim.callSites) {
      const colon = site.indexOf(":");
      const file = colon === -1 ? site : site.slice(0, colon);
      const symbol = colon === -1 ? "" : site.slice(colon + 1);
      const siteText = read(root, file);
      if (siteText === null) {
        fail("stale-call-site", `${claim.path} claim names call site ${file}, which does not exist.`);
        continue;
      }
      if (symbol && !siteText.includes(symbol)) {
        fail("stale-call-site", `${claim.path} claim names ${file}:${symbol}, but ${file} no longer mentions ${symbol}.`);
      }
    }
  }

  const prose = proseOf(docText);
  const docHosts = hostsIn(prose);
  for (const host of docHosts) {
    if (EXEMPT_DOC_HOSTS.has(host)) continue;
    if (!codeHosts.has(host)) {
      fail(
        "stale-endpoint-claim",
        `${docPath} names ${host} as an endpoint, but no sender in ${senderRoots.join(", ")} or ${extraSenders.join(", ")} uses it.`,
      );
    }
  }
  for (const host of codeHosts) {
    if (!docHosts.has(host)) {
      fail("undocumented-endpoint", `A sender posts to ${host}, but ${docPath} never names that host in prose.`);
    }
  }

  for (const span of backtickedPaths(docText)) {
    const candidates = [span, path.join(path.dirname(docPath), span)];
    if (!candidates.some((candidate) => fs.existsSync(path.join(root, candidate)))) {
      fail("dead-path", `${docPath} points at ${span}, which does not exist in the repository. Point at a real file or drop the claim.`);
    }
  }

  return {
    ok: findings.length === 0,
    findings,
    stats: {
      doc: docPath,
      senders: [...seen].sort(),
      claims: claims.length,
      hosts: [...codeHosts].sort(),
    },
  };
}

function main(argv) {
  const argRoot = argv.indexOf("--root");
  const root = argRoot === -1 ? DEFAULT_ROOT : path.resolve(argv[argRoot + 1]);
  if (argRoot !== -1 && !argv[argRoot + 1]) {
    process.stderr.write("usage: node scripts/check-telemetry-docs.mjs [--root <dir>] [--json]\n");
    return 2;
  }
  const result = checkTelemetryDocs({ root });
  if (argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.ok) {
    process.stdout.write(
      `check-telemetry-docs: ${result.stats.claims} documented sender(s), ${result.stats.hosts.length} host(s) — page and code agree\n`,
    );
  } else {
    process.stdout.write(`check-telemetry-docs: ${result.findings.length} drift(s) in ${result.stats.doc}\n`);
    for (const finding of result.findings) {
      process.stdout.write(`  x [${finding.code}] ${finding.message}\n`);
    }
  }
  return result.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
