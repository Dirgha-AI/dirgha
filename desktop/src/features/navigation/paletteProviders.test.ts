import { describe, expect, it, vi } from "vitest";

import type { FileEntry, Thread } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import {
  MAX_FILE_RESULTS,
  createFileSearchProvider,
  createSessionSearchProvider,
  fuzzyScore,
  searchSessions,
  searchWorkspaceFiles,
} from "./paletteProviders";

function fileEntry(path: string, kind: "file" | "directory" = "file"): FileEntry {
  return {
    path,
    name: path.split("/").at(-1) ?? path,
    kind,
    size: 1,
    modifiedAt: null,
    hidden: false,
  };
}

function thread(id: string, title: string, updatedAt: string): Thread {
  return {
    id,
    projectId: "project-1",
    parentThreadId: null,
    title,
    mode: "code",
    status: "idle",
    model: null,
    connectionId: null,
    reasoningEffort: null,
    contextWindow: null,
    accessPresetOverride: null,
    workspacePath: `/workspace/${id}`,
    worktreePath: null,
    createdAt: "2026-12-19T00:00:00Z",
    updatedAt,
    archivedAt: null,
  };
}

describe("fuzzyScore", () => {
  it("ranks exact > prefix > substring > subsequence and rejects misses", () => {
    const exact = fuzzyScore("app", "app")!;
    const prefix = fuzzyScore("app", "app.tsx")!;
    const substring = fuzzyScore("app", "src/app.tsx")!;
    const subsequence = fuzzyScore("agnts", "Agents")!;
    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(substring);
    expect(substring).toBeGreaterThan(subsequence);
    expect(fuzzyScore("zzz", "app.tsx")).toBeNull();
    expect(fuzzyScore("  ", "anything")).toBe(0);
  });
});

describe("searchWorkspaceFiles", () => {
  const entries = [
    fileEntry("src/app.tsx"),
    fileEntry("src/features/app-shell.tsx"),
    fileEntry("README.md"),
    fileEntry("src/app", "directory"),
    fileEntry("docs/application.md"),
  ];

  it("ranks basename matches first and ignores directories", () => {
    const results = searchWorkspaceFiles(entries, "app");
    expect(results.map((result) => result.path)).toEqual([
      "src/app.tsx",
      "src/features/app-shell.tsx",
      "docs/application.md",
    ]);
    expect(results[0].directory).toBe("src");
    expect(results[0].name).toBe("app.tsx");
    expect(results[0].score).toBeGreaterThan(results[1].score);
  });

  it("returns nothing for an empty query and bounds results", () => {
    expect(searchWorkspaceFiles(entries, "   ")).toEqual([]);
    const many = Array.from({ length: 40 }, (_, index) =>
      fileEntry(`src/app-${String(index).padStart(2, "0")}.tsx`),
    );
    expect(searchWorkspaceFiles(many, "app")).toHaveLength(MAX_FILE_RESULTS);
    expect(searchWorkspaceFiles(many, "app", 3)).toHaveLength(3);
  });
});

describe("searchSessions", () => {
  const threads = [
    thread("thread-1", "Recovered task", "2026-12-19T00:00:00Z"),
    thread("thread-2", "Recovered task copy", "2026-12-19T02:00:00Z"),
    thread("thread-3", "Deployment checklist", "2026-12-19T03:00:00Z"),
  ];

  it("matches title, id and workspace path, ranking by score then recency", () => {
    expect(searchSessions(threads, "recovered").map((r) => r.thread.id)).toEqual([
      "thread-1",
      "thread-2",
    ]);
    expect(searchSessions(threads, "thread-3").map((r) => r.thread.id)).toEqual([
      "thread-3",
    ]);
    expect(
      searchSessions(threads, "workspace/thread-2").map((r) => r.thread.id),
    ).toEqual(["thread-2"]);
  });

  it("bounds session results and returns nothing for an empty query", () => {
    expect(searchSessions(threads, "")).toEqual([]);
    expect(searchSessions(threads, "recovered", 1)).toHaveLength(1);
  });

  it("wraps an injectable session provider", async () => {
    const provider = createSessionSearchProvider(threads);
    const results = await provider.search("Recovered");
    expect(results.map((r) => r.thread.id)).toEqual(["thread-1", "thread-2"]);
    expect(await provider.search("   ")).toEqual([]);
  });
});

describe("createFileSearchProvider", () => {
  it("lazily loads file/list once, caches entries, and ranks results", async () => {
    const request = vi.fn(async () => ({
      entries: [
        fileEntry("src/app.tsx"),
        fileEntry("src/features/app-shell.tsx"),
        fileEntry("src", "directory"),
      ],
      truncated: false,
    }));
    const runtime = { request } as unknown as ClientRuntime;
    const provider = createFileSearchProvider(runtime, "thread-1");

    expect(request).not.toHaveBeenCalled();
    const first = await provider.search("app");
    expect(first.map((result) => result.path)).toEqual([
      "src/app.tsx",
      "src/features/app-shell.tsx",
    ]);
    await provider.search("shell");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("file/list", {
      threadId: "thread-1",
      depth: 4,
      limit: 750,
    });
  });

  it("does not cache failures and returns empty without a Session", async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ entries: [fileEntry("src/app.tsx")], truncated: false });
    const runtime = { request } as unknown as ClientRuntime;
    const provider = createFileSearchProvider(runtime, "thread-1");
    await expect(provider.search("app")).rejects.toThrow("offline");
    const recovered = await provider.search("app");
    expect(recovered.map((result) => result.path)).toEqual(["src/app.tsx"]);
    expect(request).toHaveBeenCalledTimes(2);

    const noThreadRequest = vi.fn();
    const noThread = createFileSearchProvider(
      { request: noThreadRequest } as unknown as ClientRuntime,
      null,
    );
    expect(await noThread.search("app")).toEqual([]);
    expect(noThreadRequest).not.toHaveBeenCalled();
  });

  it("returns empty for a blank query without loading the file index", async () => {
    const request = vi.fn();
    const provider = createFileSearchProvider(
      { request } as unknown as ClientRuntime,
      "thread-1",
    );
    expect(await provider.search("   ")).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });
});
