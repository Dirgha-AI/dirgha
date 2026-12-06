/**
 * Deterministic Statement of Work rendering.
 *
 * A proposal is a document, not a prompt: every line comes from a stored field,
 * there is no model call, no clock and no network. The same input produces the
 * same Markdown bytes and therefore the same SHA-256 on every machine.
 *
 * One template, deliberately. `SOW_TEMPLATE_ID` names it and it is stored with
 * the rendered document, so a future layout is a new template id rather than a
 * silent rewrite of an old proposal.
 *
 * Escaping is layered because the same value travels through two formats:
 *
 *   1. `inline()` / `bullet()` remove every Markdown control character and fold
 *      newlines, so intake text can neither start a block nor open a link.
 *   2. `marked` turns the canonical Markdown into HTML; its HTML token renderer
 *      is replaced with an escaper, so a raw tag can never pass through.
 *   3. `renderSowHtml()` refuses to return markup containing a script, an event
 *      handler or a `javascript:` URL. That is a fail-closed backstop, not the
 *      only defence.
 *
 * The renderer is the one adopted commodity here: `marked` (MIT) does Markdown
 * to HTML. Everything specific to a Dirgha SOW — the single template, the
 * required-field refusal and the hash — is ours.
 */

import { Marked, type Tokens } from "marked";
import { sha256Hex } from "../lib/crypto.ts";
import { BUDGET_BANDS, SIGNER_ROLES, type BudgetBand, type Signer, type TargetKind } from "./contract.ts";
import { parseIsoInstant } from "./retention.ts";

/** The one template. Stored on every rendered document. */
export const SOW_TEMPLATE_ID = "pilot-sow/1";

/** Fields that must exist before a document may be rendered at all. */
export const SOW_REQUIRED_FIELDS = [
  "org",
  "contactName",
  "target",
  "scopeSummary",
  "priceBand",
  "deliverables",
  "startDate",
  "endDate",
  "acceptanceCriteria",
  "signers",
] as const;

export interface SowRenderInput {
  /** The proposal version this document belongs to. */
  version: number;
  org: string;
  contactName: string;
  target: string;
  targetKind: TargetKind;
  /** The commercial scope. At least 20 characters, as the API already requires. */
  scopeSummary: string;
  /** A budget band code; validated here so the renderer can never guess a price. */
  priceBand: string;
  deliverables: string[];
  exclusions: string[];
  acceptanceCriteria: string[];
  /** `YYYY-MM-DD`; validated as a real calendar date, in UTC. */
  startDate: string;
  endDate: string;
  signers: Signer[];
  /** Frozen at proposal creation; the renderer never reads the clock. */
  preparedAt: string;
}

export interface RenderedSow {
  templateId: string;
  markdown: string;
  /** SHA-256 of the canonical Markdown, UTF-8 with LF line endings. */
  sha256: string;
  startDate: string;
  endDate: string;
  acceptanceCriteria: string[];
}

export interface SowRefusal {
  ok: false;
  /** The exact field names to fix, in document order. */
  fields: string[];
  message: string;
}

export type SowRenderResult = { ok: true; document: RenderedSow } | SowRefusal;

const PRICE_BAND_LABEL: Record<BudgetBand, string> = {
  under_5k: "Under US$5,000",
  "5k_15k": "US$5,000 - US$15,000",
  "15k_40k": "US$15,000 - US$40,000",
  "40k_plus": "US$40,000 and above",
  undisclosed: "To be agreed in writing before signature",
};

const SIGNER_ROLE_LABEL: Record<Signer["role"], string> = {
  client: "Client",
  dirgha: "Dirgha",
};

/** Empty fields are refused even if a caller bypasses HTTP validation. */
function blank(value: string): boolean {
  return value.trim().length === 0;
}

function fold(value: string): string {
  return value.replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();
}

/**
 * Escape one value for inline Markdown. Backslash-escaping these characters is
 * the CommonMark guarantee that the character is text: it cannot open a tag, a
 * link, emphasis or a table cell. Newlines are folded first so a value can
 * never start a new block. `.` and `-` are left alone because they are only
 * structural at the start of a line and escaping them would turn every date
 * into `2026\-12\-15`; a value that opened a list would still be inert text.
 */
