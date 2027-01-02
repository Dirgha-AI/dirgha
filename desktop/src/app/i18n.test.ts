import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { __setLocaleForTests, initI18n } from "./i18n";
import { ZH_CN } from "./i18n.zh-CN";

const i18n = initI18n();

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
  "app.start.",
  "onboarding.",
  "scope.",
  "identity.",
  "sso.",
  "extensions.",
  "lanes.",
  "automations.",
  "wiki.",
  "settings.telemetry.",
  "management.",
  "notifications.",
  "settings.notifications.",
  "marketplace.errors.",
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

/**
 * Read the string literal at the start of `text`, joining `+`-concatenated
 * pieces. Call sites wrap long copy that way, and reading only the first piece
 * silently drops the placeholders that live in the later ones.
 */
function literalAt(text: string): string | null {
  const run = /^\s*((?:"(?:[^"\\]|\\.)*"\s*(?:\+\s*)?)+)/.exec(text);
  if (!run) return null;
  return [...run[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)]
    .map((part) => unescapeQuoted(part[1]))
    .join("");
}

// Extract `t("key", "English")` and `t("key", { defaultValue: "English" })`.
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
      const direct = literalAt(rest);
      if (direct !== null) {
        dictionary[key] = direct;
        continue;
      }
      const tail = rest.slice(0, 1500);
      const named = /\bdefaultValue\s*:\s*/.exec(tail);
      if (!named) continue;
      const value = literalAt(tail.slice(named.index + named[0].length));
      if (value !== null) dictionary[key] = value;
    }
  }
  return dictionary;
}

/**
 * English defaults for keys whose copy is table-driven (SSO error codes,
 * automation intervals, session status tokens), stale UI keys still present in
 * the dictionary, and the shared recovery surface. Navigation's existing
 * literal t() keys are checked in DesktopSidebar.test.tsx.
 */
