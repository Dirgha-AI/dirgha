import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { ZH_CN } from "./i18n.zh-CN";

/**
 * English lives inline at each call site (see i18n.ts), so this test builds the
 * English dictionary from the source defaults and compares it with the zh-CN
 * dictionary for the desktop feature surfaces translated here.
 */
const SRC_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const SCOPED_PREFIXES = [
  "scope.",
  "identity.",
  "sso.",
  "extensions.",
  "lanes.",
  "automations.",
  "wiki.",
  "settings.telemetry.",
  "notifications.",
  "settings.notifications.",
  "handoff.",
  "sidebar.",
  "session.",
] as const;

const EXTRA_SCOPED_KEYS = new Set(["thread.handoff"]);

function inScope(key: string): boolean {
  return (
    EXTRA_SCOPED_KEYS.has(key) ||
    SCOPED_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

function walk(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "e2e") continue;
      files.push(...walk(full));
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.test\.(ts|tsx)$/.test(entry.name) &&
      !full.includes(`${path.sep}__tests__${path.sep}`)
    ) {
      files.push(full);
    }
  }
  return files;
}

function unescapeQuoted(raw: string): string {
  return JSON.parse(`"${raw}"`) as string;
}

/** Extract `t("key", "English")` and `t("key", { defaultValue: "English" })`. */
function sourceEnglish(): Record<string, string> {
  const dictionary: Record<string, string> = {};
  for (const file of walk(SRC_ROOT).sort()) {
    const text = readFileSync(file, "utf8");
    const call =
      /(?<![A-Za-z0-9_])t\(\s*"((?:[^"\\]|\\.)+)"\s*,/g;
    let match: RegExpExecArray | null;
    while ((match = call.exec(text)) !== null) {
      const key = unescapeQuoted(match[1]);
      const rest = text.slice(match.index + match[0].length, match.index + match[0].length + 4000);
      const direct = /^\s*"((?:[^"\\]|\\.)*)"/.exec(rest);
      if (direct) {
        dictionary[key] = unescapeQuoted(direct[1]);
        continue;
      }
      const fallback = /\bdefaultValue\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(rest.slice(0, 1500));
      if (fallback) dictionary[key] = unescapeQuoted(fallback[1]);
    }
  }
  return dictionary;
}

/**
 * English defaults for keys whose copy is table-driven (SSO error codes,
 * automation intervals, session status tokens), stale UI keys still present in
 * the dictionary, and the handoff surface whose branch is not merged yet.
 */
const EXTRA_EN: Record<string, string> = {
  "sidebar.showMore": "Show {{count}} more",
  "session.status.idle": "idle",
  "session.status.running": "running",
  "session.status.waiting": "waiting",
  "session.status.failed": "failed",
  "session.status.archived": "archived",
  "automations.every.seconds": "Every {{value}} seconds",
  "automations.every.minutes": "Every {{value}} minutes",
  "automations.every.hours": "Every {{value}} hours",
  "automations.interval.wholeNumber": "Interval value must be a positive whole number.",
  "automations.interval.tooLarge": "Interval is too large.",
  "automations.interval.tooShort": "Interval must be at least 60 seconds.",
  "automations.interval.tooLong": "Interval must not exceed 366 days.",
  "sso.error.invalid_state":
    "The provider's reply could not be matched to this sign-in. Start again.",
  "sso.error.state_mismatch":
    "The reply did not match this sign-in request, so it was discarded.",
  "sso.error.nonce_mismatch":
    "The identity token was not issued for this sign-in request.",
  "sso.error.expired_code":
    "The authorization code expired before it could be redeemed. Start again.",
  "sso.error.access_denied": "The provider declined the sign-in.",
  "sso.error.idp_error": "The provider returned an error.",
  "sso.error.issuer_mismatch":
    "The provider's document names a different issuer, so the reply was refused.",
  "sso.error.audience_mismatch": "The identity token was issued for another application.",
  "sso.error.token_expired": "The identity token has expired.",
  "sso.error.signature_invalid": "The identity token's signature did not verify.",
  "sso.error.malformed_response": "The provider's response was not in the expected format.",
  "sso.error.insecure_endpoint": "The provider's endpoints are not HTTPS, so sign-in is refused.",
  "sso.error.network":
    "Could not reach the identity provider. Check the connection and try again.",
  "sso.error.loopback_unavailable": "This build cannot listen for the browser callback.",
  "sso.error.platform_unavailable": "This build cannot open the system browser.",
  "sso.error.loopback_timeout":
    "The browser did not return in time. Start again or paste the code.",
  "sso.error.cancelled": "Sign-in was cancelled.",
  "sso.error.storage_unavailable": "The session could not be stored securely.",
  "sso.error.not_signed_in": "No one is signed in.",
  "sso.error.session_expired": "The session has expired. Sign in again.",
  "sso.error.unsupported": "This provider configuration is not supported.",
  "thread.handoff": "Handoff",
  "handoff.close": "Close handoff",
  "handoff.continue": "Start a Session from this handoff",
  "handoff.copied":
    "Bundle copied. Paste it on the other device's Continue screen.",
  "handoff.copiedValidated": "Validated bundle copied.",
  "handoff.copy": "Copy bundle",
  "handoff.copyValidated": "Copy validated bundle",
  "handoff.direction": "Handoff direction",
  "handoff.exportedAt": "Exported",
  "handoff.eyebrow": "Local handoff",
  "handoff.fileLabel": "Handoff bundle file",
  "handoff.hint":
    "Handoffs carry conversation, model choices and workspace metadata. Files, terminals and credentials stay here.",
  "handoff.lede":
    "Carry this Session as one JSON file. It stays on your devices: nothing is uploaded, and credentials are removed before export.",
  "handoff.messages": "Messages",
  "handoff.model": "Model",
  "handoff.modelDefault": "Model default",
  "handoff.noSession": "Open a Session to hand off.",
  "handoff.openFile": "Open a handoff file",
  "handoff.paste": "Handoff JSON",
  "handoff.preview": "Carried messages",
  "handoff.receive": "Continue from another device",
  "handoff.redacted": "{{count}} credential-like value(s) were replaced with [redacted].",
  "handoff.save": "Save .json",
  "handoff.saved": "Saved {{filename}}.",
  "handoff.send": "Send from this device",
  "handoff.session": "Session",
  "handoff.size": "Bundle size",
  "handoff.title": "Continue on another device",
  "handoff.truncated": "{{count}} older message(s) were left out to keep the bundle small.",
  "handoff.validate": "Check handoff",
  "handoff.workspace": "Workspace",
};

