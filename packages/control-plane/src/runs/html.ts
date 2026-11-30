/**
 * The offline HTML record.
 *
 * One self-contained document: no external stylesheet, font, script or image,
 * so it opens from disk with no network. Verdicts are written in words as well
 * as colour, because colour alone is not evidence a human can read — and not
 * evidence a colour-blind reviewer can read either.
 */

import type { RunCommentView, RunRecordView } from "./records.ts";

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const STATUS_WORDS: Record<string, string> = {
  pass: "PASS",
  fail: "FAIL",
  skip: "SKIP",
  blocked: "BLOCKED",
};

function outcomeSentence(run: RunRecordView): string {
  const { counts } = run;
  if (run.outcome === "pass") {
    return `PASSED — ${counts.pass} of ${counts.total} checks passed${counts.skip ? `, ${counts.skip} skipped` : ""}`;
  }
  const parts: string[] = [];
  if (counts.fail) parts.push(`${counts.fail} failed`);
  if (counts.blocked) parts.push(`${counts.blocked} blocked`);
  if (counts.pass) parts.push(`${counts.pass} passed`);
  if (counts.skip) parts.push(`${counts.skip} skipped`);
  return `FAILED — ${parts.join(", ")} of ${counts.total} checks`;
}

function verificationWords(run: RunRecordView): string {
  const verification = run.trace?.verification;
  if (!run.trace) return "No trace bundle attached to this record.";
  if (!verification) return "The trace bundle could not be read, so it was not verified.";
  if (verification.valid) {
    return `VERIFIED — chain and Ed25519 signature check out over ${verification.checkedCount} entries.`;
  }
  const where =
    verification.failedIndex === undefined ? "" : ` at entry ${verification.failedIndex + 1} (index ${verification.failedIndex})`;
  return `NOT VERIFIED${where} — ${verification.reason ?? "the verifier rejected this bundle"}.`;
}

function verdictRows(run: RunRecordView): string {
  if (run.verdicts.length === 0) {
    return `<tr><td colspan="3" class="muted">This record carries no checks.</td></tr>`;
  }
  return run.verdicts
    .map(
      (verdict) => `<tr>
        <td class="status ${escapeHtml(verdict.status)}">${escapeHtml(STATUS_WORDS[verdict.status] ?? verdict.status)}</td>
        <td><code>${escapeHtml(verdict.id)}</code></td>
        <td>${verdict.detail ? escapeHtml(verdict.detail) : `<span class="muted">no detail</span>`}</td>
      </tr>`,
    )
    .join("\n");
}

