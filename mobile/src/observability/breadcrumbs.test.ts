import test from "node:test";
import assert from "node:assert/strict";
import { BoundedBreadcrumbs } from "./breadcrumbs.ts";

test("keeps only the newest entries in a bounded ring buffer", () => {
  let now = 0;
  const trail = new BoundedBreadcrumbs({ max: 3, now: () => ++now });
  for (let i = 1; i <= 5; i += 1) {
    trail.add({ category: "nav", message: `screen ${i}` });
  }
  const snapshot = trail.snapshot();
  assert.equal(trail.size, 3);
  assert.deepEqual(
    snapshot.map((entry) => entry.message),
    ["screen 3", "screen 4", "screen 5"],
  );
  assert.deepEqual(
    snapshot.map((entry) => entry.timestamp),
    [3, 4, 5],
  );
});

test("redacts every field on entry", () => {
  const trail = new BoundedBreadcrumbs();
  trail.add({
    category: "auth",
    message: "sign-in for alice@example.com",
    level: "error",
    data: { token: "secret-value", contact: "bob@example.com", ok: 1 },
  });
  const [entry] = trail.snapshot();
  assert.equal(entry.message, "sign-in for [REDACTED]");
  assert.equal(entry.level, "error");
  assert.deepEqual(entry.data, {
    token: "[REDACTED]",
    contact: "[REDACTED]",
    ok: 1,
  });
});

test("caps serialised data size and defaults the level", () => {
  const trail = new BoundedBreadcrumbs({ maxDataLength: 32 });
  trail.add({
    category: "net",
    message: "request",
    data: { body: "the quick brown fox ".repeat(10) },
  });
  const [entry] = trail.snapshot();
  assert.equal(entry.level, "info");
  assert.equal(typeof entry.data, "string");
  assert.ok((entry.data as string).length <= 33);
});

test("zero capacity disables the trail and clear empties it", () => {
  const zero = new BoundedBreadcrumbs({ max: 0 });
  zero.add({ category: "x", message: "y" });
  assert.equal(zero.size, 0);

  const trail = new BoundedBreadcrumbs();
  trail.add({ category: "x", message: "y" });
  trail.clear();
  assert.deepEqual(trail.snapshot(), []);
});

test("snapshot is a copy: mutating it cannot touch the trail", () => {
  const trail = new BoundedBreadcrumbs();
  trail.add({ category: "x", message: "y", data: { n: 1 } });
  const first = trail.snapshot();
  (first[0].data as { n: number }).n = 99;
  const second = trail.snapshot();
  assert.deepEqual(second[0].data, { n: 1 });
});
