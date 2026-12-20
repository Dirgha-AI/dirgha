/**
 * Human-readable text renderer for a Chief of Staff digest. Pure and
 * deterministic: the same digest document always produces the same bytes.
 */

import type { DigestDocument } from "./types.js";

function fmtCount(value: number | null): string {
  return value === null ? "unavailable" : String(value);
}

function fmtCents(cents: number | null): string {
  return cents === null ? "unavailable" : `$${(cents / 100).toFixed(2)}`;
}

function fmtDelta(value: number | null): string {
  if (value === null) return "unavailable";
  return value > 0 ? `+${value}` : String(value);
}

function unavailableLine(reason: string | null): string {
  return `  unavailable — ${reason ?? "no reason reported"}`;
}

function formatPullRequests(digest: DigestDocument, lines: string[]): void {
  const section = digest.pullRequests;
  lines.push(`Pull requests: ${section.status}`);
  if (section.status === "unavailable" || !section.counts || !section.items) {
    lines.push(unavailableLine(section.reason));
    return;
  }
  const c = section.counts;
  lines.push(
    `  ${c.open} open, ${c.draft} draft, ${c.failingChecks} failing checks, ` +
      `${c.changesRequested} changes requested, ${c.blocked} blocked`,
  );
  if (section.items.length === 0) {
    lines.push("  No open pull requests.");
    return;
  }
  for (const item of section.items) {
    const tags: string[] = [item.state];
    if (item.draft) tags.push("draft");
    const number = item.number !== null ? ` (#${item.number})` : "";
    lines.push(`  - ${item.id}${number} [${tags.join(", ")}] ${item.title}`);
    lines.push(`    link: ${item.url}`);
    const meta: string[] = [];
    if (item.author) meta.push(`author: ${item.author}`);
    meta.push(`review: ${item.reviewDecision}`);
    meta.push(`checks: ${item.checks}`);
    meta.push(`updated: ${item.updatedAt}`);
    lines.push(`    ${meta.join("; ")}`);
    if (item.blocker) lines.push(`    blocker: ${item.blocker}`);
    if (item.relatedRunIds.length > 0) {
      lines.push(`    runs: ${item.relatedRunIds.join(", ")}`);
    }
  }
}

function formatAgentRuns(digest: DigestDocument, lines: string[]): void {
  const section = digest.agentRuns;
  lines.push(`Agent runs: ${section.status}`);
  if (section.status === "unavailable" || !section.counts || !section.items) {
    lines.push(unavailableLine(section.reason));
    return;
  }
  const c = section.counts;
  lines.push(
    `  ${c.total} total, ${c.active} active (${c.running} running, ${c.queued} queued, ` +
      `${c.waitingApproval} waiting approval), ${c.succeeded} succeeded, ${c.failed} failed, ` +
      `${c.blocked} blocked, ${c.cancelled} cancelled`,
  );
  if (section.items.length === 0) {
    lines.push("  No agent runs in this window.");
    return;
  }
  for (const item of section.items) {
    const owner = item.avatarName ?? item.avatarId;
    const summary = item.summary || "(no summary)";
    lines.push(`  - ${item.id} [${item.status}] ${owner}: ${summary}`);
    if (item.url) lines.push(`    link: ${item.url}`);
    const meta: string[] = [`avatar: ${item.avatarId}`, `updated: ${item.updatedAt}`];
    if (item.startedAt) meta.push(`started: ${item.startedAt}`);
    if (item.finishedAt) meta.push(`finished: ${item.finishedAt}`);
    lines.push(`    ${meta.join("; ")}`);
    if (item.blocker) lines.push(`    blocker: ${item.blocker}`);
  }
}