function traceSection(run: RunRecordView): string {
  const trace = run.trace;
  if (!trace) return "";
  const verification = trace.verification;
  const rows: Array<[string, string]> = [
    ["Valid", verification ? (verification.valid ? "yes" : "no") : "not verified"],
    ["Chain valid", verification ? (verification.chainValid ? "yes" : "no") : "unknown"],
    ["Signature valid", verification ? (verification.signatureValid ? "yes" : "no") : "unknown"],
    ["Entries checked", verification ? String(verification.checkedCount) : "0"],
    ["First bad index", verification?.failedIndex === undefined ? "none" : String(verification.failedIndex)],
    ["Reason", verification?.reason ?? "none"],
    ["Signer fingerprint", typeof trace.document?.signer_key_fingerprint === "string" ? trace.document.signer_key_fingerprint : "unknown"],
    ["Chain head", typeof trace.document?.chainHead === "string" ? trace.document.chainHead : "unknown"],
  ];
  const entries = Array.isArray(trace.document?.entries)
    ? (trace.document?.entries as unknown[]).filter(
        (entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null,
      )
    : [];
  const entryRows = entries
    .map(
      (entry) => `<tr>
        <td>${escapeHtml(entry.seq)}</td>
        <td>${escapeHtml(entry.ts)}</td>
        <td>${escapeHtml(entry.kind)}</td>
        <td><code>${escapeHtml(entry.subject)}</code></td>
        <td class="status ${String(entry.verdict).toLowerCase()}">${escapeHtml(entry.verdict)}</td>
        <td>${escapeHtml(entry.reason)}</td>
      </tr>`,
    )
    .join("\n");

  return `<section>
  <h2>Evidence</h2>
  <p class="verdict ${verification?.valid ? "pass" : "fail"}">${escapeHtml(verificationWords(run))}</p>
  <table>
    <tbody>
      ${rows.map(([label, value]) => `<tr><th>${escapeHtml(label)}</th><td><code>${escapeHtml(value)}</code></td></tr>`).join("\n      ")}
    </tbody>
  </table>
  ${
    entries.length
      ? `<h3>Trace entries</h3>
  <table>
    <thead><tr><th>Seq</th><th>Timestamp</th><th>Kind</th><th>Subject</th><th>Verdict</th><th>Reason</th></tr></thead>
    <tbody>
      ${entryRows}
    </tbody>
  </table>`
      : ""
  }
</section>`;
}

function commentsSection(comments: RunCommentView[]): string {
  if (comments.length === 0) return "";
  const items = comments
    .map(
      (comment) => `<li>
      <div class="meta">${escapeHtml(comment.authorEmail)} · ${escapeHtml(comment.createdAt)} · on ${escapeHtml(
        comment.targetKind === "entry" ? `entry ${comment.targetId}` : "the run",
      )}${comment.resolvedAt ? " · resolved" : ""}</div>
      <div class="body">${escapeHtml(comment.body).replace(/\n/g, "<br>")}</div>
    </li>`,
    )
    .join("\n");
  return `<section>
  <h2>Review comments</h2>
  <ul class="comments">
    ${items}
  </ul>
</section>`;
}

export function renderRunHtml(run: RunRecordView, exportedAt: string): string {
  const artifacts = run.artifacts.length
    ? `<ul class="artifacts">${run.artifacts
        .map((artifact) => `<li><strong>${escapeHtml(artifact.name)}</strong> — <code>${escapeHtml(artifact.path ?? "path withheld")}</code></li>`)
        .join("")}</ul>`
    : `<p class="muted">No artifacts listed.</p>`;

  const transcript = run.transcript
    ? `<pre>${escapeHtml(run.transcript)}</pre>`
    : `<p class="muted">No transcript stored with this record.</p>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(run.title)} — Dirgha run record</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 2.5rem 1.25rem 4rem; background: #f7f7f5; color: #17171a;
         font: 15px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 60rem; margin: 0 auto; }
  h1 { font-size: 1.65rem; margin: 0 0 .35rem; letter-spacing: -.01em; }
  h2 { font-size: 1.05rem; margin: 2.25rem 0 .75rem; text-transform: uppercase; letter-spacing: .08em; color: #52525b; }
  h3 { font-size: .95rem; margin: 1.5rem 0 .5rem; }
  .meta { color: #52525b; font-size: .875rem; }
  .muted { color: #71717a; }
  .verdict { font-weight: 600; margin: .35rem 0 1rem; }
  .verdict.pass { color: #15803d; }
  .verdict.fail { color: #b91c1c; }
  table { width: 100%; border-collapse: collapse; margin: .5rem 0 0; background: #fff; border: 1px solid #e4e4e7; }
  th, td { text-align: left; padding: .5rem .65rem; border-bottom: 1px solid #f0f0f2; vertical-align: top; }
  th { font-weight: 600; color: #3f3f46; width: 12rem; }
  thead th { background: #fafafa; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .85em; word-break: break-all; }
  td.status { font-weight: 700; white-space: nowrap; }
  td.status.pass, .status.allow, .status.approved, .status.info { color: #15803d; }
  td.status.fail, .status.refuse { color: #b91c1c; }
  td.status.blocked, .status.escalate { color: #b45309; }
  td.status.skip { color: #52525b; }
  pre { white-space: pre-wrap; word-break: break-word; background: #fff; border: 1px solid #e4e4e7;
        padding: .85rem; margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: .8rem; max-height: 28rem; overflow: auto; }
  ul.artifacts, ul.comments { margin: 0; padding-left: 1.1rem; }
  ul.comments { list-style: none; padding: 0; }
  ul.comments li { background: #fff; border: 1px solid #e4e4e7; padding: .65rem .8rem; margin-bottom: .5rem; }
  ul.comments .body { margin-top: .25rem; }
  footer { margin-top: 3rem; padding-top: 1rem; border-top: 1px solid #e4e4e7; color: #52525b; font-size: .8125rem; }
  @media (prefers-color-scheme: dark) {
    body { background: #111113; color: #ededf0; }
    .meta, footer, .muted { color: #a1a1aa; }
    table, pre, ul.comments li { background: #1a1a1e; border-color: #2a2a30; }
    thead th { background: #202026; }
    th { color: #d4d4d8; }
    th, td { border-color: #26262c; }
    h2 { color: #a1a1aa; }
    .verdict.pass, td.status.pass { color: #4ade80; }
    .verdict.fail, td.status.fail { color: #f87171; }
    td.status.blocked { color: #fbbf24; }
  }
</style>
</head>
<body>
<main>
  <header>
    <h1>${escapeHtml(run.title)}</h1>
    <p class="meta">Run <code>${escapeHtml(run.id)}</code> · created ${escapeHtml(run.createdAt)} · exported ${escapeHtml(exportedAt)}</p>
  </header>

  <section>
    <h2>Outcome</h2>
    <p class="verdict ${run.outcome}">${escapeHtml(outcomeSentence(run))}</p>
  </section>

  <section>
    <h2>Checks</h2>
    <table>
      <thead><tr><th>Status</th><th>Check</th><th>Detail</th></tr></thead>
      <tbody>
${verdictRows(run)}
      </tbody>
    </table>
  </section>

  ${traceSection(run)}

  <section>
    <h2>Artifacts</h2>
    ${artifacts}
  </section>

  <section>
    <h2>Transcript</h2>
    ${transcript}
  </section>

  ${commentsSection(run.comments ?? [])}

  <footer>
    <p>This file is self-contained: it loads nothing from the network. The trace above is the signed bundle itself, not a screenshot of one — re-verify it offline with
    <code>verifyTraceBundle(trace.document, trace.publicKeyPem)</code> or by posting the same two fields to <code>/api/v1/traces/verify</code>.</p>
  </footer>
</main>
</body>
</html>
`;
}
