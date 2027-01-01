/**
 * `dirgha comments` — anchored comment threads on artifact files (DE-10, CL-24)
 * and the send-to-bot draft (DE-20).
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CommentStore,
  anchorState,
  sendToBotDraft,
} from "../../../context/artifact-comments.js";
import { commentsSubcommand } from "../comments.js";
import { assertHermeticHome, capture } from "./capture-stdio.js";

assertHermeticHome();

const dirs: string[] = [];
const PLAN = "# Plan\n\nShip the review loop first.\nCancel the old gate.\n";

async function workspace(): Promise<{ root: string; artifact: string }> {
  const root = await mkdtemp(join(tmpdir(), "dirgha-comments-"));
  dirs.push(root);
  const artifact = join(root, "plan.md");
  await writeFile(artifact, PLAN, "utf8");
  return { root, artifact };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("dirgha comments", () => {
  it("adds an anchored thread, writes the file on disk, and lists it", async () => {
    const { root, artifact } = await workspace();
    const added = await capture(() =>
      commentsSubcommand.run(
        ["add", "plan.md", "--quote", "Ship the review loop first.", "--body", "Add the anchor here", "--json"],
        { cwd: root },
      ),
    );
    expect(added.code).toBe(0);
    const thread = JSON.parse(added.out) as { id: string; anchor: { quote: string } };
    expect(thread.anchor.quote).toBe("Ship the review loop first.");

    const onDisk = await readFile(
      join(root, ".comments", `${thread.id}.md`),
      "utf8",
    );
    expect(onDisk).toContain('anchor: "Ship the review loop first."');
    expect(onDisk).toContain("Add the anchor here");

    const listed = await capture(() =>
      commentsSubcommand.run(["list", "plan.md", "--json"], { cwd: root }),
    );
    expect((JSON.parse(listed.out) as Array<{ id: string }>).map((t) => t.id)).toEqual([
      thread.id,
    ]);
    expect(artifact).toContain("plan.md");
  });

  it("refuses a quote that is not in the artifact", async () => {
    const { root } = await workspace();
    const { code, out } = await capture(() =>
      commentsSubcommand.run(
        ["add", "plan.md", "--quote", "not in the plan", "--body", "x"],
        { cwd: root },
      ),
    );
    expect(code).toBe(1);
    expect(out).toContain("quote not found");
  });

  it("replies, resolves, filters by status and drafts the bot envelope", async () => {
    const { root } = await workspace();
    const added = await capture(() =>
      commentsSubcommand.run(
        ["add", "plan.md", "--quote", "Cancel the old gate.", "--body", "Do we still need this?", "--json"],
        { cwd: root },
      ),
    );
    const id = (JSON.parse(added.out) as { id: string }).id;

    const replied = await capture(() =>
      commentsSubcommand.run(
        ["reply", "plan.md", id, "--body", "No — removed in v2.", "--json"],
        { cwd: root },
      ),
    );
    expect(replied.code).toBe(0);
    expect((JSON.parse(replied.out) as { messages: unknown[] }).messages).toHaveLength(2);

    const resolved = await capture(() =>
      commentsSubcommand.run(["set-status", "plan.md", id, "resolved", "--json"], {
        cwd: root,
      }),
    );
    expect((JSON.parse(resolved.out) as { status: string }).status).toBe("resolved");

    const open = await capture(() =>
      commentsSubcommand.run(["list", "plan.md", "--status", "open", "--json"], {
        cwd: root,
      }),
    );
    expect(open.out.trim()).toBe("[]");

    const sent = await capture(() =>
      commentsSubcommand.run(["send", "plan.md", id], { cwd: root }),
    );
    expect(sent.out).toContain("> Cancel the old gate.");
    expect(sent.out).toContain("human: Do we still need this?");
    expect(sent.out).toContain("agent: No — removed in v2.");
    expect(sent.out).toContain("resolved");
  });

  it("reports an anchor that no longer matches the artifact text", async () => {
    const { artifact } = await workspace();
    const store = new CommentStore(artifact);
    const thread = await store.create({
      quote: "Ship the review loop first.",
      body: "note",
      start: PLAN.indexOf("Ship the review loop first."),
    });
    expect(anchorState(thread, PLAN)).toBe("anchored");
    expect(anchorState(thread, "# Plan\n\nSomething else.\n")).toBe("missing");
    expect(sendToBotDraft(thread)).toContain("> Ship the review loop first.");
  });
});
