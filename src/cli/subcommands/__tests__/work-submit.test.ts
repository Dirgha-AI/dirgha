import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workSubcommand } from "../work.js";

async function cwd(): Promise<string> {
  return mkdtemp(join(tmpdir(), "dirgha-work-submit-"));
}

function captureStdout(): string[] {
  const out: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  });
  return out;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("dirgha work submit", () => {
  it("plans dry-run by default, then applies status sync and comment locally", async () => {
    const dir = await cwd();
    const out = captureStdout();
    expect(
      await workSubcommand.run(["new", "--title", "Fix parser", "--description", "Handle empty", "--json"], {
        cwd: dir,
      }),
    ).toBe(0);
    const created = JSON.parse(out.join("")) as { id: string };
    expect(created.id).toBeTruthy();

    out.length = 0;
    expect(
      await workSubcommand.run(
        ["submit", created.id, "--repo", "Dirgha-AI/dirgha", "--branch", "feat/fix", "--base", "main", "--head-sha", "abcdef1234", "--json"],
        { cwd: dir },
      ),
    ).toBe(0);
    const dry = JSON.parse(out.join("")) as {
      dry_run: boolean;
      plan: { fixesLine: string; operations: Array<{ kind: string }>; statusSync: { apply: boolean } };
    };
    expect(dry.dry_run).toBe(true);
    expect(dry.plan.fixesLine).toMatch(/^Fixes /);
    expect(dry.plan.operations.map((o) => o.kind)).toContain("open-pr");
    expect(dry.plan.statusSync.apply).toBe(true);

    out.length = 0;
    expect(
      await workSubcommand.run(
        ["submit", created.id, "--repo", "Dirgha-AI/dirgha", "--branch", "feat/fix", "--base", "main", "--head-sha", "abcdef1234", "--apply", "--json"],
        { cwd: dir },
      ),
    ).toBe(0);
    const applied = JSON.parse(out.join("")) as {
      dry_run: boolean;
      status_sync: { apply: boolean; next: string };
      response_activity: { digest: string };
    };
    expect(applied.dry_run).toBe(false);
    expect(applied.status_sync).toMatchObject({ apply: true, next: "in_review" });
    expect(applied.response_activity.digest).toMatch(/^[0-9a-f]{64}$/);

    out.length = 0;
    expect(await workSubcommand.run(["show", created.id, "--json"], { cwd: dir })).toBe(0);
    const shown = JSON.parse(out.join("")) as {
      item?: { status: string };
      status?: string;
      comments?: Array<{ body: string }>;
    };
    const status = shown.item?.status ?? shown.status;
    expect(status).toBe("in_review");
  });

  it("fails clearly without a head sha", async () => {
    const dir = await cwd();
    captureStdout();
    expect(await workSubcommand.run(["new", "--title", "T", "--json"], { cwd: dir })).toBe(0);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    expect(await workSubcommand.run(["submit", "local-1"], { cwd: dir })).toBe(1);
  });
});
