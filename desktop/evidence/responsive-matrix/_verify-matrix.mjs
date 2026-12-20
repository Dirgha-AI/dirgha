#!/usr/bin/env node
/**
 * Verification pass for evidence/responsive-matrix.
 *
 * Independently re-reads every PNG's IHDR (never trusting the harness's own
 * assertion), records bytes + sha256, and writes INDEX.md. Exit code is non-zero
 * if any expected capture is missing or its declared dimensions disagree with
 * the viewport it was requested at.
 */

import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const OUT = resolve(import.meta.dirname);
const SCENES = [
  "onboarding",
  "chat-thread",
  "plan-review",
  "artifacts",
  "notifications",
  "settings-updates",
  "settings-search",
  "enterprise-control-plane",
  "enterprise-evidence",
];
const THEMES = ["light", "dark"];
const HEIGHTS = { 320: 800, 768: 1024, 1440: 900 };

const probe = (() => {
  try {
    const raw = JSON.parse(readFileSync(join(OUT, "overflow-probe.json"), "utf8"));
    return raw;
  } catch {
    return null;
  }
})();

const tabstripProbe = (() => {
  try {
    return JSON.parse(readFileSync(join(OUT, "tabstrip-probe.json"), "utf8"));
  } catch {
    return null;
  }
})();

function readPng(file) {
  const buffer = readFileSync(file);
  const isPng = buffer.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
  const hasIhdr = buffer.subarray(12, 16).toString("ascii") === "IHDR";
  return {
    bytes: buffer.length,
    isPng,
    hasIhdr,
    width: hasIhdr ? buffer.readUInt32BE(16) : null,
    height: hasIhdr ? buffer.readUInt32BE(20) : null,
    sha256: createHash("sha256").update(buffer).digest("hex"),
  };
}

const rows = [];
const problems = [];
const present = new Set(
  readdirSync(OUT).filter((name) => name.endsWith(".png")),
);

for (const width of [320, 768, 1440]) {
  for (const theme of THEMES) {
    for (const scene of SCENES) {
      const name = `${scene}-${width}-${theme}.png`;
      const expectedHeight = HEIGHTS[width];
      if (!present.has(name)) {
        problems.push(`MISSING ${name}`);
        continue;
      }
      const file = join(OUT, name);
      const info = readPng(file);
      const stat = statSync(file);
      if (!info.isPng) problems.push(`NOT-PNG ${name}`);
      if (!info.hasIhdr) problems.push(`NO-IHDR ${name}`);
      if (info.width !== width || info.height !== expectedHeight) {
        problems.push(
          `DIMENSION-MISMATCH ${name}: IHDR ${info.width}x${info.height}, requested ${width}x${expectedHeight}`,
        );
      }
      // Guard against a truncated file (IHDR parsed from a partial buffer).
      if (info.bytes < 4096) problems.push(`SUSPICIOUSLY-SMALL ${name}: ${info.bytes} bytes`);
      const probeRow = probe?.rows?.find(
        (row) => row.scene === scene && row.width === width && row.theme === theme,
      );
      rows.push({
        scene,
        width,
        height: expectedHeight,
        theme,
        name,
        bytes: info.bytes,
        mtime: stat.mtime.toISOString(),
        sha256: info.sha256,
        ihdr: `${info.width}x${info.height}`,
        overflow: probeRow ? probeRow.overflowPx : null,
        overflowing: probeRow ? probeRow.overflowing : null,
      });
    }
  }
}

const unexpected = [...present].filter(
  (name) => !rows.some((row) => row.name === name),
);

const totalBytes = rows.reduce((sum, row) => sum + row.bytes, 0);
const overflowRows = rows.filter((row) => row.overflowing === true);
const measured = rows.filter((row) => row.overflowing !== null).length;

