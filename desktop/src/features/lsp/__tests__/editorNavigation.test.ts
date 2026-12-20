import { describe, expect, it } from "vitest";

import {
  isGoToDefinitionClick,
  keyToLspAction,
} from "../editorNavigation";

describe("keyToLspAction", () => {
  it("maps F12 to definition and Shift+F12 to references", () => {
    expect(keyToLspAction({ key: "F12" })).toBe("definition");
    expect(keyToLspAction({ key: "F12", shiftKey: true })).toBe("references");
    expect(keyToLspAction({ key: "F12", ctrlKey: true })).toBeNull();
  });

  it("maps Ctrl/Cmd+Shift+O to the symbol picker", () => {
    expect(keyToLspAction({ key: "o", ctrlKey: true, shiftKey: true })).toBe(
      "documentSymbols",
    );
    expect(keyToLspAction({ key: "O", metaKey: true, shiftKey: true })).toBe(
      "documentSymbols",
    );
    expect(keyToLspAction({ key: "o", ctrlKey: true })).toBeNull();
    expect(keyToLspAction({ key: "o", ctrlKey: true, shiftKey: true, altKey: true })).toBeNull();
  });

  it("ignores unrelated keys", () => {
    expect(keyToLspAction({ key: "p", ctrlKey: true })).toBeNull();
    expect(keyToLspAction({ key: "Escape" })).toBeNull();
  });
});

describe("isGoToDefinitionClick", () => {
  it("accepts Cmd/Ctrl + primary click only", () => {
    expect(isGoToDefinitionClick({ button: 0, metaKey: true })).toBe(true);
    expect(isGoToDefinitionClick({ button: 0, ctrlKey: true })).toBe(true);
    expect(isGoToDefinitionClick({ button: 0 })).toBe(false);
    expect(isGoToDefinitionClick({ button: 1, metaKey: true })).toBe(false);
    expect(isGoToDefinitionClick({ button: 2, ctrlKey: true })).toBe(false);
  });
});
