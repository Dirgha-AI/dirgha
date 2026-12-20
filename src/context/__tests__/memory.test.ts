import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createKeyedMemoryStore,
  createMemoryStore,
  FileMemoryStore,
} from "../memory.js";

describe("memory store", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dirgha-memory-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  describe("keyed API", () => {
    it("saves and loads a note with frontmatter and tags", async () => {
      const store = createKeyedMemoryStore({ directory: dir, useFtsIndex: false, writesEnabled: true });
      await store.save(
        "project_build",
        { title: "Build", content: "# Build\n\nUse npm test.", tags: ["ci"] },
        ["extra"]
      );

      const text = await readFile(join(dir, "project_build.md"), "utf8");
      expect(text).toContain("id: project_build");
      expect(text).toContain("type: project");
      expect(text).toContain("name: Build");
      expect(text).toContain("description: Use npm test.");

      const loaded = await store.load("project_build");
      expect(loaded).toContain("Use npm test.");
      expect(loaded).toContain("<!-- tags: ci -->");
    });

    it("accepts a plain string and derives the title from the first heading", async () => {
      const store = createKeyedMemoryStore({ directory: dir, useFtsIndex: false, writesEnabled: true });
      await store.save("note_one", "# Deploy notes\n\nRun ./deploy.sh");

      const entry = await createMemoryStore({
        directory: dir,
        useFtsIndex: false, writesEnabled: true,
      }).get("note_one");
      expect(entry?.name).toBe("Deploy notes");
      expect(entry?.description).toBe("Run ./deploy.sh");
    });

    it("replaces the tags marker on re-save instead of stacking it", async () => {
      const store = createKeyedMemoryStore({ directory: dir, useFtsIndex: false, writesEnabled: true });
      await store.save("note_tags", { content: "body", tags: ["a"] });
      await store.save("note_tags", { content: "body", tags: ["b", "c"] });

      const loaded = (await store.load("note_tags")) ?? "";
      expect(loaded.match(/<!-- tags:/g)).toHaveLength(1);
      expect(loaded).toContain("<!-- tags: b, c -->");
      expect(loaded).not.toContain("<!-- tags: a -->");
    });

    it("drops stale tags when re-saved without tags", async () => {
      const store = createKeyedMemoryStore({ directory: dir, useFtsIndex: false, writesEnabled: true });
      await store.save("note_drop", { content: "body", tags: ["old"] });
      await store.save("note_drop", "body");

      const loaded = (await store.load("note_drop")) ?? "";
      expect(loaded).not.toContain("<!-- tags:");
    });

    it("infers the memory type from the key prefix and keeps it on update", async () => {
      const legacy = createMemoryStore({ directory: dir, useFtsIndex: false, writesEnabled: true });
      const store = createKeyedMemoryStore({ directory: dir, useFtsIndex: false, writesEnabled: true });

      await store.save("project_x", "one");
      await store.save("feedback_y", "two");
      await store.save("reference_z", "three");
      await store.save("plain", "four");
      await store.save("plain", "four updated");

      expect((await legacy.get("project_x"))?.type).toBe("project");
      expect((await legacy.get("feedback_y"))?.type).toBe("feedback");
      expect((await legacy.get("reference_z"))?.type).toBe("reference");
      expect((await legacy.get("plain"))?.type).toBe("user");
    });

    it("rejects keys that could escape the memory directory", async () => {
      const store = createKeyedMemoryStore({ directory: dir, useFtsIndex: false, writesEnabled: true });
      for (const key of ["", "../etc", "a/b", "..", "-leading-dash"]) {
        await expect(store.save(key, "x")).rejects.toThrow(/Invalid memory id/);
      }
      await expect(store.load("")).rejects.toThrow(/Invalid memory id/);
      await expect(store.delete("a/b")).rejects.toThrow(/Invalid memory id/);
    });

    it("lists keys and deletes notes idempotently", async () => {
      const store = createKeyedMemoryStore({ directory: dir, useFtsIndex: false, writesEnabled: true });
      await store.save("a_one", "1");
      await store.save("b_two", "2");

      expect((await store.list()).sort()).toEqual(["a_one", "b_two"]);
      await store.delete("a_one");
      await store.delete("a_one");
      expect(await store.list()).toEqual(["b_two"]);
      expect(await store.load("a_one")).toBeNull();
    });

    it("searches by substring when no FTS index is available", async () => {
      const store = createKeyedMemoryStore({ directory: dir, useFtsIndex: false, writesEnabled: true });
      await store.save("alpha", { title: "Alpha", content: "deployment steps" });
      await store.save("beta", { title: "Beta", content: "unrelated" });

      const hits = await store.search("deploy");
      expect(hits.map((h) => h.key)).toEqual(["alpha"]);
      expect(hits[0].title).toBe("Alpha");
      expect(hits[0].snippet).toContain("deployment");

      expect(await store.search("deploy", 0)).toHaveLength(1);
      expect(await store.search("nothing-matches")).toEqual([]);
    });
  });

  describe("legacy structured API", () => {
    it("round-trips entries and preserves createdAt on update", async () => {
      const store = createMemoryStore({ directory: dir, useFtsIndex: false, writesEnabled: true });
      await store.upsert({
        id: "entry",
        type: "project",
        name: "Entry",
        description: "first",
        body: "body one",
        createdAt: "2024-01-01T00:00:00.000Z",
        updatedAt: "",
      });

      const first = await store.get("entry");
      expect(first?.createdAt).toBe("2024-01-01T00:00:00.000Z");
      expect(first?.updatedAt).not.toBe("");

      await store.upsert({ ...first!, description: "second", body: "body two" });
      const second = await store.get("entry");
      expect(second?.createdAt).toBe("2024-01-01T00:00:00.000Z");
      expect(second?.description).toBe("second");
      expect(second?.body).toBe("body two");
    });

    it("escapes values containing colons and newlines", async () => {
      const store = createMemoryStore({ directory: dir, useFtsIndex: false, writesEnabled: true });
      await store.upsert({
        id: "escaped",
        type: "reference",
        name: 'Label: "value"',
        description: "line one\nline two",
        body: "payload",
        createdAt: "",
        updatedAt: "",
      });

      const entry = await store.get("escaped");
      expect(entry?.name).toBe('Label: "value"');
      expect(entry?.description).toBe("line one\nline two");
      expect(entry?.body).toBe("payload");
    });

    it("writes a MEMORY.md index that links every note", async () => {
      const store = createMemoryStore({ directory: dir, useFtsIndex: false, writesEnabled: true });
      await store.upsert({
        id: "indexed",
        type: "user",
        name: "Indexed note",
        description: "desc",
        body: "body",
        createdAt: "",
        updatedAt: "",
      });

      const index = await readFile(join(dir, "MEMORY.md"), "utf8");
      expect(index).toContain("# Memory Index");
      expect(index).toContain("- [Indexed note](indexed.md) — desc");
    });

    it("ignores MEMORY.md and non-markdown files in listings", async () => {
      const store = createMemoryStore({ directory: dir, useFtsIndex: false, writesEnabled: true });
      await store.upsert({
        id: "real",
        type: "user",
        name: "Real",
        description: "",
        body: "x",
        createdAt: "",
        updatedAt: "",
      });
      await writeFile(join(dir, "stray.txt"), "noise", "utf8");
      await writeFile(join(dir, "broken.md"), "no frontmatter here", "utf8");

      const list = await store.list();
      expect(list.map((e) => e.id)).toEqual(["real"]);
    });

    it("returns undefined for a missing entry and tolerates unreadable files", async () => {
      const store = createMemoryStore({ directory: dir, useFtsIndex: false, writesEnabled: true });
      expect(await store.get("missing")).toBeUndefined();

      await writeFile(join(dir, "unparseable.md"), "not frontmatter", "utf8");
      expect(await store.get("unparseable")).toBeUndefined();
    });

    it("sorts listings by most recently updated first", async () => {
      const store = createMemoryStore({ directory: dir, useFtsIndex: false, writesEnabled: true });
      await writeFile(
        join(dir, "old.md"),
        "---\nid: old\nname: Old\nupdatedAt: 2020-01-01T00:00:00.000Z\n---\n\nold",
        "utf8"
      );
      await writeFile(
        join(dir, "new.md"),
        "---\nid: new\nname: New\nupdatedAt: 2024-01-01T00:00:00.000Z\n---\n\nnew",
        "utf8"
      );

      expect((await store.list()).map((e) => e.id)).toEqual(["new", "old"]);
    });

    it("removes entries without throwing when they are already gone", async () => {
      const store = createMemoryStore({ directory: dir, useFtsIndex: false, writesEnabled: true });
      await expect(store.remove("never-existed")).resolves.toBeUndefined();
      expect(await readdir(dir)).toContain("MEMORY.md");
    });

    it("exposes the store directory for callers that need to inspect it", () => {
      const store = new FileMemoryStore(dir, false);
      expect(store.dir).toBe(dir);
      expect(store.ftsEnabled).toBe(false);
    });
  });
});
