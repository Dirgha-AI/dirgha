import { describe, expect, it } from "vitest";

import {
  isEditableTarget,
  isSettingsSearchFocusShortcut,
  isSettingsShortcut,
} from "./settingsKeyboard";

describe("settings keyboard helpers", () => {
  it("matches Ctrl+, and Cmd+, only without alt/shift", () => {
    expect(
      isSettingsShortcut({ key: ",", ctrlKey: true, metaKey: false, altKey: false }),
    ).toBe(true);
    expect(
      isSettingsShortcut({ key: ",", ctrlKey: false, metaKey: true, altKey: false }),
    ).toBe(true);
    expect(
      isSettingsShortcut({ key: ",", ctrlKey: true, metaKey: false, altKey: true }),
    ).toBe(false);
    expect(
      isSettingsShortcut({
        key: ",",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: true,
      }),
    ).toBe(false);
    expect(
      isSettingsShortcut({ key: ".", ctrlKey: true, metaKey: false, altKey: false }),
    ).toBe(false);
    expect(
      isSettingsShortcut({ key: ",", ctrlKey: false, metaKey: false, altKey: false }),
    ).toBe(false);
  });

  it("matches bare / for focusing settings search", () => {
    expect(
      isSettingsSearchFocusShortcut({
        key: "/",
        ctrlKey: false,
        metaKey: false,
        altKey: false,
      }),
    ).toBe(true);
    expect(
      isSettingsSearchFocusShortcut({
        key: "/",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
      }),
    ).toBe(false);
    expect(
      isSettingsSearchFocusShortcut({
        key: "/",
        ctrlKey: false,
        metaKey: false,
        altKey: true,
      }),
    ).toBe(false);
    expect(
      isSettingsSearchFocusShortcut({
        key: "?",
        ctrlKey: false,
        metaKey: false,
        altKey: false,
      }),
    ).toBe(false);
  });

  it("recognizes typing targets so / is not stolen from inputs", () => {
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const select = document.createElement("select");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const textbox = document.createElement("div");
    textbox.setAttribute("role", "textbox");
    const combobox = document.createElement("div");
    combobox.setAttribute("role", "combobox");
    const plain = document.createElement("div");
    const body = document.body;

    expect(isEditableTarget(input)).toBe(true);
    expect(isEditableTarget(textarea)).toBe(true);
    expect(isEditableTarget(select)).toBe(true);
    expect(isEditableTarget(editable)).toBe(true);
    expect(isEditableTarget(textbox)).toBe(true);
    expect(isEditableTarget(combobox)).toBe(true);
    expect(isEditableTarget(plain)).toBe(false);
    expect(isEditableTarget(body)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});
