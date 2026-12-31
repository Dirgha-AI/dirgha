// SPDX-License-Identifier: Apache-2.0
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitPullRequestDiff } from "../../../generated/app-server";
import { PullRequestReview } from "../PullRequestReview";
import { PullRequestDiffSource } from "../PullRequestDiffSource";
import { renderHunks } from "../diffSource";
import { makeFakeClient, makePr } from "./fakeGitClient";

afterEach(cleanup);

function props(client = makeFakeClient()) {
  return { client, viewer: "alice", pullRequests: [
    makePr(),
    makePr({ number: 2, title: "Second review", author: "bob", requestedReviewers: ["alice"], htmlUrl: "https://github.test/o/r/pull/2" }),
  ], onRefresh: () => {} };
}

const file: GitPullRequestDiff["files"][number] = {
  path: "src/example.ts", oldPath: null, status: "modified", additions: 1, deletions: 1, categories: ["generated"], binary: false, truncated: false,
  hunks: [{ oldStart: 9, oldLines: 2, newStart: 12, newLines: 2, heading: "function example", lines: [
    { kind: "delete", text: "return \"old\";", oldLine: 9, newLine: null },
    { kind: "add", text: "function example() {", oldLine: null, newLine: 12 },
    { kind: "context", text: "// next", oldLine: 10, newLine: 13 },
  ] }],
};

