import { describe, expect, it } from "vitest";
import {
  SUBCOMMAND_MANIFEST,
  findSubcommandManifest,
  loadAllSubcommands,
  loadSubcommand,
  suggestCommand,
} from "../index.js";

/**
 * T-395 drift guards for the lazy subcommand barrel. The manifest in
 * `index.ts` duplicates each module's name/aliases so startup paths
 * (typo detection, `--version`, help) never import subcommand modules.
 * These tests load every module and assert the manifest still matches,
 * and that the sync suggestion path behaves exactly as the old
 * loaded-barrel implementation did.
 */
describe("lazy subcommand manifest", () => {
  it("has unique names and resolves aliases without loading", () => {
    const names = SUBCOMMAND_MANIFEST.map((e) => e.name);
    expect(new Set(names).size).toBe(names.length);
    expect(findSubcommandManifest("doctor")?.name).toBe("doctor");
    expect(findSubcommandManifest("export")?.name).toBe("export-session");
    expect(findSubcommandManifest("import")?.name).toBe("import-session");
    expect(findSubcommandManifest("lokahi")?.name).toBe("policy");
    expect(findSubcommandManifest("arniko")?.name).toBe("scan");
    expect(findSubcommandManifest("cl")?.name).toBe("cluster");
    expect(findSubcommandManifest("h")?.name).toBe("history");
    expect(findSubcommandManifest("no-such-verb")).toBeUndefined();
  });

  it("manifest names/aliases match every loaded subcommand (drift guard)", async () => {
    const loaded = await loadAllSubcommands();
    expect(loaded.length).toBe(SUBCOMMAND_MANIFEST.length);
    for (const manifestEntry of SUBCOMMAND_MANIFEST) {
      const cmd = loaded.find((c) => c.name === manifestEntry.name);
      expect(cmd, `manifest entry ${manifestEntry.name} must load a subcommand`).toBeDefined();
      expect([...(cmd?.aliases ?? [])].sort()).toEqual(
        [...(manifestEntry.aliases ?? [])].sort(),
      );
    }
    // No loaded subcommand may be missing from the manifest.
    for (const cmd of loaded) {
      expect(findSubcommandManifest(cmd.name)?.name).toBe(cmd.name);
    }
  });

  it("loadSubcommand loads one verb and returns undefined for unknown verbs", async () => {
    expect((await loadSubcommand("doctor"))?.name).toBe("doctor");
    expect((await loadSubcommand("export"))?.name).toBe("export-session");
    expect(await loadSubcommand("definitely-not-a-verb")).toBeUndefined();
  });

  it("suggestCommand preserves pre-refactor typo behaviour", () => {
    expect(suggestCommand("logi")).toBe("login");
    expect(suggestCommand("lgout")).toBe("logout");
    expect(suggestCommand("udpate")).toBe("update");
    expect(suggestCommand("doktor")).toBe("doctor");
    // Exact matches never suggest (caller dispatches normally).
    expect(suggestCommand("doctor")).toBeUndefined();
    expect(suggestCommand("login")).toBeUndefined(); // top-level verb
    expect(suggestCommand("export")).toBeUndefined(); // alias exact match
    // Far from everything: no suggestion.
    expect(suggestCommand("zzzzzzzz")).toBeUndefined();
    // Short prompt words are not "corrected" into a command or a hidden alias.
    expect(suggestCommand("hi")).toBeUndefined(); // no longer suggests alias "h"
    expect(suggestCommand("fix")).toBeUndefined(); // no longer suggests alias "ui"
    expect(suggestCommand("test")).toBeUndefined();
  });
});
