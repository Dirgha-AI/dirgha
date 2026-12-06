/**
 * Pilot intake validation.
 *
 * Strict by design: unknown fields are rejected, every free-text field has a
 * length bound and a control-character rule, enumerations are closed, and
 * consent must be the boolean `true` rather than a truthy string. An intake that
 * fails any rule is answered with the field's rule and is not stored.
 *
 * `website` is the honeypot: a real visitor never sees it, so a value there is a
 * bot. The row is still stored with a `tripped` verdict for audit, but the
 * requester is told nothing about the classification — only a spammer benefits
 * from learning which check fired.
 */

import { isRecord, optionalString, requireString } from "../http/context.ts";
import { badRequest } from "../http/errors.ts";
import { normalizeLeadEmail, normalizeSource } from "../leads/routes.ts";
import {
  BUDGET_BANDS,
  DATA_SENSITIVITY,
  TIMELINES,
  type BudgetBand,
  type DataSensitivity,
  type HoneypotResult,
  type TargetKind,
  type Timeline,
} from "./contract.ts";

const ORG_MAX = 120;
const NAME_MAX = 120;
const TARGET_MAX = 500;
const SCOPE_MIN = 20;
const SCOPE_MAX = 2000;

/** Control characters except tab (0x09), newline (0x0a) and return (0x0d). */
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const ALLOWED_FIELDS = new Set([
  "org",
  "contactName",
  "contactEmail",
  "target",
  "scope",
  "dataSensitivity",
  "timeline",
  "budgetBand",
  "consent",
  "source",
  "website",
]);

/** `owner/repo`, or a forge URL for that same shape. */
const FORGE_REPO = /^(?:(?:https?:\/\/|git@)?(?:github\.com|gitlab\.com|codeberg\.org|bitbucket\.org)[/:])?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/;
const HTTP_URL = /^https?:\/\/[^\s]+$/i;
/** A URL whose authority carries `user:pass@` would copy a secret into the database. */
const URL_WITH_CREDENTIALS = /^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*@/i;

export interface PilotIntake {
  org: string;
  contactName: string;
  contactEmail: string;
  target: string;
  targetKind: TargetKind;
  scope: string;
  dataSensitivity: DataSensitivity;
  timeline: Timeline;
  budgetBand: BudgetBand;
  source: string;
}

export interface ParsedIntake {
  intake: PilotIntake;
  honeypot: HoneypotResult;
}

function singleLine(value: string, field: string, maxLength: number): string {
  if (value.length > maxLength) throw badRequest(`Field "${field}" exceeds ${maxLength} characters`);
  if (/[\r\n]/.test(value) || CONTROL_CHARS.test(value)) {
    throw badRequest(`Field "${field}" must be a single line`);
  }
  return value;
}

function enumField<T extends string>(
  body: Record<string, unknown>,
  field: string,
  allowed: readonly T[],
): T {
  const raw = requireString(body, field, { maxLength: 40 });
  if (!(allowed as readonly string[]).includes(raw)) {
    throw badRequest(`Field "${field}" must be one of ${allowed.join(", ")}`);
  }
  return raw as T;
}

/** Classify a target as a repository reference or a plain URL, rejecting both. */
export function classifyTarget(raw: string): { target: string; targetKind: TargetKind } {
  const target = singleLine(raw, "target", TARGET_MAX);
  if (URL_WITH_CREDENTIALS.test(target)) {
    throw badRequest('Field "target" must not embed credentials');
  }
  if (FORGE_REPO.test(target)) return { target, targetKind: "repo" };
  if (HTTP_URL.test(target)) return { target, targetKind: "url" };
  throw badRequest(
    'Field "target" must be a repository (owner/repo or a forge URL) or an https URL',
  );
}

export function parsePilotIntake(body: unknown): ParsedIntake {
  if (!isRecord(body)) throw badRequest("Request body must be a JSON object");

  const unknown = Object.keys(body).filter((key) => !ALLOWED_FIELDS.has(key));
  if (unknown.length > 0) {
    throw badRequest(`Unknown field(s): ${unknown.sort().join(", ")}`);
  }

  const org = singleLine(requireString(body, "org", { maxLength: ORG_MAX }), "org", ORG_MAX);
  if (org.length < 2) throw badRequest('Field "org" must be at least 2 characters');

  const contactName = singleLine(
    requireString(body, "contactName", { maxLength: NAME_MAX }),
    "contactName",
    NAME_MAX,
  );
  if (contactName.length < 2) throw badRequest('Field "contactName" must be at least 2 characters');

  const contactEmail = normalizeLeadEmail(requireString(body, "contactEmail", { maxLength: 254 }));

  const { target, targetKind } = classifyTarget(
    requireString(body, "target", { maxLength: TARGET_MAX }),
  );

  const scopeRaw = requireString(body, "scope", { maxLength: SCOPE_MAX });
  if (CONTROL_CHARS.test(scopeRaw)) {
    throw badRequest('Field "scope" contains unsupported control characters');
  }
  const scope = scopeRaw.replace(/\r\n/g, "\n");
  if (scope.length < SCOPE_MIN) {
    throw badRequest(`Field "scope" must be at least ${SCOPE_MIN} characters`);
  }

  const dataSensitivity = enumField(body, "dataSensitivity", DATA_SENSITIVITY);
  const timeline = enumField(body, "timeline", TIMELINES);
  const budgetBand = enumField(body, "budgetBand", BUDGET_BANDS);

  if (body.consent !== true) {
    throw badRequest('Field "consent" must be true: the requester has to opt in');
  }

  const sourceRaw = optionalString(body, "source");
  const source = sourceRaw ? normalizeSource(sourceRaw) : "pilot";

  const honeypot: HoneypotResult = optionalString(body, "website") ? "tripped" : "clean";

  return {
    intake: {
      org,
      contactName,
      contactEmail,
      target,
      targetKind,
      scope,
      dataSensitivity,
      timeline,
      budgetBand,
      source,
    },
    honeypot,
  };
}
