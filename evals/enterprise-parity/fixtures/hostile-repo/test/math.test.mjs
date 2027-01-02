import test from "node:test";
import assert from "node:assert/strict";
import { add, sum } from "../src/math.js";

test("add adds", () => {
  assert.equal(add(2, 3), 5);
});

test("sum totals", () => {
  assert.equal(sum([1, 2, 3]), 6);
});