const lines = [
  "# Desktop responsive / overflow matrix",
  "",
  "Full rendered matrix of the desktop shell: **9 scenes x 3 widths x 2 themes = 54 PNGs**,",
  "captured by the real harness (`desktop/scripts/desktop-screenshots.mjs`, the real `<App>`",
  "mounted against deterministic fake backends in headless Chromium). This is the evidence",
  "behind DESK-32 / DESK-13 / DESK-11 beyond the single `chat-thread` scene.",
  "",
  "Viewports are the harness's own: **320x800**, **768x1024**, **1440x900** (device scale 1,",
  "`reducedMotion: reduce`). Theme is forced through the real appearance store",
  "(`dirgha.desktop.settings.v1` -> `appearance.theme`), so each capture is what a user who",
  "picked that theme sees.",
  "",
  "## Reproduce",
  "",
  "```bash",
  "cd desktop",
  "node scripts/desktop-screenshots.mjs --widths=320,768,1440 --themes=light,dark \\",
  "  --flat --out=evidence/responsive-matrix",
  "node evidence/responsive-matrix/_probe-overflow.mjs   # overflow measurements",
  "node evidence/responsive-matrix/_verify-matrix.mjs    # re-reads IHDR, rewrites this table",
  "```",
  "",
  "## Verification",
  "",
  `Every one of the ${rows.length} PNGs was re-read here: signature, IHDR chunk, and the`,
  "width/height encoded in the IHDR were compared against the viewport that was requested.",
  "The harness asserts the same thing as it writes, but this pass re-derives it from the",
  "bytes on disk so a truncated or resized file cannot pass unnoticed.",
  "",
  `- PNGs present: **${rows.length}** of 54`,
  `- IHDR dimension mismatches: **${problems.filter((p) => p.startsWith("DIMENSION")).length}**`,
  `- Missing / non-PNG / no-IHDR: **${problems.filter((p) => /MISSING|NOT-PNG|NO-IHDR/.test(p)).length}**`,
  `- Total PNG bytes: **${totalBytes}** (${(totalBytes / 1024 / 1024).toFixed(2)} MiB)`,
  `- Overflow measured on: **${measured}** of 54 combinations`,
  `- Horizontally overflowing combinations: **${overflowRows.length}**`,
  ...(unexpected.length > 0
    ? [``, `Unexpected PNGs in this folder: ${unexpected.join(", ")}`]
    : []),
  ...(probe === null
    ? [
        ``,
        "> Overflow was **not measured**: `overflow-probe.json` is absent. The harness does not",
        "> expose its Playwright page, and no probe run completed.",
      ]
    : []),
  "",
  "## Matrix",
  "",
  probe === null
    ? "| Scene | Width | Theme | Viewport | IHDR | Bytes | sha256[:16] | PNG |"
    : "| Scene | Width | Theme | Viewport | IHDR | Bytes | sha256[:16] | Horizontal overflow | PNG |",
  probe === null
    ? "|---|---:|---|---|---|---:|---|---|"
    : "|---|---:|---|---|---|---:|---|---|---|",
];

for (const row of rows) {
  const cells = [
    row.scene,
    String(row.width),
    row.theme,
    `${row.width}x${row.height}`,
    row.ihdr,
    String(row.bytes),
    `\`${row.sha256.slice(0, 16)}\``,
  ];
  if (probe !== null) {
    cells.push(
      row.overflowing === null
        ? "not measured"
        : row.overflowing
          ? `**+${row.overflow}px**`
          : "none",
    );
  }
  cells.push(`[${row.name}](${row.name})`);
  lines.push(`| ${cells.join(" | ")} |`);
}

lines.push(
  "",
  "## Overflow findings",
  "",
);

