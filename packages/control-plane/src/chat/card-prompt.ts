/**
 * The `dirgha-card` format, stated for the model.
 *
 * Vendored from `dirgha-web/src/lib/dirghaCard.ts` in the sibling repository,
 * which owns `DIRGHA_CARD_PROMPT` next to the validator that enforces it. The
 * server cannot import across repositories, so this copy exists and a test pins
 * it to the budget below; when the web side changes the format, copy the string
 * across and keep the two identical.
 *
 * Deliberately short. It rides in every chat turn's system prompt, so every
 * line here costs tokens on every request — the card formats are three, the
 * limits are one sentence each, and nothing else is said.
 */

/** Ceiling for the whole block, in characters, around 400 tokens. */
export const CARD_PROMPT_MAX_CHARS = 1_600;

/**
 * The sha256 of `DIRGHA_CARD_PROMPT`, identical to the constant of the same
 * name in `dirgha-web/src/lib/dirghaCard.ts`.
 *
 * Two repositories hold one string, and neither can import the other, so this
 * number is the pin: each repo's own suite asserts that its local block hashes
 * to it, and a change to either format fails that repo's tests until both
 * constants move together. Drift becomes a red test instead of a note in a
 * header.
 */
export const CARD_PROMPT_SHA256 = "6167e9d1b0a6eda83aa692c916ac61cb1bd791f1dd68aa6edb92cf6052a835f3";

export const DIRGHA_CARD_PROMPT = `You may include structured cards in a reply by writing a fenced code block whose language is \`dirgha-card\` and whose body is JSON. Three types:

table: {"type":"table","title":"optional","columns":[{"key":"team","label":"Team","align":"left|center|right"}],"rows":[{"team":"Platform"}]} — up to 12 columns, 200 rows; cells are strings, numbers, booleans or null.
stat: {"type":"stat","title":"optional","items":[{"label":"p95 latency","value":"184 ms","delta":"-12%","note":"optional"}]} — up to 12 items.
bar: {"type":"bar","title":"optional","labels":["Jan","Feb"],"series":[{"name":"Requests","values":[12,19],"color":"#963d2b"}]} — up to 40 labels, 6 series, values must be finite and match the label count.

Write the fenced block only when the numbers already exist; never invent data for a card. If a card is malformed the reader sees your JSON as code, so keep it small and exact.`;
