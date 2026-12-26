import assert from "node:assert/strict";
import { test } from "node:test";
import { countSemanticIncomplete } from "../../desktop/scripts/a11y-semantic-incomplete.mjs";
test("counts stale ARIA references separately from gradient contrast", () => {
  assert.equal(countSemanticIncomplete([
    { id: "aria-valid-attr-value", nodes: [{}, {}] },
    { id: "color-contrast", nodes: [{}, {}, {}] },
  ]), 2);
  assert.equal(countSemanticIncomplete([{ id: "color-contrast", nodes: [{}] }]), 0);
  assert.equal(countSemanticIncomplete([{ id: "aria-required-attr", nodes: [{}] }]), 1);
  assert.equal(countSemanticIncomplete([]), 0);
  assert.equal(countSemanticIncomplete([{ id: "aria-valid-attr-value", nodes: [{
    target: [".workspace"],
    html: '<section aria-labelledby="thread-title">',
  }] }]), 1);
});