function formatApprovals(digest: DigestDocument, lines: string[]): void {
  const section = digest.approvals;
  lines.push(`Approvals: ${section.status}`);
  if (
    section.status === "unavailable" ||
    !section.counts ||
    !section.pending ||
    !section.decided
  ) {
    lines.push(unavailableLine(section.reason));
    return;
  }
  const c = section.counts;
  lines.push(
    `  ${c.pending} pending, ${c.approved} approved, ${c.denied} denied, ` +
      `${c.expired} expired (${c.decided} decided)`,
  );
  if (section.pending.length === 0) {
    lines.push("  No pending approvals.");
  } else {
    lines.push("  Pending:");
    for (const item of section.pending) {
      lines.push(`  - ${item.id} [pending] ${item.tool} ${item.action} -> ${item.target}`);
      if (item.url) lines.push(`    link: ${item.url}`);
      const meta = [`requested: ${item.requestedAt}`];
      if (item.expiresAt) meta.push(`expires: ${item.expiresAt}`);
      lines.push(`    ${meta.join("; ")}`);
      if (item.note) lines.push(`    note: ${item.note}`);
    }
  }
  if (section.decided.length > 0) {
    lines.push("  Decided:");
    for (const item of section.decided) {
      lines.push(`  - ${item.id} [${item.status}] ${item.tool} ${item.action} -> ${item.target}`);
      if (item.url) lines.push(`    link: ${item.url}`);
      const meta: string[] = [];
      if (item.decidedAt) meta.push(`decided: ${item.decidedAt}`);
      if (item.decidedBy) meta.push(`by: ${item.decidedBy}`);
      if (meta.length > 0) lines.push(`    ${meta.join("; ")}`);
      if (item.note) lines.push(`    note: ${item.note}`);
    }
  }
}

function formatUsage(digest: DigestDocument, lines: string[]): void {
  const section = digest.usage;
  lines.push(`Usage and budget: ${section.status}`);
  if (section.status === "unavailable" || !section.totals || !section.items) {
    lines.push(unavailableLine(section.reason));
    return;
  }
  const t = section.totals;
  if (section.period && (section.period.start || section.period.end)) {
    lines.push(
      `  period: ${section.period.start ?? "unavailable"} -> ${section.period.end ?? "unavailable"}`,
    );
  }
  lines.push(
    `  ${t.budgetedAvatars} budgeted avatars; spend ${fmtCents(t.totalSpentCents)} / ` +
      `${fmtCents(t.totalBudgetCents)}; remaining ${fmtCents(t.remainingCents)}; ` +
      `${t.overBudgetAvatars} over budget`,
  );
  if (section.items.length === 0) {
    lines.push("  No usage records.");
    return;
  }
  for (const item of section.items) {
    const name = item.avatarName ? `${item.avatarName} (${item.avatarId})` : item.avatarId;
    const amount = item.budgetCents > 0
      ? `${fmtCents(item.spentCents)} / ${fmtCents(item.budgetCents)}` +
        (item.overBudget
          ? ` — OVER BUDGET by ${fmtCents(item.spentCents - item.budgetCents)}`
          : ` (remaining ${fmtCents(item.remainingCents)})`)
      : `${fmtCents(item.spentCents)} (no budget cap)`;
    lines.push(`  - ${name}: ${amount}`);
    if (item.url) lines.push(`    link: ${item.url}`);
  }
}

function formatQuestions(digest: DigestDocument, lines: string[]): void {
  const section = digest.questions;
  lines.push(`Open questions: ${section.status}`);
  if (section.status === "unavailable" || !section.counts || !section.items) {
    lines.push(unavailableLine(section.reason));
    return;
  }
  const c = section.counts;
  lines.push(
    `  ${c.open} open, ${c.answered} answered, ${c.closed} closed; ` +
      `${c.blocking} blocking, ${c.needsDecision} need a decision`,
  );
  if (section.items.length === 0) {
    lines.push("  No open questions.");
    return;
  }
  for (const item of section.items) {
    const tags = ["open"];
    if (item.blocking) tags.push("blocking");
    if (item.needsDecision) tags.push("needs decision");
    lines.push(`  - ${item.id} [${tags.join(", ")}] ${item.title}`);
    lines.push(`    link: ${item.url}`);
    const meta: string[] = [];
    if (item.askedBy) meta.push(`asked by: ${item.askedBy}`);
    if (item.owner) meta.push(`owner: ${item.owner}`);
    meta.push(`updated: ${item.updatedAt}`);
    lines.push(`    ${meta.join("; ")}`);
  }
}