describe("PullRequestReview", () => {
  it("filters the forge queue and opens the selected PR's real diff", async () => {
    const { client } = props();
    client.pullRequestDiff.mockImplementation(async (number) => {
      const result = await makeFakeClient().pullRequestDiff(number);
      return { ...result, files: result.files.map((file) => ({ ...file, path: `src/pr-${number}.ts` })) };
    });
    render(<PullRequestReview {...props(client)} />);
    expect(await screen.findByText("src/pr-1.ts")).toBeTruthy();
    expect(client.pullRequestDiff).toHaveBeenCalledWith(1);
    fireEvent.change(screen.getByRole("combobox", { name: "Review queue filter" }), { target: { value: "review" } });
    fireEvent.click(screen.getByRole("option", { name: /Second review/ }));
    expect(await screen.findByText("src/pr-2.ts")).toBeTruthy();
    expect(client.pullRequestDiff).toHaveBeenCalledWith(2);
    expect(screen.getByRole("link", { name: "Open review on forge" }).getAttribute("href")).toBe("https://github.test/o/r/pull/2");
    fireEvent.click(screen.getByRole("button", { name: "Split" }));
    expect(screen.getByRole("button", { name: "Split" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Unified" }));
    expect(screen.getByRole("button", { name: "Unified" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("does not let a late PR replace the current selection", async () => {
    const { client } = props();
    let resolveFirst!: (diff: GitPullRequestDiff) => void;
    client.pullRequestDiff.mockImplementationOnce(() => new Promise<GitPullRequestDiff>((resolve) => { resolveFirst = resolve; }));
    client.pullRequestDiff.mockImplementationOnce(async () => makeFakeClient().pullRequestDiff(2));
    render(<PullRequestReview {...props(client)} />);
    await waitFor(() => expect(client.pullRequestDiff).toHaveBeenCalledWith(1));
    fireEvent.click(screen.getByRole("option", { name: /Second review/ }));
    expect(await screen.findByText("desktop/App.tsx")).toBeTruthy();
    const old = await makeFakeClient().pullRequestDiff(1);
    old.files[0].path = "stale.ts";
    resolveFirst(old);
    await Promise.resolve();
    expect(screen.queryByText("stale.ts")).toBeNull();
    expect(screen.getAllByText("desktop/App.tsx").length).toBeGreaterThan(0);
  });

  it("reports an unavailable diff without inventing an empty file list", async () => {
    const { client } = props();
    client.pullRequestDiff.mockRejectedValue(new Error("GitHub is unreachable"));
    render(<PullRequestReview client={client} viewer={null} pullRequests={[makePr()]} onRefresh={() => {}} />);
    expect((await screen.findByRole("alert")).textContent).toContain("GitHub is unreachable");
    expect(screen.queryByRole("option", { name: /desktop\/App/ })).toBeNull();
    expect((screen.getByRole("combobox", { name: "Review queue filter" }) as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getByText(/personal filters are off/)).toBeTruthy();
    client.pullRequestDiff.mockResolvedValue(await makeFakeClient().pullRequestDiff(1));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("desktop/App.tsx")).toBeTruthy();
  });

  it("preserves old/new lines, highlights structural changes, and has valid tables", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { container, rerender } = render(<PullRequestDiffSource file={file} view="unified" />);
      expect(container.querySelector("tbody")?.textContent).toContain("9");
      expect(container.querySelector("tbody")?.textContent).toContain("12");
      const table = container.querySelector("table");
      expect(table?.querySelector('tr[class*="structure"]')).not.toBeNull();
      expect(container.querySelector("table > section, tbody > section, tbody > table")).toBeNull();
      rerender(<PullRequestDiffSource file={file} view="split" />);
      const rows = container.querySelectorAll("tbody tr");
      expect(container.querySelector("table.diff-split")).not.toBeNull();
      expect(rows[0].querySelector(".diff-gutter-delete")?.textContent).toBe("9");
      expect(rows[0].textContent).toContain("return \"old\";");
      expect(rows[0].querySelector(".diff-gutter-insert")?.textContent).toBe("12");
      expect(rows[0].textContent).toContain("function example() {");
      expect(rows[1].querySelector("td.diff-gutter")?.textContent).toBe("10");
      expect(rows[1].querySelectorAll("td.diff-gutter")[1]?.textContent).toBe("13");
      expect(errors).not.toHaveBeenCalled();
    } finally { errors.mockRestore(); }
  });

  it("keeps unusual paths out of generated patches and preserves no-newline notes", () => {
    const path = `src/qu"ote\\slash\n明 @@ -999 +999 @@.ts`;
    const unusual = { ...file, path, hunks: [{ ...file.hunks[0], lines: [
      file.hunks[0].lines[1],
      { kind: "no-newline" as const, text: "\\ No newline at end of file", oldLine: null, newLine: null },
    ] }] };
    const data = renderHunks(unusual);
    expect(data.hunks).toHaveLength(1);
    expect(data.hunks[0].changes).toHaveLength(1);
    expect(data.hunks[0].changes[0].content).toBe("function example() {");
    expect(data.noNewline).toEqual([["\\ No newline at end of file"]]);
    const { container } = render(<PullRequestDiffSource file={unusual} />);
    expect(container.textContent).toContain(path);
    expect(container.textContent).toContain("\\ No newline at end of file");
    expect(container.querySelectorAll("tbody")).toHaveLength(1);
  });

  it("shows a truncated patch fallback instead of presenting a partial hunk as complete", () => {
    render(<PullRequestDiffSource file={{ ...file, truncated: true }} />);
    expect(screen.getByText(/exceeds the inline size limit/)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("converts insert/delete replacement blocks without losing lines", () => {
    const hunk = renderHunks(file).hunks[0];
    expect(hunk.changes.map((change) => [change.type, change.content])).toEqual([
      ["delete", "return \"old\";"], ["insert", "function example() {"], ["normal", "// next"],
    ]);
    const removed = hunk.changes[0];
    const inserted = hunk.changes[1];
    expect(removed.type === "delete" && removed.lineNumber).toBe(9);
    expect(inserted.type === "insert" && inserted.lineNumber).toBe(12);
  });

  it("pairs one-sided split rows without inventing a missing side", () => {
    const [insert] = renderHunks({ path: file.path, hunks: [{
      oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, heading: "", lines: [
        { kind: "add", text: "only", oldLine: null, newLine: 1 },
      ],
    }] }).hunks[0].changes;
    expect(insert.type === "insert" && insert.lineNumber).toBe(1);
    const { container } = render(<PullRequestDiffSource file={{ ...file, hunks: [{
      oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, heading: "", lines: [
        { kind: "add", text: "only", oldLine: null, newLine: 1 },
      ],
    }] }} view="split" />);
    expect(container.querySelector("tr.diff-line-new-only .diff-code-omit")).not.toBeNull();
    expect(container.querySelector(".diff-gutter-insert")?.textContent).toBe("1");
    expect(screen.getByText("only")).toBeTruthy();
  });

  it("keeps binary files visible and offers no fake text", () => {
    render(<PullRequestDiffSource file={{ path: "asset.png", oldPath: "old.png", status: "renamed", additions: 0, deletions: 0, categories: [], binary: true, truncated: false, hunks: [] }} />);
    expect(screen.getByText(/No textual patch is available/)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });
});
