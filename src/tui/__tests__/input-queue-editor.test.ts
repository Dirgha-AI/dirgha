import { describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PromptQueue,
  drainPromptQueue,
  editPromptAt,
  enqueuePrompt,
  recallLastPrompt,
  recallPromptAt,
  removePromptAt,
} from "../ink/input/prompt-queue.js";
import {
  EditorUnavailableError,
  editTextInExternalEditor,
  parseEditorCommand,
  resolveEditorCommand,
} from "../ink/input/external-editor.js";

describe("prompt queue", () => {
  it("enqueues follow-up prompts and ignores blank input", () => {
    const q = new PromptQueue();
    expect(q.enqueueFollowUp("   ")).toBeNull();
    const item = q.enqueueFollowUp("  next task  ", 1000);
    expect(item?.text).toBe("next task");
    expect(item?.kind).toBe("follow-up");
    expect(q.size).toBe(1);
    expect(q.list()[0]?.text).toBe("next task");
  });

  it("enqueues steer and follow-up prompts while a turn runs", () => {
    const q = new PromptQueue();
    q.enqueueFollowUp("later", 1);
    q.enqueueSteer("change course", 2);
    q.enqueueFollowUp("after that", 3);
    q.enqueueSteer("also steer", 4);
    expect(q.size).toBe(4);

    const drained = q.drain();
    expect(drained.ordered.map((x) => x.text)).toEqual([
      "change course",
      "also steer",
      "later",
      "after that",
    ]);
    expect(drained.steer).toHaveLength(2);
    expect(drained.followUp).toHaveLength(2);
    expect(q.size).toBe(0);
  });

  it("recalls the last queued prompt for editing", () => {
    const q = new PromptQueue();
    q.enqueueFollowUp("first", 1);
    q.enqueueFollowUp("second", 2);
    const recalled = q.recallLast();
    expect(recalled?.text).toBe("second");
    expect(q.size).toBe(1);
    expect(q.recallLast()?.text).toBe("first");
    expect(q.recallLast()).toBeNull();
  });

  it("edits and removes queued items by index", () => {
    let queue = enqueuePrompt([], "one", "follow-up", 1).queue;
    queue = enqueuePrompt(queue, "two", "steer", 2).queue;
    queue = enqueuePrompt(queue, "three", "follow-up", 3).queue;

    const edited = editPromptAt(queue, 1, "  two-edited ");
    expect(edited[1]?.text).toBe("two-edited");
    expect(edited[1]?.kind).toBe("steer");
    // Blank edit is a no-op.
    expect(editPromptAt(queue, 1, "   ")[1]?.text).toBe("two");

    const removed = removePromptAt(edited, 0);
    expect(removed.item?.text).toBe("one");
    expect(removed.queue.map((x) => x.text)).toEqual([
      "two-edited",
      "three",
    ]);

    const recalledAt = recallPromptAt(removed.queue, 1);
    expect(recalledAt.item?.text).toBe("three");
    expect(recalledAt.queue).toHaveLength(1);
    expect(removePromptAt(removed.queue, 99).item).toBeNull();
  });

  it("supports class editAt/recallAt/removeAt/clear", () => {
    const q = new PromptQueue();
    q.enqueueSteer("steer me", 1);
    q.enqueueFollowUp("follow me", 2);
    expect(q.editAt(0, "steer edited")).toBe(true);
    expect(q.editAt(5, "nope")).toBe(false);
    expect(q.list()[0]?.text).toBe("steer edited");
    expect(q.recallAt(1)?.text).toBe("follow me");
    expect(q.removeAt(0)?.text).toBe("steer edited");
    expect(q.size).toBe(0);
    q.enqueueFollowUp("x", 3);
    q.clear();
    expect(q.size).toBe(0);
  });

  it("pure drain helper does not mutate the queue", () => {
    const queue = enqueuePrompt([], "a", "follow-up", 1).queue;
    const next = enqueuePrompt(queue, "b", "steer", 2).queue;
    const drained = drainPromptQueue(next);
    expect(drained.ordered.map((x) => x.text)).toEqual(["b", "a"]);
    expect(next).toHaveLength(2);
    expect(recallLastPrompt(next).item?.text).toBe("b");
  });
});

describe("external editor", () => {
  it("parses quoted editor commands without shell expansion", () => {
    expect(parseEditorCommand(`"my editor" --wait "a b"`)).toEqual({
      command: "my editor",
      args: ["--wait", "a b"],
    });
    expect(parseEditorCommand("vim -f")).toEqual({
      command: "vim",
      args: ["-f"],
    });
    expect(() => parseEditorCommand("   ")).toThrow(EditorUnavailableError);
    expect(() => parseEditorCommand(`"unterminated`)).toThrow();
  });

  it("resolves explicit editor, then VISUAL, then EDITOR", () => {
    expect(
      resolveEditorCommand({
        editor: " nano ",
        env: { VISUAL: "vim", EDITOR: "ed" },
      }),
    ).toBe("nano");
    expect(
      resolveEditorCommand({ env: { VISUAL: "vim", EDITOR: "ed" } }),
    ).toBe("vim");
    expect(resolveEditorCommand({ env: { EDITOR: "ed" } })).toBe("ed");
    expect(() => resolveEditorCommand({ env: {} })).toThrow(
      EditorUnavailableError,
    );
  });

  function makeFakeEditor(dir: string, body: string): string {
    const script = join(dir, "fake-editor.mjs");
    writeFileSync(script, body, "utf8");
    return script;
  }

  it("invokes a fake $EDITOR against a temp file and returns edited text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-editor-test-"));
    try {
      const recordPath = join(dir, "recorded-path.txt");
      const script = makeFakeEditor(
        dir,
        `
import { readFileSync, writeFileSync } from "node:fs";
const file = process.argv[process.argv.length - 1];
writeFileSync(${JSON.stringify(recordPath)}, file, "utf8");
const before = readFileSync(file, "utf8");
writeFileSync(file, before + "\\n# edited by fake editor\\n", "utf8");
`,
      );
      const editor = `"${process.execPath}" "${script}"`;
      const res = await editTextInExternalEditor("draft prompt", {
        env: { ...process.env, EDITOR: editor },
      });
      expect(res.changed).toBe(true);
      expect(res.text).toBe("draft prompt\n# edited by fake editor\n");
      const tempFile = readFileSync(recordPath, "utf8");
      expect(tempFile).toContain("dirgha-editor-");
      // Temp dir is cleaned up after the edit.
      expect(existsSync(tempFile)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not interpret shell metacharacters in the editor command", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-editor-inject-"));
    try {
      const script = makeFakeEditor(
        dir,
        `import { writeFileSync } from "node:fs";
writeFileSync(process.argv[process.argv.length - 1], "ok", "utf8");
`,
      );
      const marker = join(dir, "pwned");
      const malicious = `${process.execPath} ${script}; touch ${marker}`;
      await expect(
        editTextInExternalEditor("hello", {
          editor: malicious,
          env: { ...process.env },
          stdio: "ignore",
        }),
      ).rejects.toThrow();
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws when the editor exits non-zero", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-editor-fail-"));
    try {
      const script = makeFakeEditor(dir, "process.exit(2);\n");
      await expect(
        editTextInExternalEditor("hello", {
          editor: `"${process.execPath}" "${script}"`,
          env: { ...process.env },
        }),
      ).rejects.toThrow(/status 2/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws EditorUnavailableError when no editor is configured", async () => {
    await expect(
      editTextInExternalEditor("hello", { env: {} }),
    ).rejects.toThrow(EditorUnavailableError);
  });
});