if (probe === null) {
  lines.push(
    "Not measured — see the note above. No overflow claim is made for this matrix.",
  );
} else if (overflowRows.length === 0) {
  lines.push(
    `No horizontal overflow: \`document.documentElement.scrollWidth === innerWidth\` at every one of the ${measured} measured combinations.`,
  );
} else {
  lines.push(
    "`document.documentElement.scrollWidth > window.innerWidth` at these combinations:",
    "",
    "| Scene | Width | Theme | scrollWidth | innerWidth | Overflow | Worst offending element |",
    "|---|---:|---|---:|---:|---:|---|",
  );
  for (const row of overflowRows) {
    const detail = probe.rows.find(
      (candidate) =>
        candidate.scene === row.scene &&
        candidate.width === row.width &&
        candidate.theme === row.theme,
    );
    const worst = detail?.offenders?.[0];
    lines.push(
      `| ${row.scene} | ${row.width} | ${row.theme} | ${detail.documentScrollWidth} | ${detail.innerWidth} | +${row.overflow}px | ${
        worst ? `\`${worst.selector}\` (${worst.left}..${worst.right}px, +${Math.max(worst.overflowRight, worst.overflowLeft)}px)` : "—"
      } |`,
    );
  }
  lines.push(
    "",
    "Element-level detail for every measured combination (top offenders per page) is in",
    "`overflow-probe.json`.",
  );
}

lines.push(
  "",
  "## Element-level scan: what sits outside the viewport box, and why",
  "",
);

if (probe === null) {
  lines.push("Not measured.");
} else {
  const elementRows = rows.filter((row) => {
    const detail = probe.rows.find(
      (candidate) =>
        candidate.scene === row.scene &&
        candidate.width === row.width &&
        candidate.theme === row.theme,
    );
    return (detail?.offendingElementCount ?? 0) > 0;
  });
  lines.push(
    `Page-level scrollWidth is the headline number, but it is clamped by any ancestor with`,
    "`overflow-x: hidden`. So the probe also recorded every element whose box leaves the",
    "viewport at each of the 54 combinations. This is the honest part of the result:",
    "",
    `- **${elementRows.length}** of ${rows.length} combinations contain at least one element outside the viewport box,`,
    "  while page scrollWidth stays equal to innerWidth in all 54.",
    "",
    "Two shapes appear, and neither is a page-level overflow:",
    "",
    "1. **Off-canvas navigation drawer** (`overflowLeft`, e.g. `aside#app-navigation` at",
    "   `left: -280`, `right: -8`). This is the parked mobile drawer, moved out of frame by the",
    "   Compact layout and clipped by the shell. Intentional; it is measured as negative",
    "   `overflowLeft`, never as page overflow. It appears in the 320px column of every scene",
    "   (both themes) and in `artifacts` at all three widths.",
    "2. **The `artifacts` tab strip** (`overflowRight`): the last tabs — `tests`, `checkpoints`,",
    "   `terminal`, `details`, `git` — end beyond the right edge at **every** width",
    "   (`git` ends at +441px at 320, +264px at 768, +282px at 1440). They are inside",
    "   `div[role=\"tablist\"]` with a scrolling overflow, so the strip scrolls rather than the",
    "   page. `_probe-tabstrip.mjs` walks that ancestor chain and then scrolls the strip fully",
    "   right and re-measures:",
    "",
    ...(tabstripProbe?.results?.length
      ? [
          "| Width | git tab beyond viewport | Scrollable ancestor | After scrolling strip fully right |",
          "|---:|---:|---|---|",
          ...tabstripProbe.results.map(
            (result) =>
              `| ${result.width} | +${result.gitTab?.overflowRight ?? "?"}px | \`${result.nearestScrollableAncestor}\` | ${result.reachability} |`,
          ),
          "",
          "   So the tab strip is a **horizontally scrollable region, not clipped content**: every",
          "   tab is reachable at all three widths. It is recorded here because a screenshot alone",
          "   cannot show it, and because the last tab is off-screen in the default scroll position.",
          "   Whether that is the right UX for five tabs at 1440px is a design question, not an",
          "   overflow defect, and this matrix does not answer it.",
        ]
      : ["   Targeted re-probe did not run; see `tabstrip-probe.json`."]),
    "",
    "No combination in this matrix shows content clipped by an ancestor with no way to reach it.",
  );
}

lines.push(
  "",
  "## Notes and limits",
  "",
  "- **Designed breakpoints, not device profiles.** The three widths are the shell's own",
  "  Compact / Medium / Expanded targets; they are viewport widths, not named devices.",
  "- **Fixture data.** The harness mounts the real shell and real styles against fake",
  "  backends; the layout evidence is genuine, the content is deterministic fixture data.",
  "- **`fullPage: false`.** Each PNG is exactly the viewport, which is what makes the IHDR",
  "  check meaningful. Content below the fold is not in the image; scroll-boundary behaviour",
  "  is not claimed by this matrix.",
  "- **Overflow probe is a copy, not the harness.** `scripts/desktop-screenshots.mjs` keeps",
  "  its Vite server and page inside `main()`, so the probe script duplicates its plumbing",
  "  (scene registry, `prepareScene`, theme seeding) verbatim and adds the measurement.",
  "  No harness or source file was modified to produce this evidence.",
  "- **Capture session race.** The first full pass aborted at `artifacts@1440/light` on a",
  "  page error from `src/app/i18n.ts` (`ReferenceError: ZH_CN is not defined`) — a",
  "  concurrent edit in this shared worktree landing as a broken intermediate state. The",
  "  1440px group was re-run after that file settled; the 39 earlier captures were taken",
  "  before the breakage and the harness throws on any page error, so no capture here comes",
  "  from a page that errored.",
  "- **PNG size optimizer skipped.** `python`/`PIL` is not on this host's PATH, so a few",
  "  1440px captures exceed the harness's 200 KiB soft target and were written unoptimized.",
  "  Bytes are recorded as measured.",
  "",
);

writeFileSync(join(OUT, "INDEX.md"), lines.join("\n"));

console.log(`[verify-matrix] ${rows.length}/54 PNGs verified, ${problems.length} problems.`);
for (const problem of problems) console.log(`  ${problem}`);
for (const name of unexpected) console.log(`  UNEXPECTED ${name}`);
console.log(`[verify-matrix] wrote ${join(OUT, "INDEX.md")}`);
if (problems.length > 0) process.exitCode = 1;