function formatBlockers(digest: DigestDocument, lines: string[]): void {
  lines.push(`Blockers: ${fmtCount(digest.summary.blockers)}`);
  if (digest.summary.blockers === null && digest.blockers.length > 0) {
    lines.push("  Known blockers (incomplete because a source is unavailable):");
  }
  if (digest.blockers.length === 0 && digest.summary.blockers === 0) {
    lines.push("  No blockers.");
    return;
  }
  for (const blocker of digest.blockers) {
    lines.push(`  - [${blocker.source}] ${blocker.id}: ${blocker.title} — ${blocker.detail}`);
    if (blocker.url) lines.push(`    link: ${blocker.url}`);
  }
}

function formatDecisions(digest: DigestDocument, lines: string[]): void {
  lines.push(`Decisions needed: ${fmtCount(digest.summary.decisionsNeeded)}`);
  if (digest.summary.decisionsNeeded === null && digest.decisionsNeeded.length > 0) {
    lines.push("  Known decisions (incomplete because a source is unavailable):");
  }
  if (digest.decisionsNeeded.length === 0 && digest.summary.decisionsNeeded === 0) {
    lines.push("  No decisions needed.");
    return;
  }
  for (const decision of digest.decisionsNeeded) {
    const due = decision.dueAt ? ` (due ${decision.dueAt})` : "";
    lines.push(
      `  - [${decision.source}] ${decision.id}: ${decision.title} — ${decision.detail}${due}`,
    );
    if (decision.url) lines.push(`    link: ${decision.url}`);
  }
}

export function formatDigestText(digest: DigestDocument): string {
  const lines: string[] = [];
  lines.push(`Chief of Staff Digest — ${digest.generatedAt}`);
  const window = digest.window.since
    ? `since ${digest.window.since} | until ${digest.window.until}`
    : `all current items | until ${digest.window.until}`;
  lines.push(`Window: ${window}`);
  lines.push(`Schema: ${digest.schemaVersion}`);
  lines.push("");

  lines.push("Summary");
  lines.push(`  Open PRs: ${fmtCount(digest.summary.openPullRequests)}`);
  lines.push(`  Active runs: ${fmtCount(digest.summary.activeRuns)}`);
  lines.push(`  Pending approvals: ${fmtCount(digest.summary.pendingApprovals)}`);
  if (
    digest.summary.budgetSpentCents === null ||
    digest.summary.budgetTotalCents === null ||
    digest.summary.budgetRemainingCents === null
  ) {
    lines.push("  Budget: unavailable");
  } else {
    lines.push(
      `  Budget: ${fmtCents(digest.summary.budgetSpentCents)} / ` +
        `${fmtCents(digest.summary.budgetTotalCents)} ` +
        `(remaining ${fmtCents(digest.summary.budgetRemainingCents)})`,
    );
  }
  lines.push(`  Open questions: ${fmtCount(digest.summary.openQuestions)}`);
  lines.push(`  Blockers: ${fmtCount(digest.summary.blockers)}`);
  lines.push(`  Decisions needed: ${fmtCount(digest.summary.decisionsNeeded)}`);
  lines.push(
    `  Unavailable sources: ${
      digest.summary.unavailableSources.length === 0
        ? "none"
        : digest.summary.unavailableSources.join(", ")
    }`,
  );
  lines.push("");

  if (digest.deltas.status === "no_baseline") {
    lines.push("Deltas: no baseline");
  } else {
    lines.push(`Deltas since ${digest.deltas.baselineAt}:`);
    lines.push(`  Open PRs: ${fmtDelta(digest.deltas.openPullRequests)}`);
    lines.push(`  Active runs: ${fmtDelta(digest.deltas.activeRuns)}`);
    lines.push(`  Pending approvals: ${fmtDelta(digest.deltas.pendingApprovals)}`);
    lines.push(`  Budget spend: ${fmtDelta(digest.deltas.budgetSpentCents)} cents`);
    lines.push(`  Open questions: ${fmtDelta(digest.deltas.openQuestions)}`);
  }
  lines.push("");

  formatPullRequests(digest, lines);
  lines.push("");
  formatAgentRuns(digest, lines);
  lines.push("");
  formatApprovals(digest, lines);
  lines.push("");
  formatUsage(digest, lines);
  lines.push("");
  formatQuestions(digest, lines);
  lines.push("");
  formatBlockers(digest, lines);
  lines.push("");
  formatDecisions(digest, lines);

  return `${lines.join("\n")}\n`;
}