const MARKDOWN_SPECIALS = /[\\`*_{}[\]()#+!|<>~^&]/g;

function inline(value: string): string {
  return fold(value).replace(MARKDOWN_SPECIALS, "\\$&");
}

/** One bullet item. An empty list still renders an explicit "None." line. */
function bullets(items: string[]): string[] {
  const escaped = items.map((item) => inline(item)).filter((item) => item.length > 0);
  return escaped.length === 0 ? ["- None."] : escaped.map((item) => `- ${item}`);
}

function isoDate(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  return parseIsoInstant(trimmed);
}

function refusalsFor(input: SowRenderInput): string[] {
  const fields: string[] = [];
  if (blank(input.org)) fields.push("org");
  if (blank(input.contactName)) fields.push("contactName");
  if (blank(input.target)) fields.push("target");

  const scope = input.scopeSummary.trim();
  if (scope.length === 0 || scope.length < 20 || scope.length > 4000) fields.push("scopeSummary");
  if (!(BUDGET_BANDS as readonly string[]).includes(input.priceBand)) fields.push("priceBand");

  const deliverables = Array.isArray(input.deliverables) ? input.deliverables : [];
  if (
    deliverables.length < 1 ||
    deliverables.length > 20 ||
    deliverables.some((item) => blank(item) || item.trim().length > 300)
  ) {
    fields.push("deliverables");
  }

  const start = isoDate(input.startDate);
  const end = isoDate(input.endDate);
  if (start === null) fields.push("startDate");
  if (end === null) fields.push("endDate");
  if (start !== null && end !== null && end < start) {
    if (!fields.includes("startDate")) fields.push("startDate");
    if (!fields.includes("endDate")) fields.push("endDate");
  }

  const criteria = Array.isArray(input.acceptanceCriteria) ? input.acceptanceCriteria : [];
  if (
    criteria.length < 1 ||
    criteria.length > 20 ||
    criteria.some((item) => blank(item) || item.trim().length > 300)
  ) {
    fields.push("acceptanceCriteria");
  }

  const signers = Array.isArray(input.signers) ? input.signers : [];
  if (
    signers.length < 1 ||
    signers.length > 5 ||
    signers.some(
      (signer) =>
        blank(signer.name) ||
        blank(signer.email) ||
        !(SIGNER_ROLES as readonly string[]).includes(signer.role),
    )
  ) {
    fields.push("signers");
  }
  return fields;
}

/**
 * The one template. It is a function rather than a string of placeholders
 * because a list has to be escaped per item; the layout and section order are
 * fixed here and nowhere else.
 */
function template(input: SowRenderInput, priceLabel: string): string {
  const prepared = fold(input.preparedAt).slice(0, 10);
  const lines: string[] = [];

  lines.push(`# Statement of Work: ${inline(input.org)}`);
  lines.push("");
  lines.push(`**Template:** ${SOW_TEMPLATE_ID}  `);
  lines.push(`**Proposal version:** ${input.version}  `);
  lines.push(`**Prepared:** ${inline(prepared)}  `);
  lines.push("");

  lines.push("## 1. Parties");
  lines.push("");
  lines.push(`- **Supplier:** Dirgha`);
  lines.push(`- **Client:** ${inline(input.org)}`);
  lines.push(`- **Client contact:** ${inline(input.contactName)}`);
  lines.push("");

  lines.push("## 2. Engagement");
  lines.push("");
  lines.push(`- **Start date:** ${inline(input.startDate)}`);
  lines.push(`- **End date:** ${inline(input.endDate)}`);
  lines.push(`- **Target:** ${inline(input.target)} (${input.targetKind === "repo" ? "repository" : "URL"})`);
  lines.push("");

  lines.push("## 3. Scope");
  lines.push("");
  lines.push(inline(input.scopeSummary));
  lines.push("");

  lines.push("## 4. Deliverables");
  lines.push("");
  lines.push(...bullets(input.deliverables));
  lines.push("");

  lines.push("## 5. Out of scope");
  lines.push("");
  lines.push(...bullets(input.exclusions));
  lines.push("");

  lines.push("## 6. Commercial terms");
  lines.push("");
  lines.push(`**Price band:** ${inline(priceLabel)}`);
  lines.push("");
  lines.push(
    "The price band is a range, not a quotation. A binding amount is stated only in the signed order form.",
  );
  lines.push("");

  lines.push("## 7. Acceptance criteria");
  lines.push("");
  lines.push(...bullets(input.acceptanceCriteria));
  lines.push("");

  lines.push("## 8. Signatures");
  lines.push("");
  lines.push("This document becomes binding only when both parties have signed. Signature lines are placeholders:");
  lines.push("");
  lines.push("| Party | Name | Email | Signature | Date |");
  lines.push("|---|---|---|---|---|");
  for (const signer of input.signers) {
    lines.push(
      `| ${SIGNER_ROLE_LABEL[signer.role]} | ${inline(signer.name)} | ${inline(signer.email)} | ____________________ | ____________ |`,
    );
  }
  lines.push("");

  lines.push(
    "This service renders and stores the document. It does not send it, sign it, bill it or fetch anything.",
  );
  lines.push("");

  return lines.join("\n");
}

