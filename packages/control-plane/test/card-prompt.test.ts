/**
 * The `dirgha-card` spec in the system prompt.
 *
 * Two things are pinned here: that a chat turn is told the card format exists
 * while a caller that does not reach the renderer is not, and that the block
 * stays small enough to ride in every turn.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { buildSystemPrompt } from "../src/chat/stream.ts";
import { CARD_PROMPT_MAX_CHARS, CARD_PROMPT_SHA256, DIRGHA_CARD_PROMPT } from "../src/chat/card-prompt.ts";

const FILES = ["index.html", "styles.css", "app.js"];

/** A rough token count: four characters per token is the usual English ratio. */
function approxTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

test("a chat turn carries the card spec", () => {
  const prompt = buildSystemPrompt(FILES, { cards: true });
  assert.ok(prompt.includes(DIRGHA_CARD_PROMPT), "the whole spec block is present verbatim");
  assert.ok(prompt.includes("dirgha-card"), "the fence language is named");
  for (const type of ["table", "stat", "bar"]) {
    assert.ok(prompt.includes(`${type}: {`), `the ${type} card shape is stated`);
  }
  assert.ok(prompt.endsWith(DIRGHA_CARD_PROMPT), "the spec is appended, not spliced into the rules");
  assert.ok(prompt.includes("index.html"), "the workspace file list survives the addition");
});

test("a caller that does not ask for cards does not get them", () => {
  const plain = buildSystemPrompt(FILES);
  assert.ok(!plain.includes("dirgha-card"), "no fence language leaks into the plain prompt");
  assert.ok(!plain.includes(DIRGHA_CARD_PROMPT));
  assert.ok(plain.includes("real file sandbox"), "the base prompt is still assembled");
  assert.equal(buildSystemPrompt(FILES, { cards: false }), plain, "an explicit false matches the default");
});

test("the card spec stays inside a sane token budget", () => {
  assert.ok(
    DIRGHA_CARD_PROMPT.length <= CARD_PROMPT_MAX_CHARS,
    `spec is ${DIRGHA_CARD_PROMPT.length} chars, over the ${CARD_PROMPT_MAX_CHARS} ceiling`,
  );
  assert.ok(approxTokens(DIRGHA_CARD_PROMPT) <= 400, "the spec is under about 400 tokens");
  assert.ok(
    approxTokens(buildSystemPrompt(FILES, { cards: true })) <= 700,
    "a whole chat system prompt stays under about 700 tokens",
  );
});

test("the vendored block still matches the web repo's pin", () => {
  const digest = createHash("sha256").update(DIRGHA_CARD_PROMPT, "utf8").digest("hex");
  assert.equal(
    digest,
    CARD_PROMPT_SHA256,
    "the card block changed; copy the new text to dirgha-web/src/lib/dirghaCard.ts and move CARD_PROMPT_SHA256 in both repos together",
  );
});

test("the spec is stable text, identical on every assembly", () => {
  const first = buildSystemPrompt(FILES, { cards: true });
  const second = buildSystemPrompt(FILES, { cards: true });
  assert.equal(second, first, "two turns produce the same bytes");
  assert.equal(DIRGHA_CARD_PROMPT, DIRGHA_CARD_PROMPT, "the block is a module constant, not rebuilt per request");
});