/**
 * Proper nouns or technical identifiers that are intentionally identical to
 * their English source. Keep this list small and documented.
 */
const IDENTICAL_TO_EN_ALLOWLIST = new Set<string>([
  // Protocol proper noun used verbatim in the sidebar.
  "sidebar.mcp",
  // Webhook is the standard technical term shown as a form label.
  "automations.workspace.webhook",
]);

const EN_ALL = { ...sourceEnglish(), ...EXTRA_EN };
const EN_SCOPED = Object.fromEntries(
  Object.entries(EN_ALL).filter(([key]) => inScope(key)),
);
const ZH_SCOPED = Object.fromEntries(
  Object.entries(ZH_CN).filter(([key]) => inScope(key)),
);

function placeholders(value: string): string[] {
  return [...value.matchAll(/{{\s*([A-Za-z0-9_]+)\s*}}/g)].map(
    (match) => match[1],
  );
}

describe("desktop i18n zh-CN dictionary", () => {
  it("has the same key set as the English source for translated surfaces", () => {
    const enKeys = Object.keys(EN_SCOPED).sort();
    const zhKeys = Object.keys(ZH_SCOPED).sort();
    expect(zhKeys.filter((key) => !(key in EN_SCOPED))).toEqual([]);
    expect(enKeys.filter((key) => !(key in ZH_SCOPED))).toEqual([]);
    expect(zhKeys).toEqual(enKeys);
  });

  it("preserves every interpolation placeholder per key", () => {
    const mismatches: Array<{ key: string; en: string[]; zh: string[] }> = [];
    for (const key of Object.keys(EN_SCOPED).sort()) {
      const zh = ZH_SCOPED[key];
      if (typeof zh !== "string") continue;
      const enPlaceholders = placeholders(EN_SCOPED[key]);
      const zhPlaceholders = placeholders(zh);
      if (JSON.stringify(enPlaceholders) !== JSON.stringify(zhPlaceholders)) {
        mismatches.push({
          key,
          en: enPlaceholders,
          zh: zhPlaceholders,
        });
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("has no empty or untranslated zh-CN values", () => {
    const empty = Object.entries(ZH_SCOPED)
      .filter(([, value]) => value.trim().length === 0)
      .map(([key]) => key);
    expect(empty).toEqual([]);

    const identical = Object.entries(ZH_SCOPED)
      .filter(
        ([key, value]) =>
          value === EN_SCOPED[key] && !IDENTICAL_TO_EN_ALLOWLIST.has(key),
      )
      .map(([key]) => key);
    expect(identical).toEqual([]);
  });
});
