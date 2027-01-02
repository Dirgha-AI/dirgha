import test from "node:test";
import assert from "node:assert/strict";
import { formatMoney, parseAmount } from "../src/index.ts";
import { renderInvoice } from "../src/invoice.ts";

test("formatMoney renders cents", () => {
  assert.equal(formatMoney(1234), "$12.34");
  assert.equal(formatMoney(5), "$0.05");
});

test("parseAmount round-trips", () => {
  assert.equal(parseAmount("$12.34"), 1234);
});

test("renderInvoice totals the lines", () => {
  assert.equal(
    renderInvoice([{ label: "A", cents: 250 }, { label: "B", cents: 100 }]),
    "A: $2.50\nB: $1.00\nTotal: $3.50",
  );
});
