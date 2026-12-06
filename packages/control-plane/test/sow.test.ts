/**
 * The SOW renderer in isolation: no database, no HTTP, no clock.
 *
 * These are the properties the document has to hold before any route is
 * involved — deterministic bytes, a stable hash, a refusal that names every
 * missing field, and escaping at both the Markdown and HTML boundary.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sha256Hex } from "../src/lib/crypto.ts";
import {
  renderSow,
  renderSowHtml,
  SOW_TEMPLATE_ID,
  type SowRenderInput,
} from "../src/pilot/sow.ts";

const INPUT: SowRenderInput = {
  version: 1,
  org: "Acme Robotics",
  contactName: "Dana Diaz",
  target: "acme/actuator-firmware",
  targetKind: "repo",
  scopeSummary:
    "Gate the firmware release pipeline and deliver a signed, offline-verifiable trace for every build.",
  priceBand: "15k_40k",
  deliverables: ["Signed trace bundle per build", "Operator runbook"],
  exclusions: ["Hosted infrastructure"],
  acceptanceCriteria: ["Every release job has a signed trace the auditor accepts"],
  startDate: "2026-12-15",
  endDate: "2027-01-15",
  signers: [
    { name: "Dana Diaz", email: "dana@acme.example", role: "client" },
    { name: "Pilot Legal", email: "legal@dirgha.ai", role: "dirgha" },
  ],
  preparedAt: "2026-12-05T10:00:00.000Z",
};

function render(input: SowRenderInput = INPUT): { markdown: string; sha256: string } {
  const result = renderSow(input);
  assert.equal(result.ok, true, result.ok ? "" : result.message);
  if (!result.ok) throw new Error("unreachable");
  return result.document;
}

describe("pilot SOW renderer", () => {
  it("is deterministic: the same input gives the same Markdown bytes and hash", () => {
    const first = render();
    const second = render({ ...INPUT });
    assert.equal(first.markdown, second.markdown);
    assert.equal(first.sha256, second.sha256);
    assert.equal(first.sha256, sha256Hex(first.markdown));
    assert.match(first.sha256, /^[0-9a-f]{64}$/);
    assert.ok(!first.markdown.includes("\r"), "the canonical snapshot uses LF only");
    assert.ok(first.markdown.includes(`**Template:** ${SOW_TEMPLATE_ID}`));
    assert.ok(first.markdown.includes("**Proposal version:** 1"));
    assert.ok(first.markdown.endsWith("\n"), "a text document ends with one newline");
  });

  it("is deterministic across the HTML rendition too", () => {
    const htmlA = renderSowHtml(render().markdown);
    const htmlB = renderSowHtml(render().markdown);
    assert.equal(htmlA, htmlB);
    assert.equal(sha256Hex(htmlA), sha256Hex(htmlB));
    assert.match(htmlA, /^<!doctype html>/);
    assert.doesNotMatch(htmlA, /<script/i);
  });

  it("refuses every missing or invalid field in one response", () => {
    const refused = renderSow({
      ...INPUT,
      scopeSummary: "",
      priceBand: "lots",
      startDate: "",
      endDate: "2026-12-15",
      acceptanceCriteria: [],
    });
    assert.equal(refused.ok, false);
    if (refused.ok) throw new Error("unreachable");
    assert.deepEqual(refused.fields, ["scopeSummary", "priceBand", "startDate", "acceptanceCriteria"]);
    assert.match(refused.message, /scopeSummary/);
  });

  it("refuses an end date before the start date and an impossible calendar date", () => {
    const reversed = renderSow({ ...INPUT, startDate: "2027-01-15", endDate: "2026-12-15" });
    assert.equal(reversed.ok, false);
    if (reversed.ok) throw new Error("unreachable");
    assert.deepEqual(reversed.fields, ["startDate", "endDate"]);

    const impossible = renderSow({ ...INPUT, startDate: "2026-02-31" });
    assert.equal(impossible.ok, false);
    if (impossible.ok) throw new Error("unreachable");
    assert.deepEqual(impossible.fields, ["startDate"]);
  });

  it("escapes Markdown syntax, raw HTML and link syntax in every value", () => {
    const hostile: SowRenderInput = {
      ...INPUT,
      scopeSummary:
        "Ship <script>alert(1)</script>, [click](javascript:alert(2)) and <img src=x onerror=alert(3)> " +
        "with a pipe | and an ampersand & and a quote \".",
      deliverables: ["<svg onload=alert(4)>", "[x](javascript:alert(5))", "`code` **bold**"],
      exclusions: ["</script><script>alert(6)</script>"],
      acceptanceCriteria: ["<iframe src=javascript:alert(7)>"],
      signers: [{ name: "<img src=x onerror=alert(8)>", email: "dana@acme.example", role: "client" }],
    };
    const document = render(hostile);

    assert.ok(document.markdown.includes("\\<script\\>"), "raw tags are backslash-escaped");
    assert.ok(!document.markdown.includes("<script>"), "no live tag in the Markdown");
    assert.ok(!document.markdown.includes("](javascript:"), "link syntax is escaped, not rendered");

    const html = renderSowHtml(document.markdown);
    assert.doesNotMatch(html, /<script/i);
    assert.doesNotMatch(html, /<svg/i);
    assert.doesNotMatch(html, /<img/i);
    assert.doesNotMatch(html, /<iframe/i);

    const tags = [...html.matchAll(/<[^>]*>/g)].map((match) => match[0]).join("\n");
    assert.doesNotMatch(tags, /[\s"']on[a-z]+\s*=/i, "no event handler attribute");
    assert.doesNotMatch(html, /href\s*=\s*["']?\s*javascript:/i, "no javascript: URL");

    // The text is preserved for the reader, escaped rather than removed.
    assert.ok(html.includes("&lt;script&gt;"));
    assert.ok(html.includes("&amp;"));
    assert.equal(document.sha256, sha256Hex(document.markdown));
  });

  it("renders an explicit None line for an empty exclusion list", () => {
    const document = render({ ...INPUT, exclusions: [] });
    assert.ok(document.markdown.includes("## 5. Out of scope"));
    assert.ok(document.markdown.includes("- None."));
  });
});
