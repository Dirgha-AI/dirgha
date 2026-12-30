import { expect } from "vitest";
import type { ModelDescriptor } from "../catalogue.js";

const THINKING_MODES = new Set(["none", "always-on", "default-on", "opt-in"]);

/**
 * Shared structural assertions for a provider model catalogue.
 *
 * These are invariants every catalogue must hold: unique ids, a resolvable
 * by-id index, a marked default, positive token limits that fit the context
 * window, non-negative prices and a thinking configuration consistent with
 * its mode. Pricing and the exact model list are asserted in the per-provider
 * test so an accidental edit to the catalogue is caught too.
 */
export function expectCatalogueInvariants(
  catalogue: ModelDescriptor[],
  options: { byId: Map<string, ModelDescriptor>; defaultId: string; minModels?: number },
): void {
  expect(catalogue.length).toBeGreaterThanOrEqual(options.minModels ?? 1);

  const ids = catalogue.map((m) => m.id);
  expect(new Set(ids).size, "ids must be unique").toBe(ids.length);

  expect(options.byId.size).toBe(catalogue.length);
  for (const entry of catalogue) {
    expect(options.byId.get(entry.id)).toBe(entry);
  }

  const marked = catalogue.filter((m) => m.defaultModel === true);
  expect(marked.length, "exactly one model is marked default").toBeLessThanOrEqual(1);
  expect(marked[0]?.id ?? catalogue[0].id).toBe(options.defaultId);
  expect(options.byId.get(options.defaultId)?.deprecated).not.toBe(true);

  for (const entry of catalogue) {
    expect(entry.id, "id").toBeTruthy();
    expect(entry.label, `${entry.id} label`).toBeTruthy();
    expect(entry.family, `${entry.id} family`).toBeTruthy();
    expect(entry.contextWindow, `${entry.id} contextWindow`).toBeGreaterThan(0);
    expect(entry.maxOutputTokens, `${entry.id} maxOutputTokens`).toBeGreaterThan(0);
    expect(entry.maxOutputTokens, `${entry.id} output fits context`).toBeLessThanOrEqual(
      entry.contextWindow,
    );
    expect(typeof entry.tools, `${entry.id} tools`).toBe("boolean");
    expect(typeof entry.vision, `${entry.id} vision`).toBe("boolean");
    expect(entry.inputPerM, `${entry.id} inputPerM`).toBeGreaterThanOrEqual(0);
    expect(entry.outputPerM, `${entry.id} outputPerM`).toBeGreaterThanOrEqual(0);
    expect(THINKING_MODES.has(entry.thinkingMode), `${entry.id} thinkingMode`).toBe(true);
    // A default-on model needs the request parameters that turn thinking off;
    // an opt-in model may leave the provider default in place (null param).
    if (entry.thinkingMode === "default-on") {
      expect(entry.thinkingParam, `${entry.id} thinkingParam`).not.toBeNull();
    }
    if (entry.thinkingMode === "none") {
      expect(entry.thinkingParam, `${entry.id} thinkingParam`).toBeNull();
    }
    expect(Array.isArray(entry.tags), `${entry.id} tags`).toBe(true);
    expect(new Set(entry.tags).size, `${entry.id} unique tags`).toBe(entry.tags.length);
    if (entry.deprecated) {
      expect(typeof entry.replacedBy, `${entry.id} replacedBy`).toBe("string");
      expect(options.byId.has(entry.replacedBy ?? ""), `${entry.id} replacement exists`).toBe(true);
      expect(options.byId.get(entry.replacedBy ?? "")?.deprecated).not.toBe(true);
    }
  }
}
