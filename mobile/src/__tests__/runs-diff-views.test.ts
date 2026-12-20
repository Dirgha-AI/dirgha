import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseUnifiedDiff, summarizeDiff } from "../diff";
import { createRunStore, type RunSummary } from "../runs";
import {
  describeConnection,
  renderConnectionBanner,
  renderDiffReview,
  renderMobileShell,
  renderRunList,
} from "../views";

const SAMPLE_DIFF = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,4 +1,5 @@
 import { run } from "./run";
-const retries = 1;
+const retries = 3;
+const timeoutMs = 1500;
 export function main() {
   return run(retries);
 }
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+export const created = true;
+export const ready = true;
diff --git a/src/old.ts b/src/old.ts
deleted file mode 100644
--- a/src/old.ts
+++ /dev/null
@@ -1,1 +0,0 @@
-export const legacy = true;
`;

function mount(): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  return container;
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("unified diff parser", () => {
  it("parses multiple files, hunks, statuses and line numbers", () => {
    const files = parseUnifiedDiff(SAMPLE_DIFF);
    expect(files).toHaveLength(3);
    expect(files[0]).toMatchObject({
      path: "src/app.ts",
      status: "modified",
      additions: 2,
      deletions: 1,
    });
    expect(files[0].hunks).toHaveLength(1);
    expect(files[0].hunks[0].lines).toEqual([
      { kind: "context", text: 'import { run } from "./run";', oldLine: 1, newLine: 1 },
      { kind: "del", text: "const retries = 1;", oldLine: 2 },
      { kind: "add", text: "const retries = 3;", newLine: 2 },
      { kind: "add", text: "const timeoutMs = 1500;", newLine: 3 },
      { kind: "context", text: "export function main() {", oldLine: 3, newLine: 4 },
      { kind: "context", text: "  return run(retries);", oldLine: 4, newLine: 5 },
      { kind: "context", text: "}", oldLine: 5, newLine: 6 },
    ]);
    expect(files[1]).toMatchObject({
      path: "src/new.ts",
      status: "added",
      additions: 2,
      deletions: 0,
    });
    expect(files[2]).toMatchObject({
      path: "src/old.ts",
      status: "deleted",
      additions: 0,
      deletions: 1,
    });
    expect(summarizeDiff(files)).toEqual({ files: 3, additions: 4, deletions: 2 });
  });

  it("handles empty diffs and binary markers", () => {
    expect(parseUnifiedDiff("")).toEqual([]);
    const binary = parseUnifiedDiff(
      "diff --git a/img.png b/img.png\nBinary files a/img.png and b/img.png differ\n",
    );
    expect(binary).toHaveLength(1);
    expect(binary[0].binary).toBe(true);
  });
});

describe("run store", () => {
  const initial: RunSummary[] = [
    { id: "run-1", title: "Fix parser", status: "running", updatedAt: "2026-12-19T10:00:00.000Z" },
    { id: "run-2", title: "Add tests", status: "queued", updatedAt: "2026-12-19T09:00:00.000Z" },
  ];

  it("applies live run events and rejects duplicates", () => {
    let clock = Date.parse("2026-12-19T12:00:00.000Z");
    const store = createRunStore(initial, { now: () => clock });
    const snapshots: number[] = [];
    store.subscribe((snapshot) => snapshots.push(snapshot.runs.length));

    expect(
      store.applyEvent({
        id: "e-1",
        event: "run.status",
        data: '{"runId":"run-1","status":"waiting_approval"}',
      }),
    ).toBe(true);
    expect(store.getRun("run-1")?.status).toBe("waiting_approval");
    expect(store.getRun("run-1")?.lastEventId).toBe("e-1");
    expect(store.getSnapshot().lastEventId).toBe("e-1");

    // Same event id replayed: ignored.
    expect(
      store.applyEvent({
        id: "e-1",
        event: "run.status",
        data: '{"runId":"run-1","status":"failed"}',
      }),
    ).toBe(false);
    expect(store.getRun("run-1")?.status).toBe("waiting_approval");

    // Cursor carried in the payload also dedupes.
    expect(
      store.applyEvent({
        event: "run.diff",
        data: '{"cursor":"c-9","id":"run-1","additions":12,"deletions":3}',
      }),
    ).toBe(true);
    expect(store.getRun("run-1")).toMatchObject({ additions: 12, deletions: 3 });
    expect(
      store.applyEvent({
        event: "run.diff",
        data: '{"cursor":"c-9","id":"run-1","additions":99,"deletions":99}',
      }),
    ).toBe(false);
    expect(store.getRun("run-1")?.additions).toBe(12);

    // New run created by an event.
    clock = Date.parse("2026-12-19T12:05:00.000Z");
    expect(
      store.applyEvent({
        id: "e-2",
        event: "run.created",
        data: '{"id":"run-3","title":"Ship mobile","status":"queued"}',
      }),
    ).toBe(true);
    expect(store.getRun("run-3")).toMatchObject({
      title: "Ship mobile",
      status: "queued",
      updatedAt: "2026-12-19T12:05:00.000Z",
    });

    expect(store.list({ status: "queued" }).map((run) => run.id)).toEqual(["run-2", "run-3"]);
    expect(store.list({ query: "mobile" }).map((run) => run.id)).toEqual(["run-3"]);
    expect(snapshots.length).toBeGreaterThan(0);
  });

  it("marks cached data stale while offline", () => {
    const store = createRunStore(initial);
    expect(store.getSnapshot().stale).toBe(false);
    store.setOnline(false);
    expect(store.getSnapshot().stale).toBe(true);
    store.setOnline(true);
    expect(store.getSnapshot().stale).toBe(false);
  });
});

describe("mobile views", () => {
  it("renders the run list with live status, selection and ARIA labels", () => {
    const container = mount();
    const selected: string[] = [];
    const runs: RunSummary[] = [
      {
        id: "run-1",
        title: "Fix parser",
        status: "running",
        updatedAt: "10:00",
        branch: "feat/mobile",
        additions: 4,
        deletions: 1,
      },
      { id: "run-2", title: "Add tests", status: "waiting_approval", updatedAt: "09:00" },
    ];
    renderRunList(
      container,
      { runs, selectedRunId: "run-1", online: true, streamStatus: "open" },
      { onSelectRun: (id) => selected.push(id) },
    );

    const section = container.querySelector('section[aria-label="Runs"]');
    expect(section).not.toBeNull();
    const buttons = container.querySelectorAll<HTMLButtonElement>(".m4-run-item");
    expect(buttons).toHaveLength(2);
    expect(buttons[0].getAttribute("aria-label")).toBe(
      "Open run Fix parser, status Running",
    );
    expect(buttons[0].getAttribute("aria-current")).toBe("true");
    expect(buttons[1].getAttribute("aria-label")).toBe(
      "Open run Add tests, status Waiting for approval",
    );
    expect(buttons[0].textContent).toContain("Running");
    expect(buttons[0].textContent).toContain("feat/mobile");
    expect(buttons[0].textContent).toContain("+4 -1");
    buttons[1].click();
    expect(selected).toEqual(["run-2"]);
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Live");
  });

  it("renders an offline banner and a retry action", () => {
    const container = mount();
    let retries = 0;
    renderConnectionBanner(container, false, "paused", { onRetry: () => (retries += 1) });
    const banner = container.querySelector(".m4-banner");
    expect(banner?.getAttribute("role")).toBe("status");
    expect(banner?.getAttribute("aria-live")).toBe("polite");
    expect(banner?.textContent).toContain("Offline");
    expect(banner?.getAttribute("data-offline")).toBe("true");
    const retry = container.querySelector<HTMLButtonElement>(".m4-retry");
    expect(retry?.getAttribute("aria-label")).toBe("Retry live connection");
    retry?.click();
    expect(retries).toBe(1);
    expect(describeConnection(true, "open").tone).toBe("online");
    expect(describeConnection(true, "reconnecting").text).toContain("Reconnecting");
  });

  it("renders diff review with file navigation, hunk lines and screen-reader labels", () => {
    const container = mount();
    const files = parseUnifiedDiff(SAMPLE_DIFF);
    const picked: string[] = [];
    renderDiffReview(container, files, {
      selectedPath: "src/app.ts",
      onSelectFile: (path) => picked.push(path),
    });

    const section = container.querySelector('section[aria-label="Diff review"]');
    expect(section).not.toBeNull();
    expect(container.querySelector(".m4-diff-summary")?.textContent).toBe(
      "3 files, +4 -2",
    );
    const nav = container.querySelector('nav[aria-label="Changed files"]');
    expect(nav).not.toBeNull();
    const chips = container.querySelectorAll<HTMLButtonElement>(".m4-file-chip");
    expect(chips).toHaveLength(3);
    expect(chips[0].getAttribute("aria-current")).toBe("true");
    chips[2].click();
    expect(picked).toEqual(["src/old.ts"]);

    const articles = container.querySelectorAll<HTMLElement>(".m4-diff-file");
    expect(articles).toHaveLength(3);
    expect(articles[0].getAttribute("aria-label")).toBe("Diff for src/app.ts");
    const added = container.querySelector<HTMLElement>(".m4-diff-line--add");
    expect(added?.getAttribute("aria-label")).toBe("Added line 2: const retries = 3;");
    expect(added?.getAttribute("role")).toBe("listitem");
    const removed = container.querySelector<HTMLElement>(".m4-diff-line--del");
    expect(removed?.getAttribute("aria-label")).toBe("Removed line 2: const retries = 1;");
    const scroller = container.querySelector<HTMLElement>(".m4-diff-scroll");
    expect(scroller?.getAttribute("tabindex")).toBe("0");
    expect(scroller?.getAttribute("role")).toBe("group");
    expect(scroller?.getAttribute("aria-label")).toBe("Diff lines for src/app.ts");
  });

  it("renders the combined mobile shell with empty states and stale notice", () => {
    const container = mount();
    renderMobileShell(container, {
      runs: [],
      online: true,
      streamStatus: "connecting",
      stale: true,
      diffFiles: [],
    });
    expect(container.querySelector('main[aria-label="Dirgha mobile"]')).not.toBeNull();
    expect(container.textContent).toContain("No runs yet.");
    expect(container.textContent).toContain("No changes to review.");
    expect(container.textContent).toContain("Showing cached runs");
    expect(container.querySelector(".m4-banner")?.textContent).toContain("Connecting");
  });

  it("keeps the 320px-first responsive and touch-target rules in the stylesheet", () => {
    // Works whether the suite is launched from the repository root or mobile/.
    const css = ["mobile/src/styles.css", "src/styles.css"]
      .map((candidate) => resolve(process.cwd(), candidate))
      .map((candidate) => {
        try {
          return readFileSync(candidate, "utf8");
        } catch {
          return null;
        }
      })
      .find((content): content is string => content !== null);
    expect(css).toBeDefined();
    if (css === undefined) throw new Error("styles.css not found");
    expect(css).toContain("@media (max-width: 420px)");
    expect(css).toContain("overflow-x: auto");
    expect(css).toContain("min-height: 44px");
    expect(css).toContain("env(safe-area-inset-top)");
    expect(css).toContain("min-width: 0");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).not.toMatch(/\.m4-app\s*\{[^}]*min-width:\s*3[2-9]\dpx/s);
  });
});
