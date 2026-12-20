/**
 * Offline tests for `dirgha avatar` — local store in a temp HOME,
 * templates, versioned instructions, export/import and corrupt-store
 * handling. No network, no writes outside per-test temp directories.
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findSubcommand } from "../index.js";
import {
  AVATAR_COMPUTER_KIND,
  AVATAR_COMPUTER_METADATA_FILE,
  AVATAR_EXPORT_KIND,
  AVATAR_TEMPLATE_IDS,
  DEFAULT_AVATAR_MODEL,
  DEFAULT_AVATAR_ROLE,
  avatarStorePath,
  avatarSubcommand,
  type Avatar,
  type AvatarComputerMetadata,
} from "../avatar.js";

async function runAvatar(
  args: string[],
  cwd: string,
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    });
  const errSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: unknown) => {
      err.push(String(chunk));
      return true;
    });
  try {
    const code = await avatarSubcommand.run(args, { cwd });
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

interface ComputerProvisionResult {
  kind: string;
  avatarId: string;
  avatarName: string;
  rootPath: string;
  metadataPath: string;
  created: boolean;
}

async function importAvatarWithStatus(
  name: string,
  status: Avatar["status"],
  cwd: string,
): Promise<Avatar> {
  const path = join(
    cwd,
    `${name.replace(/\W+/g, "-").toLowerCase()}-${status}.avatar.json`,
  );
  await writeFile(
    path,
    JSON.stringify({
      kind: AVATAR_EXPORT_KIND,
      avatar: {
        name,
        instructions: "Follow policy.",
        model: DEFAULT_AVATAR_MODEL,
        status,
      },
    }),
    "utf8",
  );
  const res = await runAvatar(["import", path, "--json"], cwd);
  expect(res.code).toBe(0);
  return JSON.parse(res.out) as Avatar;
}

describe("dirgha avatar CLI", () => {
  let home: string;
  let cwd: string;
  let oldHome: string | undefined;
  let oldUserProfile: string | undefined;

  const storePath = (): string => join(home, ".dirgha", "avatars.json");

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "dirgha-avatar-cli-home-"));
    cwd = await mkdtemp(join(tmpdir(), "dirgha-avatar-cli-cwd-"));
    oldHome = process.env.HOME;
    oldUserProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = oldUserProfile;
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("registers the avatar verb and prints help", async () => {
    expect(await findSubcommand("avatar")).toBe(avatarSubcommand);
    expect(avatarSubcommand.name).toBe("avatar");
    expect(avatarStorePath()).toBe(storePath());
    expect(AVATAR_TEMPLATE_IDS).toHaveLength(17);
    expect([...AVATAR_TEMPLATE_IDS]).toEqual([
      "engineer",
      "security-reviewer",
      "release-captain",
      "health-tech-engineer",
      "research-ops",
      "code-review-lead",
      "verification-engineer",
      "ci-triage-engineer",
      "performance-engineer",
      "data-infra-engineer",
      "platform-optimizer",
      "supply-chain-reviewer",
      "appsec-tester",
      "browser-qa-engineer",
      "oncall-monitor",
      "migration-captain",
      "chief-of-staff",
    ]);
    const help = await runAvatar(["--help"], cwd);
    expect(help.code).toBe(0);
    expect(help.out).toContain("dirgha avatar list");
    expect(help.out).toContain("dirgha avatar import <file>");
    expect(help.out).toContain("code-review-lead");
    expect(help.out).toContain("chief-of-staff");
  });

  it("lists an empty store honestly without creating the store file", async () => {
    const json = await runAvatar(["list", "--json"], cwd);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toEqual({ avatars: [], count: 0 });

    const human = await runAvatar(["list"], cwd);
    expect(human.code).toBe(0);
    expect(human.out).toContain("No avatars yet");
    expect(existsSync(storePath())).toBe(false);
  });

  it("creates from a built-in template with an explicit model and persists the store", async () => {
    const res = await runAvatar(
      [
        "create",
        "Release Bot",
        "--template",
        "release-captain",
        "--model",
        "openrouter/demo/model",
        "--json",
      ],
      cwd,
    );
    expect(res.code).toBe(0);
    const avatar = JSON.parse(res.out) as Avatar;
    expect(avatar.id).toMatch(/^av_[a-f0-9]+$/);
    expect(avatar.name).toBe("Release Bot");
    expect(avatar.role).toBe("Release captain");
    expect(avatar.instructions.toLowerCase()).toContain("release");
    expect(avatar.instructionsVersion).toBe(1);
    expect(avatar.model).toBe("openrouter/demo/model");
    expect(avatar.status).toBe("idle");
    expect(avatar.versions).toHaveLength(1);
    expect(avatar.versions[0]).toMatchObject({
      version: 1,
      instructions: avatar.instructions,
      note: "created",
      createdAt: avatar.createdAt,
    });
    expect(avatar.createdAt).toBe(avatar.updatedAt);
    expect(Number.isNaN(Date.parse(avatar.createdAt))).toBe(false);

    const stored = JSON.parse(await readFile(storePath(), "utf8")) as {
      version: number;
      avatars: Avatar[];
    };
    expect(stored.version).toBe(1);
    expect(stored.avatars).toEqual([avatar]);

    const human = await runAvatar(["create", "Human Shown"], cwd);
    expect(human.code).toBe(0);
    expect(human.out).toContain("Human Shown");
    expect(human.out).toMatch(/av_[a-f0-9]+/);
  });

  it("applies defaults, accepts --role/--instructions-file, and validates create flags", async () => {
    const plain = await runAvatar(["create", "Helper", "--json"], cwd);
    expect(plain.code).toBe(0);
    const helper = JSON.parse(plain.out) as Avatar;
    expect(helper.role).toBe(DEFAULT_AVATAR_ROLE);
    expect(helper.model).toBe(DEFAULT_AVATAR_MODEL);
    expect(helper.instructions.length).toBeGreaterThan(0);

    const instructionsPath = join(cwd, "instructions.md");
    await writeFile(instructionsPath, "Review every diff.\n", "utf8");
    const custom = await runAvatar(
      [
        "create",
        "Reviewer",
        "--role",
        "reviewer",
        "--instructions-file",
        instructionsPath,
        "--json",
      ],
      cwd,
    );
    expect(custom.code).toBe(0);
    const reviewer = JSON.parse(custom.out) as Avatar;
    expect(reviewer.role).toBe("reviewer");
    expect(reviewer.instructions).toBe("Review every diff.\n");
    expect(reviewer.model).toBe(DEFAULT_AVATAR_MODEL);

    const inline = await runAvatar(
      ["create", "Inline", "--instructions", "Stay brief.", "--json"],
      cwd,
    );
    expect(inline.code).toBe(0);
    expect((JSON.parse(inline.out) as Avatar).instructions).toBe("Stay brief.");

    for (const template of AVATAR_TEMPLATE_IDS) {
      const created = await runAvatar(
        ["create", `T ${template}`, "--template", template, "--json"],
        cwd,
      );
      expect(created.code, template).toBe(0);
      const avatar = JSON.parse(created.out) as Avatar;
      expect(avatar.instructions.length).toBeGreaterThan(0);
      expect(avatar.role).not.toBe(DEFAULT_AVATAR_ROLE);
    }

    const unknownTemplate = await runAvatar(
      ["create", "Bad", "--template", "wizard"],
      cwd,
    );
    expect(unknownTemplate.code).toBe(1);
    expect(unknownTemplate.err).toContain("Unknown template");

    const both = await runAvatar(
      [
        "create",
        "Both",
        "--instructions",
        "Do it",
        "--instructions-file",
        instructionsPath,
      ],
      cwd,
    );
    expect(both.code).toBe(1);
    expect(both.err).toContain("not both");

    const emptyInline = await runAvatar(
      ["create", "Empty", "--instructions", "   "],
      cwd,
    );
    expect(emptyInline.code).toBe(1);
    expect(emptyInline.err.toLowerCase()).toContain("instructions");
  });

  it("rejects duplicate names case-insensitively and missing names", async () => {
    expect((await runAvatar(["create", "Careful"], cwd)).code).toBe(0);
    const duplicate = await runAvatar(["create", "  careful  ", "--json"], cwd);
    expect(duplicate.code).toBe(1);
    expect(duplicate.err.toLowerCase()).toContain("already exists");
    const stored = JSON.parse(await readFile(storePath(), "utf8")) as {
      avatars: Avatar[];
    };
    expect(stored.avatars).toHaveLength(1);

    const missing = await runAvatar(["create"], cwd);
    expect(missing.code).toBe(1);
    expect(missing.err.toLowerCase()).toContain("name");
    const blank = await runAvatar(["create", "   "], cwd);
    expect(blank.code).toBe(1);
  });

  it("shows by id or case-insensitive name and errors 404 when missing", async () => {
    const createdRes = await runAvatar(
      ["create", "Engineer One", "--template", "engineer", "--json"],
      cwd,
    );
    const created = JSON.parse(createdRes.out) as Avatar;

    const byId = await runAvatar(["show", created.id, "--json"], cwd);
    expect(byId.code).toBe(0);
    expect(JSON.parse(byId.out)).toEqual(created);

    const byName = await runAvatar(["show", "engineer one", "--json"], cwd);
    expect(byName.code).toBe(0);
    expect((JSON.parse(byName.out) as Avatar).id).toBe(created.id);

    const human = await runAvatar(["show", created.id], cwd);
    expect(human.code).toBe(0);
    expect(human.out).toContain(created.id);
    expect(human.out).toContain("Engineer One");
    expect(human.out).toContain("Instructions:");

    const missing = await runAvatar(["show", "nope", "--json"], cwd);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("not found");
    expect(missing.err).toContain("404");
  });

  it("set-instructions bumps version, appends history, and refuses empty text", async () => {
    const createdRes = await runAvatar(["create", "Ops", "--json"], cwd);
    const created = JSON.parse(createdRes.out) as Avatar;

    const updatedRes = await runAvatar(
      [
        "set-instructions",
        "ops",
        "Always cite sources.",
        "--note",
        "tighten",
        "--json",
      ],
      cwd,
    );
    expect(updatedRes.code).toBe(0);
    const updated = JSON.parse(updatedRes.out) as Avatar;
    expect(updated.instructions).toBe("Always cite sources.");
    expect(updated.instructionsVersion).toBe(2);
    expect(updated.versions).toHaveLength(2);
    expect(updated.versions[0]).toMatchObject({
      version: 1,
      instructions: created.instructions,
      note: "created",
    });
    expect(updated.versions[1]).toMatchObject({
      version: 2,
      instructions: "Always cite sources.",
      note: "tighten",
    });
    expect(updated.createdAt).toBe(created.createdAt);
    expect(Date.parse(updated.updatedAt)).toBeGreaterThanOrEqual(
      Date.parse(created.updatedAt),
    );

    const shown = JSON.parse(
      (await runAvatar(["show", created.id, "--json"], cwd)).out,
    ) as Avatar;
    expect(shown.instructionsVersion).toBe(2);
    expect(shown.instructions).toBe("Always cite sources.");

    const empty = await runAvatar(
      ["set-instructions", created.id, "   "],
      cwd,
    );
    expect(empty.code).toBe(1);
    expect(empty.err.toLowerCase()).toContain("empty");
    const afterEmpty = JSON.parse(
      (await runAvatar(["show", created.id, "--json"], cwd)).out,
    ) as Avatar;
    expect(afterEmpty.instructionsVersion).toBe(2);
    expect(afterEmpty.instructions).toBe("Always cite sources.");

    const missing = await runAvatar(
      ["set-instructions", "ghost", "text"],
      cwd,
    );
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("not found");
  });

  it("removes by id or name and reports missing removals", async () => {
    const created = JSON.parse(
      (await runAvatar(["create", "Temp", "--json"], cwd)).out,
    ) as Avatar;
    const removed = await runAvatar(["remove", "temp", "--json"], cwd);
    expect(removed.code).toBe(0);
    expect(JSON.parse(removed.out)).toEqual({
      removed: true,
      id: created.id,
      name: "Temp",
    });
    expect(
      JSON.parse((await runAvatar(["list", "--json"], cwd)).out),
    ).toEqual({ avatars: [], count: 0 });

    const missing = await runAvatar(["remove", created.id], cwd);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("not found");
  });

  it("exports portable JSON, imports into a fresh home, and rejects collisions", async () => {
    const created = JSON.parse(
      (
        await runAvatar(
          ["create", "Security", "--template", "security-reviewer", "--json"],
          cwd,
        )
      ).out,
    ) as Avatar;

    const exported = await runAvatar(["export", created.name], cwd);
    expect(exported.code).toBe(0);
    const doc = JSON.parse(exported.out) as {
      kind: string;
      avatar: Avatar;
    };
    expect(doc.kind).toBe(AVATAR_EXPORT_KIND);
    expect(doc.kind).toBe("dirgha.avatar.v1");
    expect(doc.avatar).toEqual(created);

    const outPath = join(cwd, "security.avatar.json");
    const toFile = await runAvatar(
      ["export", created.id, "--out", outPath, "--json"],
      cwd,
    );
    expect(toFile.code).toBe(0);
    expect(JSON.parse(toFile.out)).toEqual({
      ok: true,
      out: resolve(outPath),
      id: created.id,
      name: created.name,
    });
    expect(JSON.parse(await readFile(outPath, "utf8"))).toEqual(doc);

    // Same store: name collision rejected and store untouched.
    const collision = await runAvatar(["import", outPath], cwd);
    expect(collision.code).toBe(1);
    expect(collision.err.toLowerCase()).toContain("already exists");
    expect(
      JSON.parse(await readFile(storePath(), "utf8")).avatars,
    ).toHaveLength(1);

    // Same store, different name but same id: id is regenerated.
    const renamedPath = join(cwd, "renamed.avatar.json");
    await writeFile(
      renamedPath,
      JSON.stringify({
        ...doc,
        avatar: { ...doc.avatar, name: "Security Two" },
      }),
      "utf8",
    );
    const renamedRes = await runAvatar(
      ["import", renamedPath, "--json"],
      cwd,
    );
    expect(renamedRes.code).toBe(0);
    const renamed = JSON.parse(renamedRes.out) as Avatar;
    expect(renamed.id).not.toBe(created.id);
    expect(renamed.id).toMatch(/^av_[a-f0-9]+$/);
    expect(renamed.name).toBe("Security Two");

    // Fresh home: import succeeds, preserves fields, then collision is rejected.
    const freshHome = await mkdtemp(join(tmpdir(), "dirgha-avatar-cli-home2-"));
    try {
      process.env.HOME = freshHome;
      process.env.USERPROFILE = freshHome;
      const importedRes = await runAvatar(
        ["import", outPath, "--json"],
        cwd,
      );
      expect(importedRes.code).toBe(0);
      const imported = JSON.parse(importedRes.out) as Avatar;
      expect(imported).toEqual(created);

      const listed = JSON.parse(
        (await runAvatar(["list", "--json"], cwd)).out,
      ) as { avatars: Avatar[]; count: number };
      expect(listed.count).toBe(1);
      expect(listed.avatars).toEqual([created]);

      const again = await runAvatar(["import", outPath], cwd);
      expect(again.code).toBe(1);
      expect(again.err.toLowerCase()).toContain("already exists");
    } finally {
      await rm(freshHome, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    }
  });

  it("rejects invalid import documents without changing the store", async () => {
    const cases: Array<[string, unknown]> = [
      [
        "bad-kind.json",
        {
          kind: "other.v1",
          avatar: { name: "X", instructions: "Do things", model: "m" },
        },
      ],
      [
        "missing-name.json",
        {
          kind: AVATAR_EXPORT_KIND,
          avatar: { name: "  ", instructions: "Do things", model: "m" },
        },
      ],
      [
        "missing-instructions.json",
        {
          kind: AVATAR_EXPORT_KIND,
          avatar: { name: "X", instructions: "  ", model: "m" },
        },
      ],
      [
        "missing-model.json",
        {
          kind: AVATAR_EXPORT_KIND,
          avatar: { name: "X", instructions: "Do things", model: "" },
        },
      ],
      [
        "bad-version.json",
        {
          kind: AVATAR_EXPORT_KIND,
          version: 2,
          avatar: { name: "X", instructions: "Do things", model: "m" },
        },
      ],
    ];
    for (const [filename, doc] of cases) {
      const path = join(cwd, filename);
      await writeFile(path, JSON.stringify(doc), "utf8");
      const res = await runAvatar(["import", path], cwd);
      expect(res.code, filename).toBe(1);
      expect(res.err.length, filename).toBeGreaterThan(0);
      expect(existsSync(storePath()), filename).toBe(false);
    }

    const malformedPath = join(cwd, "malformed.json");
    await writeFile(malformedPath, "{not json", "utf8");
    const malformed = await runAvatar(["import", malformedPath], cwd);
    expect(malformed.code).toBe(1);
    expect(existsSync(storePath())).toBe(false);

    const missingFile = await runAvatar(
      ["import", join(cwd, "does-not-exist.json")],
      cwd,
    );
    expect(missingFile.code).toBe(1);
  });

  it("provisions a per-avatar computer under HOME with durable metadata", async () => {
    const avatar = JSON.parse(
      (await runAvatar(["create", "Workspace One", "--json"], cwd)).out,
    ) as Avatar;
    const expectedRoot = join(
      home,
      ".dirgha",
      "avatars",
      "computers",
      avatar.id,
      "workspace",
    );
    const expectedMetadataPath = join(
      expectedRoot,
      AVATAR_COMPUTER_METADATA_FILE,
    );

    const res = await runAvatar(["computer", "workspace one"], cwd);
    expect(res.code).toBe(0);
    expect(res.err).toBe("");
    expect(res.out).toContain("Avatar computer Workspace One:");
    expect(res.out).toContain(expectedRoot);
    expect(res.out).toContain(expectedMetadataPath);
    expect(existsSync(expectedRoot)).toBe(true);
    expect(existsSync(expectedMetadataPath)).toBe(true);
    expect(await readdir(expectedRoot)).toEqual([
      AVATAR_COMPUTER_METADATA_FILE,
    ]);

    const metadata = JSON.parse(
      await readFile(expectedMetadataPath, "utf8"),
    ) as AvatarComputerMetadata;
    expect(Object.keys(metadata).sort()).toEqual(
      [
        "avatarId",
        "avatarName",
        "createdAt",
        "kind",
        "lastOpenedAt",
        "rootPath",
      ].sort(),
    );
    expect(metadata.kind).toBe(AVATAR_COMPUTER_KIND);
    expect(metadata.kind).toBe("dirgha.avatar-computer.v1");
    expect(metadata.avatarId).toBe(avatar.id);
    expect(metadata.avatarName).toBe("Workspace One");
    expect(metadata.rootPath).toBe(expectedRoot);
    expect(Number.isNaN(Date.parse(metadata.createdAt))).toBe(false);
    expect(metadata.lastOpenedAt).toBe(metadata.createdAt);

    const help = await runAvatar(["--help"], cwd);
    expect(help.out).toContain(
      "dirgha avatar computer <id|name> [--dir <path>] [--json]",
    );
  });

  it("prints the machine-readable computer shape with --json", async () => {
    const avatar = JSON.parse(
      (await runAvatar(["create", "JSON Desk", "--json"], cwd)).out,
    ) as Avatar;
    const res = await runAvatar(["computer", avatar.id, "--json"], cwd);
    expect(res.code).toBe(0);
    expect(res.err).toBe("");
    const parsed = JSON.parse(res.out) as ComputerProvisionResult;
    expect(Object.keys(parsed).sort()).toEqual(
      [
        "avatarId",
        "avatarName",
        "created",
        "kind",
        "metadataPath",
        "rootPath",
      ].sort(),
    );
    const expectedRoot = join(
      home,
      ".dirgha",
      "avatars",
      "computers",
      avatar.id,
      "workspace",
    );
    expect(parsed).toEqual({
      kind: AVATAR_COMPUTER_KIND,
      avatarId: avatar.id,
      avatarName: avatar.name,
      rootPath: expectedRoot,
      metadataPath: join(expectedRoot, AVATAR_COMPUTER_METADATA_FILE),
      created: true,
    });
  });

  it("reuses an existing computer on re-run, preserving createdAt and refreshing lastOpenedAt", async () => {
    const avatar = JSON.parse(
      (await runAvatar(["create", "Repeat Visitor", "--json"], cwd)).out,
    ) as Avatar;
    const firstRes = await runAvatar(["computer", avatar.id, "--json"], cwd);
    expect(firstRes.code).toBe(0);
    const first = JSON.parse(firstRes.out) as ComputerProvisionResult;
    expect(first.created).toBe(true);

    const existing = JSON.parse(
      await readFile(first.metadataPath, "utf8"),
    ) as AvatarComputerMetadata;
    const seeded: AvatarComputerMetadata = {
      ...existing,
      createdAt: "2020-01-01T00:00:00.000Z",
      lastOpenedAt: "2020-01-02T00:00:00.000Z",
    };
    await writeFile(
      first.metadataPath,
      `${JSON.stringify(seeded, null, 2)}\n`,
      "utf8",
    );

    const secondRes = await runAvatar(
      ["computer", avatar.name, "--json"],
      cwd,
    );
    expect(secondRes.code).toBe(0);
    const second = JSON.parse(secondRes.out) as ComputerProvisionResult;
    expect(second.created).toBe(false);
    expect(second.kind).toBe(AVATAR_COMPUTER_KIND);
    expect(second.avatarId).toBe(avatar.id);
    expect(second.avatarName).toBe(avatar.name);
    expect(second.rootPath).toBe(first.rootPath);
    expect(second.metadataPath).toBe(first.metadataPath);

    const metadata = JSON.parse(
      await readFile(first.metadataPath, "utf8"),
    ) as AvatarComputerMetadata;
    expect(metadata.createdAt).toBe("2020-01-01T00:00:00.000Z");
    expect(Date.parse(metadata.lastOpenedAt)).toBeGreaterThan(
      Date.parse("2020-01-02T00:00:00.000Z"),
    );
    expect(metadata.lastOpenedAt).not.toBe(metadata.createdAt);
    expect(metadata.avatarId).toBe(avatar.id);
    expect(metadata.avatarName).toBe(avatar.name);
    expect(metadata.rootPath).toBe(first.rootPath);
    expect(await readdir(first.rootPath)).toEqual([
      AVATAR_COMPUTER_METADATA_FILE,
    ]);
  });

  it("uses --dir resolved against cwd for the computer directory", async () => {
    const avatar = JSON.parse(
      (await runAvatar(["create", "Custom Desk", "--json"], cwd)).out,
    ) as Avatar;
    const relativeDir = join("machines", "desk-one");
    const relativeRes = await runAvatar(
      ["computer", avatar.name, "--dir", relativeDir, "--json"],
      cwd,
    );
    expect(relativeRes.code).toBe(0);
    const relative = JSON.parse(
      relativeRes.out,
    ) as ComputerProvisionResult;
    const relativeRoot = resolve(cwd, relativeDir);
    expect(relative.rootPath).toBe(relativeRoot);
    expect(relative.metadataPath).toBe(
      join(relativeRoot, AVATAR_COMPUTER_METADATA_FILE),
    );
    expect(relative.created).toBe(true);
    expect(existsSync(relativeRoot)).toBe(true);
    const relativeMetadata = JSON.parse(
      await readFile(relative.metadataPath, "utf8"),
    ) as AvatarComputerMetadata;
    expect(relativeMetadata.rootPath).toBe(relativeRoot);
    expect(
      existsSync(join(home, ".dirgha", "avatars", "computers", avatar.id)),
    ).toBe(false);

    const absoluteDir = join(cwd, "absolute-desk");
    const absoluteRes = await runAvatar(
      ["computer", avatar.id, "--dir", absoluteDir, "--json"],
      cwd,
    );
    expect(absoluteRes.code).toBe(0);
    const absolute = JSON.parse(
      absoluteRes.out,
    ) as ComputerProvisionResult;
    expect(absolute.rootPath).toBe(resolve(absoluteDir));
    expect(absolute.metadataPath).toBe(
      join(resolve(absoluteDir), AVATAR_COMPUTER_METADATA_FILE),
    );
    expect(absolute.created).toBe(true);
    expect(
      existsSync(join(absoluteDir, AVATAR_COMPUTER_METADATA_FILE)),
    ).toBe(true);
  });

  it("refuses a missing avatar without creating directories", async () => {
    const missing = await runAvatar(["computer", "ghost"], cwd);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("not found");
    expect(missing.err).toContain("404");
    expect(existsSync(join(home, ".dirgha", "avatars", "computers"))).toBe(
      false,
    );

    const customDir = join(cwd, "should-not-exist");
    const missingCustom = await runAvatar(
      ["computer", "ghost", "--dir", customDir],
      cwd,
    );
    expect(missingCustom.code).toBe(1);
    expect(existsSync(customDir)).toBe(false);

    const noArg = await runAvatar(["computer"], cwd);
    expect(noArg.code).toBe(1);
    expect(noArg.err).toContain("Missing avatar");
  });

  it("refuses archived avatars without creating a directory and allows paused avatars", async () => {
    const archived = await importAvatarWithStatus(
      "Retired One",
      "archived",
      cwd,
    );
    expect(archived.status).toBe("archived");
    const archivedRoot = join(
      home,
      ".dirgha",
      "avatars",
      "computers",
      archived.id,
      "workspace",
    );
    const refused = await runAvatar(["computer", "RETIRED ONE"], cwd);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("archived avatars cannot open a computer");
    expect(existsSync(archivedRoot)).toBe(false);
    expect(
      existsSync(join(home, ".dirgha", "avatars", "computers", archived.id)),
    ).toBe(false);

    const customDir = join(cwd, "archived-desk");
    const refusedCustom = await runAvatar(
      ["computer", archived.id, "--dir", customDir, "--json"],
      cwd,
    );
    expect(refusedCustom.code).toBe(1);
    expect(refusedCustom.err).toContain(
      "archived avatars cannot open a computer",
    );
    expect(existsSync(customDir)).toBe(false);

    const paused = await importAvatarWithStatus("On Hold", "paused", cwd);
    expect(paused.status).toBe("paused");
    const allowed = await runAvatar(["computer", paused.name, "--json"], cwd);
    expect(allowed.code).toBe(0);
    const parsed = JSON.parse(allowed.out) as ComputerProvisionResult;
    expect(parsed.created).toBe(true);
    expect(parsed.avatarId).toBe(paused.id);
    expect(
      existsSync(
        join(
          home,
          ".dirgha",
          "avatars",
          "computers",
          paused.id,
          "workspace",
        ),
      ),
    ).toBe(true);
  });

  it("rewrites corrupt computer metadata cleanly with fresh timestamps", async () => {
    const avatar = JSON.parse(
      (await runAvatar(["create", "Metadata Keeper", "--json"], cwd)).out,
    ) as Avatar;
    const first = JSON.parse(
      (await runAvatar(["computer", avatar.id, "--json"], cwd)).out,
    ) as ComputerProvisionResult;
    await writeFile(first.metadataPath, "{ not valid json", "utf8");

    const rerun = await runAvatar(["computer", avatar.id, "--json"], cwd);
    expect(rerun.code).toBe(0);
    const parsed = JSON.parse(rerun.out) as ComputerProvisionResult;
    expect(parsed.created).toBe(true);
    const metadata = JSON.parse(
      await readFile(first.metadataPath, "utf8"),
    ) as AvatarComputerMetadata;
    expect(metadata.kind).toBe(AVATAR_COMPUTER_KIND);
    expect(metadata.avatarId).toBe(avatar.id);
    expect(metadata.avatarName).toBe(avatar.name);
    expect(metadata.rootPath).toBe(first.rootPath);
    expect(Number.isNaN(Date.parse(metadata.createdAt))).toBe(false);
    expect(metadata.createdAt).toBe(metadata.lastOpenedAt);

    // Metadata belonging to a different avatar is invalid and replaced.
    await writeFile(
      first.metadataPath,
      JSON.stringify({ ...metadata, avatarId: "av_other" }),
      "utf8",
    );
    const third = await runAvatar(["computer", avatar.id, "--json"], cwd);
    expect(third.code).toBe(0);
    expect((JSON.parse(third.out) as ComputerProvisionResult).created).toBe(true);
    const replaced = JSON.parse(
      await readFile(first.metadataPath, "utf8"),
    ) as AvatarComputerMetadata;
    expect(replaced.avatarId).toBe(avatar.id);
    expect(replaced.kind).toBe(AVATAR_COMPUTER_KIND);
  });

  it("reports a corrupt store clearly and never overwrites it", async () => {
    await mkdir(join(home, ".dirgha"), { recursive: true });
    const corrupt = "{ not valid json";
    await writeFile(storePath(), corrupt, "utf8");

    for (const args of [
      ["list", "--json"],
      ["create", "Fresh"],
      ["show", "anything"],
    ]) {
      const res = await runAvatar(args, cwd);
      expect(res.code, args.join(" ")).toBe(1);
      expect(res.err.toLowerCase()).toMatch(/corrupt|invalid/);
      expect(res.err).toContain("avatars.json");
      expect(await readFile(storePath(), "utf8")).toBe(corrupt);
    }

    const wrongShape = JSON.stringify({ version: 1, avatars: "nope" });
    await writeFile(storePath(), wrongShape, "utf8");
    const badShape = await runAvatar(["list", "--json"], cwd);
    expect(badShape.code).toBe(1);
    expect(badShape.err.toLowerCase()).toMatch(/corrupt|invalid/);
    expect(await readFile(storePath(), "utf8")).toBe(wrongShape);
  });
});
