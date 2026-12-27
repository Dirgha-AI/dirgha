/**
 * Tests for scripts/check-vuln-window.mjs — the vulnerability-response window
 * drift gate.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CANONICAL, REQUIRED_DOCS, checkText, checkVulnWindow, main } from "../check-vuln-window.mjs";

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "dirgha-vuln-window-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeDocs(root, overrides = {}) {
  for (const doc of REQUIRED_DOCS) {
    const content = overrides[doc] ?? `# Policy\n\nOur response targets are ${CANONICAL}.\n`;
    const absolute = join(root, doc);
    mkdirSync(join(absolute, ".."), { recursive: true });
    writeFileSync(absolute, content);
  }
}

test("a clean tree passes", (t) => {
  const root = tempRoot(t);
  writeDocs(root);
  const result = checkVulnWindow(root);
  assert.deepEqual(result.findings, []);
  assert.equal(result.scanned >= REQUIRED_DOCS.length, true);
});

test("a required doc missing the canonical sentence fails", (t) => {
  const root = tempRoot(t);
  writeDocs(root, { "SUPPORT.md": "# Support\n\nSecurity reports: we reply when we can.\n" });
  const result = checkVulnWindow(root);
  assert.ok(result.findings.some((finding) => finding.file === "SUPPORT.md" && finding.rule === "missing-canonical"));
});

test("a missing required doc fails", (t) => {
  const root = tempRoot(t);
  writeDocs(root);
  rmSync(join(root, "SECURITY.md"));
  const result = checkVulnWindow(root);
  assert.ok(result.findings.some((finding) => finding.file === "SECURITY.md" && finding.rule === "missing-doc"));
});

test("a conflicting 24h/72h window in a vulnerability sentence fails", (t) => {
  const root = tempRoot(t);
  writeDocs(root);
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(
    join(root, "docs", "security.md"),
    "Security reports: we acknowledge on business days within 24 hours and triage within 72 hours.\n",
  );
  const result = checkVulnWindow(root);
  const conflicts = result.findings.filter((finding) => finding.rule === "conflicting-window");
  assert.equal(conflicts.length, 2);
  assert.ok(conflicts.some((finding) => finding.message.includes("24 hours")));
  assert.ok(conflicts.some((finding) => finding.message.includes("72 hours")));
});

test("a conflicting window wrapped across lines is still caught", () => {
  const findings = checkText("Security reports: we acknowledge on business days\nwithin 24 hours and triage within 72 hours.\n");
  assert.equal(findings.length, 2);
  assert.equal(findings[0].line, 1);
});

test("unrelated 24-hour windows are ignored", () => {
  assert.deepEqual(checkText("The daily backup interval is 24 hours and the cache TTL is 24h.\n"), []);
  assert.deepEqual(checkText("Completed idempotency records live for 24h by default.\n"), []);
  assert.deepEqual(checkText(`Our response targets are ${CANONICAL}.\n`), []);
});

test("code fences are ignored", () => {
  const text = "```\nWe acknowledge within 24 hours and triage within 72 hours.\n```\n";
  assert.deepEqual(checkText(text), []);
});

test("CLI exits 0 clean, 1 on findings, 2 on usage errors", (t) => {
  const root = tempRoot(t);
  writeDocs(root);
  assert.equal(main(["--root", root]), 0);
  assert.equal(main(["--root", root, "--json"]), 0);
  writeFileSync(join(root, "SUPPORT.md"), "# Support\n\nSecurity reports: acknowledgement within 24 hours.\n");
  assert.equal(main(["--root", root]), 1);
  assert.equal(main(["--bogus"]), 2);
  assert.equal(main(["--help"]), 0);
});