const EXTRA_EN: Record<string, string> = {
  "sidebar.agents": "Agent inbox",
  "sidebar.automations": "Automations",
  "sidebar.controlPlane": "Control plane",
  "sidebar.enterprise": "Enterprise",
  "sidebar.evidence": "Evidence",
  "sidebar.extensions": "Extensions",
  "sidebar.issues": "Issues",
  "sidebar.lanes": "Worktree lanes",
  "sidebar.mcp": "MCP",
  "sidebar.notifications": "Notifications",
  "sidebar.plugins": "Plugins",
  "sidebar.science": "Science runs",
  "sidebar.skills": "Skills",
  "sidebar.tasks": "Task manager",
  "sidebar.threads": "Sessions",
  "sidebar.wiki": "Repo wiki",
  "sidebar.marketplace": "Marketplace",
  "sidebar.marketplace.jobs": "Jobs/Orders",
  "sidebar.marketplace.wallet": "Wallet",
  "sidebar.marketplace.receipts": "Receipts",
  "sidebar.marketplace.disputes": "Disputes",
  "sidebar.marketplace.reputation": "Reputation",
  "sidebar.groups.work": "Work",
  "sidebar.groups.build": "Build",
  "sidebar.groups.knowledge": "Knowledge",
  "sidebar.groups.workspace": "Workspace",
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
  "handoff.savedPath": "Saved to {{path}}.",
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
  // Protocol proper nouns used verbatim.
  "sidebar.mcp",
  // Control plane remains the branded English destination in every locale.
  "sidebar.controlPlane",
  // Marketplace is the branded destination name in every locale.
  "sidebar.marketplace",
  "marketplace.title",
  "marketplace.eyebrow",
  "marketplace.subnavHeading",
  "mcp.category.api",
  "mcp.transport.http",
  "mcp.transport.sse",
  // Webhook is the standard technical term shown as a form label.
  "automations.workspace.webhook",
  // "Turn" is kept verbatim throughout the zh-CN copy as the product term.
  "inspector.details.turn",
  // Same identifier the shell prints, with the pid interpolated.
  "inspector.browserProof.url",
  "terminal.pid",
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
      const enPlaceholders = [...placeholders(EN_SCOPED[key])].sort();
      const zhPlaceholders = [...placeholders(zh)].sort();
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

/**
 * Keys that have no zh-CN entry as of this commit. English is the source of
 * truth and each `t()` call carries its English string as the defaultValue, so
 * an untranslated key renders English instead of a key name (see i18n.ts) —
 * zh-CN is partial by design, never a release blocker.
 *
 * This number may only go down: translate a batch, confirm with
 * `npx vitest run src/app/i18n.test.ts`, then lower it. A surface that ships
 * without translations raises the count and fails here, which is the point.
 *
 * Backlog on 21 Dec 2026, by surface: avatars 277, controlPlane 148,
 * enterprise 107, science 70, agents 58, tasks 48, settings 46, inspector 41,
 * browser 35, windows 35, git 32, verify 27, evidence 26, computer 23, plan 22,
 * inlineChat 18, issues 18, governance 15, approval 8,
 * commandPalette 7 (palette chrome; the footer's `↑↓ navigate` / `↵ select` /
 * `esc close` are still hard-coded in CommandPalette.tsx, not in a catalog),
 * recommendations 4, turn 3, confirm 2, thread 2.
 *
 * 1 Jan 2027: the agent inbox surface (`agents.*`, 41 keys) landed English
 * only, taking the count from 1082 to 1123; 13 more English-only keys landed
 * by main 4aee9446, taking it to 1136, and two more by main f0d7991c, taking
 * it to 1138. Two further English-only `agents.*` keys landed by main
 * 446868c3, taking it to 1140. Translate those batches to bring it back down.
 */
const KNOWN_UNTRANSLATED_KEYS = 1140;

/**
 * The contract above, applied to the whole catalog rather than a surface list.
 */
describe("desktop i18n catalog contract (partial by design)", () => {
  it("never ships an empty zh-CN value", () => {
    expect(
      Object.entries(ZH_CN)
        .filter(([, value]) => value.trim().length === 0)
        .map(([key]) => key),
    ).toEqual([]);
  });

  it("preserves placeholders for every key translated so far", () => {
    const mismatches: Array<{ key: string; en: string[]; zh: string[] }> = [];
    for (const [key, zh] of Object.entries(ZH_CN)) {
      const en = EN_ALL[key];
      // Table-driven keys (built from a variable, not a literal) have no
      // English source to compare against; their shape is covered by the
      // surface tests above and by the runtime assertions below.
      if (typeof en !== "string") continue;
      const enPlaceholders = [...placeholders(en)].sort();
      const zhPlaceholders = [...placeholders(zh)].sort();
      if (JSON.stringify(enPlaceholders) !== JSON.stringify(zhPlaceholders)) {
        mismatches.push({ key, en: enPlaceholders, zh: zhPlaceholders });
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("leaves no zh-CN value in English", () => {
    expect(
      Object.entries(ZH_CN)
        .filter(
          ([key, value]) =>
            value === EN_ALL[key] && !IDENTICAL_TO_EN_ALLOWLIST.has(key),
        )
        .map(([key]) => key),
    ).toEqual([]);
  });

  it("keeps the untranslated backlog from growing", () => {
    const untranslated = Object.keys(EN_ALL)
      .filter((key) => !(key in ZH_CN))
      .sort();
    expect(
      untranslated.length,
      `new untranslated keys:\n${untranslated.slice(0, 40).join("\n")}`,
    ).toBeLessThanOrEqual(KNOWN_UNTRANSLATED_KEYS);
  });

  it("renders zh-CN, falls back to English, and interpolates the same tokens", async () => {
    await __setLocaleForTests("zh-CN");
    expect(i18n.language).toBe("zh-CN");
    // Translated keys render their zh-CN string.
    expect(i18n.t("settings.title")).toBe("设置");
    expect(i18n.t("commandPalette.label")).toBe("命令面板");
    // A key with no translation in any catalog renders its English default,
    // never the key name.
    expect(i18n.t("__absent.key", "English default")).toBe("English default");
    // Interpolation tokens survive translation, so the value is still filled in.
    expect(i18n.t("scope.trigger", "Scope: {{scope}}", { scope: "Acme" })).toBe(
      "范围：Acme",
    );
    expect(document.documentElement.lang).toBe("zh-CN");
    await __setLocaleForTests("en");
    expect(document.documentElement.lang).toBe("en");
  });
});