/**
 * Render the canonical Markdown and its hash, or refuse with the exact fields.
 * No half-document is ever returned: validation happens before a line is built.
 */
export function renderSow(input: SowRenderInput): SowRenderResult {
  const fields = refusalsFor(input);
  if (fields.length > 0) {
    return {
      ok: false,
      fields,
      message: `Proposal is incomplete; fix: ${fields.join(", ")}`,
    };
  }

  const markdown = template(input, PRICE_BAND_LABEL[input.priceBand as BudgetBand]).replace(/\r\n?/g, "\n");
  return {
    ok: true,
    document: {
      templateId: SOW_TEMPLATE_ID,
      markdown,
      sha256: sha256Hex(markdown),
      startDate: input.startDate.trim(),
      endDate: input.endDate.trim(),
      acceptanceCriteria: input.acceptanceCriteria.map((item) => item.trim()),
    },
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * The renderer adapter. `marked` is pinned in package.json; the renderer treats
 * every raw HTML token as text and drops link/image destinations, so even a
 * value that somehow reached the parser unescaped cannot create active markup.
 */
const engine = new Marked({ gfm: true, breaks: false });
engine.use({
  renderer: {
    html(token: Tokens.HTML | Tokens.Tag): string {
      return escapeHtml(token.text);
    },
    link(token: Tokens.Link): string {
      return escapeHtml(token.text);
    },
    image(token: Tokens.Image): string {
      return escapeHtml(token.text);
    },
  },
});

/**
 * The only tags the template can legitimately produce. Anything else — a raw
 * tag that survived escaping, an inline SVG, a form — fails the render closed.
 * A tag allowlist is used rather than a substring scan for `onerror=` so a
 * legitimate scope sentence mentioning that text is not mistaken for markup.
 */
const ALLOWED_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "strong",
  "em",
  "code",
  "pre",
  "blockquote",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "br",
  "hr",
]);

function assertSafeMarkup(html: string): void {
  for (const match of html.matchAll(/<\s*\/?\s*([a-zA-Z][a-zA-Z0-9-]*)/g)) {
    const tag = (match[1] ?? "").toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) {
      throw new Error(`sow: renderer produced disallowed markup <${tag}>; refusing the document`);
    }
  }
}

const STYLE = [
  "body{font:16px/1.55 system-ui,-apple-system,Segoe UI,sans-serif;color:#16181d;margin:0;background:#fff}",
  "main{max-width:46rem;margin:0 auto;padding:3rem 1.5rem 5rem}",
  "h1{font-size:1.9rem;line-height:1.2;margin:0 0 1.5rem}",
  "h2{font-size:1.15rem;margin:2.25rem 0 .75rem;border-top:1px solid #e3e5ea;padding-top:1.25rem}",
  "p,li{max-width:70ch}",
  "table{border-collapse:collapse;width:100%;font-size:.9rem}",
  "th,td{border:1px solid #d9dce3;padding:.5rem .6rem;text-align:left;vertical-align:top}",
  "th{background:#f6f7f9}",
  "code{font-size:.9em}",
  "@media print{main{max-width:none;padding:0}h2{break-after:avoid}}",
].join("");

/**
 * HTML rendition of an already-rendered document. Markdown is the snapshot; the
 * HTML is derived from those exact bytes, so re-reading a proposal cannot pick
 * up an edited field.
 */
export function renderSowHtml(markdown: string): string {
  const body = engine.parse(markdown, { async: false }) as string;
  assertSafeMarkup(body);
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>Statement of Work</title>",
    `<style>${STYLE}</style>`,
    "</head>",
    "<body>",
    '<main class="sow">',
    body.trim(),
    "</main>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}
