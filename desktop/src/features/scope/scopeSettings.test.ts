import { describe, expect, it } from "vitest";

import {
  EMPTY_SELECTION,
  scopeSummary,
  scopeWorkspaceKey,
  sanitizeSelection,
} from "./scopeContract";
import {
  SCOPE_SETTINGS_KEY,
  forgetScopeFor,
  memoryScopeStorage,
  readScopeSettings,
  saveScopeFor,
  savedScopeFor,
  selectionFromSaved,
} from "./scopeSettings";

const selection = {
  organizationId: "account:usr_1",
  projectId: "prj_alpha",
  workspaceId: "wsp_1",
};

describe("scopeWorkspaceKey", () => {
  it("uses the workspace id, and the shared local bucket when there is none", () => {
    expect(scopeWorkspaceKey("wsp_1")).toBe("wsp_1");
    expect(scopeWorkspaceKey(null)).toBe("local");
    expect(scopeWorkspaceKey("   ")).toBe("local");
  });
});

describe("scopeSettings", () => {
  it("remembers a selection per workspace, independently", () => {
    const storage = memoryScopeStorage();
    saveScopeFor("wsp_1", selection, storage);
    saveScopeFor("wsp_2", { ...selection, projectId: "prj_beta" }, storage);

    expect(savedScopeFor("wsp_1", storage)).toEqual({
      organizationId: "account:usr_1",
      projectId: "prj_alpha",
    });
    expect(savedScopeFor("wsp_2", storage)?.projectId).toBe("prj_beta");
    expect(savedScopeFor("wsp_3", storage)).toBeNull();
  });

  it("round-trips through the JSON file and ignores corrupt entries", () => {
    const storage = memoryScopeStorage();
    storage.setItem(
      SCOPE_SETTINGS_KEY,
      JSON.stringify({
        version: 1,
        byWorkspace: {
          wsp_1: { organizationId: "account:usr_1", projectId: "prj_alpha" },
          wsp_2: { projectId: 7 },
          wsp_3: "not-an-object",
          "": { projectId: "prj_gamma" },
        },
      }),
    );
    const settings = readScopeSettings(storage);
    expect(settings.byWorkspace).toEqual({
      wsp_1: { organizationId: "account:usr_1", projectId: "prj_alpha" },
    });
  });

  it("treats unreadable storage as nothing remembered, not an error", () => {
    const storage = memoryScopeStorage();
    storage.setItem(SCOPE_SETTINGS_KEY, "{ not json");
    expect(readScopeSettings(storage)).toEqual({ version: 1, byWorkspace: {} });
    expect(savedScopeFor("wsp_1", storage)).toBeNull();
  });

  it("does not write an entry with nothing to remember", () => {
    const storage = memoryScopeStorage();
    saveScopeFor("wsp_1", EMPTY_SELECTION, storage);
    expect(savedScopeFor("wsp_1", storage)).toBeNull();
  });

  it("forgets one workspace without touching its neighbours", () => {
    const storage = memoryScopeStorage();
    saveScopeFor("wsp_1", selection, storage);
    saveScopeFor("wsp_2", selection, storage);
    forgetScopeFor("wsp_1", storage);
    expect(savedScopeFor("wsp_1", storage)).toBeNull();
    expect(savedScopeFor("wsp_2", storage)?.projectId).toBe("prj_alpha");
  });

  it("bounds the entry count to the newest workspaces", () => {
    const storage = memoryScopeStorage();
    for (let index = 0; index < 60; index += 1) {
      saveScopeFor(`wsp_${index}`, { ...selection, projectId: `prj_${index}` }, storage);
    }
    const keys = Object.keys(readScopeSettings(storage).byWorkspace);
    expect(keys).toHaveLength(50);
    expect(keys).toContain("wsp_59");
    expect(keys).not.toContain("wsp_0");
  });

  it("survives a storage that refuses writes", () => {
    const storage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(() => saveScopeFor("wsp_1", selection, storage)).not.toThrow();
  });
});

describe("selectionFromSaved", () => {
  it("uses only fields the settings can vouch for", () => {
    expect(selectionFromSaved(null, "wsp_1")).toEqual({
      ...EMPTY_SELECTION,
      workspaceId: "wsp_1",
    });
    expect(
      selectionFromSaved({ organizationId: "account:usr_1", projectId: null }, "wsp_1"),
    ).toEqual({
      organizationId: "account:usr_1",
      projectId: null,
      workspaceId: "wsp_1",
    });
  });
});

describe("sanitizeSelection", () => {
  it("drops unknown keys and blank values", () => {
    expect(
      sanitizeSelection({
        organizationId: "  account:usr_1 ",
        projectId: "   ",
        workspaceId: 3,
        extra: "ignored",
      }),
    ).toEqual({
      organizationId: "account:usr_1",
      projectId: null,
      workspaceId: null,
    });
    expect(sanitizeSelection(null)).toEqual(EMPTY_SELECTION);
  });
});

describe("scopeSummary", () => {
  it("names every level, including the ones that are missing", () => {
    const organizations = [{ id: "account:usr_1", name: "Ada", detail: "ada@example.com" }];
    const projects = [{ id: "prj_alpha", displayName: "Alpha" }];
    expect(
      scopeSummary(
        { organizationId: "account:usr_1", projectId: "prj_alpha", workspaceId: null },
        organizations,
        projects,
        [],
      ),
    ).toBe("Ada / Alpha / No workspace");
    expect(
      scopeSummary(
        { organizationId: null, projectId: null, workspaceId: null },
        organizations,
        projects,
        [],
      ),
    ).toBe("Local / No project / No workspace");
  });
});
