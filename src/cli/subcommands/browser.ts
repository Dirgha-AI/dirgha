/**
 * `dirgha browser <url>` — navigate the tinybrowser daemon to a URL,
 * optionally run gated click/type actions, and save a PNG screenshot
 * (Antigravity `/browser` parity; slice 2 adds click/type).
 *
 *   dirgha browser <url> [--screenshot <path>] [--out-dir <dir>]
 *                      [--binary <path>] [--json] [--timeout <ms>]
 *                      [--click <css>] [--type <css> <text>]
 *                      [--tab <name>] [--receipts <path>]
 *
 * Flow: gate (below) → locate tinybrowser (never downloaded) → plain
 * `tinybrowser daemon start` (retry once with `--no-sandbox` only when
 * stderr/output names Landlock) → CDP over the global WebSocket
 * (`/json/version` → `Target.createTarget` → flattened
 * `Target.attachToTarget` → `Page.enable`/`Page.navigate` →
 * `Page.loadEventFired` → gated actions in argv order → title/href →
 * `Page.captureScreenshot`) → write PNG → close target, and stop the
 * daemon only when this invocation started it. With `--tab` neither
 * the named target nor the daemon is closed/stopped (slice 5 below).
 *
 * Slice-2 limits: at most one `--click` and one `--type` per invocation
 * (a repeat is a usage error), applied in argv order after load and
 * before the screenshot. Click does not wait for a load event the click
 * itself may trigger; type only focuses the element (`scrollIntoView` +
 * `focus`) and then sends `Input.insertText` — it does not clear any
 * existing value, send key events, or submit forms.
 *
 * Gate seam (the non-negotiable invariant): before any binary probe,
 * navigation, or screenshot, the URL goes through the same Lokahi
 * decision path tools use — `createRuntimePermissionEngine(...).checkCall`
 * with a synthetic `browser` tool call. Its `extractToolIntent`
 * (safety/lokahi-runtime.ts, browser branch) picks the first non-empty
 * of `url, href, endpoint, selector, action` as the target, so:
 *   goto  input `{action:'goto', url}`                     (slice 1, unchanged)
 *   click input `{action:'click', url:<currentUrl>, selector}` 
 *   type  input `{action:'type',  url:<currentUrl>, selector}` (text is
 *         deliberately NOT put in the gate input)
 * all extract to `{tool:'browser', action:'network', target:<url>}` —
 * the gate evaluates the (current) URL as a network target; the
 * selector rides along for auditability but does not change the
 * extracted intent. Acceptable for slice 2; a selector-aware intent
 * would need a lokahi-runtime change. EACH click/type action is gated
 * through `evaluateBrowserGate` immediately before it executes: a deny
 * (or enforce-mode approval requirement) mid-sequence stops the run
 * with exit 3, takes no screenshot, and reports the already-completed
 * actions on stderr. Modules are resolved the way `main.ts` does
 * (`loadConfig` + `resolveModulesConfig`) so org locks and profile
 * modes apply. This deliberately does NOT use
 * `createHeadlessPermissionEngine`: that engine refuses `browser` by
 * design for LLM-initiated calls in `ask`/`verify`.
 *
 * `decision.allowed` is authoritative; on deny this command prints the
 * reason, exits 3, and takes no screenshot. A `requiresApproval` verdict
 * blocks (exit 3) only when the resolved Lokahi mode is `enforce`
 * (team/enterprise profiles and org policy locks): this one-shot path has
 * no approval bus, and an escalate rule in enforce mode must never be
 * silently proceeded past because a human typed the URL. In `off` /
 * `advisory` modes (developer/safe-dev defaults) the explicit
 * `dirgha browser <url>` invocation IS the user's approval for that URL:
 * the command proceeds with a loud stderr advisory naming the would-be
 * approval requirement. Denies (`allowed:false`) block in every mode.
 *
 * Slice-3 receipts (opt-in audit): `--receipts <path>` appends ONE
 * JSONL entry per invocation that passes argv/URL validation. No
 * flag => zero receipt I/O and behaviour identical to ux8. Entry
 * (v=1): `{v, ts, url, finalUrl, actions, outcome, exitCode, prevHash,
 * hash}`; `actions` starts with the goto verdict (`{kind:'goto',
 * selector:null, ok, gate}`) then one entry per attempted click/type
 * (`{kind, selector, ok, gate}`) — typed text is never recorded
 * (kind+selector+gate only). Gate mapping: plain allow => `'allow'`;
 * requiresApproval in non-enforce => `'approval-advisory'`;
 * requiresApproval in enforce => `'blocked-enforce'`; deny or
 * gate-evaluation failure => `'denied'`. `ok` means the step itself
 * completed (goto: navigation+load succeeded; click/type: execution
 * succeeded), distinct from its gate verdict. Genesis `prevHash` is
 * `null` (file absent or empty); later entries chain
 * `prevHash` = previous entry's `hash`. `hash` = `sha256Hex(
 * canonicalizeJcs(entry minus hash))`, reusing the RFC-8785 helpers
 * from `safety/lokahi-crypto.ts` (canonical JSON: recursively
 * key-sorted, no whitespace; `prevHash` is inside the hashed body),
 * so tampering is detectable by recomputation. Outcome rules:
 * exit 0 => `'completed'`; exit 3 (goto or mid-sequence gate block)
 * => `'blocked'`; exit 1/exit 2 after URL validation => `'error'`.
 * `finalUrl` is `null` until navigate+load succeed, then the
 * best-known current URL (evaluated `location.href` on success).
 * No entry is written for `--help`, argv/URL errors, or a missing
 * `--receipts` parent directory: that parent is preflight-checked
 * after URL validation (before gate/binary) and fails plain exit 1
 * without creating directories. Other receipt-write failures (e.g.
 * the path is a directory, corrupt last line) warn loudly on stderr
 * and preserve the run's original exit code — receipts are audit and
 * the browser result already happened; a failed write also omits
 * `receiptPath`/`receiptHash` from `--json` success output.
 *
 * Slice-4 verification (offline, read-only): `dirgha browser receipts
 * verify <path> [--json]` re-checks a slice-3 JSONL file with no
 * browser/gate/config access and never modifies it. Per entry: required
 * fields are validated, `prevHash` must chain from genesis (`null`),
 * and `hash` must match `verifyBrowserReceipt`'s recomputation
 * (`sha256Hex(canonicalizeJcs(entry minus hash))`). The first failure
 * stops the scan and is reported by 0-based index + 1-based line with
 * reason `hash-mismatch` / `chain-break` / `malformed-json` /
 * `missing-fields`; `outcomes` counts only the verified prefix before
 * that failure. An empty file is valid (0 entries). Exit: 0 valid ·
 * 1 verification failure or unreadable file · 2 usage error. `--json`
 * prints one object `{path,valid,entries,verifiedEntries,outcomes,
 * firstBadLine,firstBadIndex,reason,detail}` to stdout (also on
 * verification failure); usage errors go to stderr. Human output is
 * plain text with no ANSI (matching this file's existing output, so
 * captured output stays parseable). Dispatch is scoped by
 * `argv[0] === 'receipts'` at the top of `run()` (hooks-style
 * sub-subcommand): a bare `receipts` positional previously failed URL
 * validation, so no valid navigate invocation is shadowed. The
 * verifier lives in this file, next to the slice-3 helpers it builds
 * on, rather than a separate module that would import
 * `verifyBrowserReceipt` from here while this file imports its runner
 * (a circular import) — see the slice-4 section below.
 *
 * Slice-5 named tabs (opt-in): `--tab <name>` resolve-or-creates the
 * page target called `<name>` so concurrent invocations with different
 * names drive different tabs and the same name reuses its tab. No flag
 * => the slice-1/4 create → navigate → close flow is byte-identical.
 * Names must match `/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/`; an invalid
 * name is a usage error with exit 2 (before gate/binary/receipts, like
 * other argv errors no receipt is written). The daemon transport is
 * raw browser-level CDP (see Flow above), so resolution uses standard
 * `Target.getTargets` / `Target.createTarget` / `Target.attachToTarget`
 * on the existing socket (`resolveBrowserTabTarget`). CDP `TargetInfo`
 * has no name field, and a working tab's `title`/`url` are overwritten
 * by navigation, so identity cannot live on the tab itself: a single
 * never-navigated registry target (created at
 * `about:blank#dirgha-tab-registry`, titled `dirgha-tab-registry`)
 * holds a `name -> targetId` map in its page JS (`window.__dirghaTabs`);
 * it is found via `Target.getTargets` by marker URL or title, the map
 * is read/written with `Runtime.evaluate` on its flattened session, and
 * a mapped target that no longer exists is re-created and re-registered.
 * Cleanup decision: named tabs exist to be reused, so a `--tab` run
 * never sends `Target.closeTarget` for its tab (or the registry) and
 * never stops the daemon — even one it started. Closing named tabs is
 * manual (slice 6: `dirgha browser tabs close`); stopping the daemon
 * is manual (`tinybrowser daemon stop`, daemon-side). Only a duplicate registry target created by a lost creation
 * race (and closed before any tab is registered in it) is closed.
 * Residual races, documented rather than hidden: two truly concurrent
 * same-name invocations can both create a tab (last registration wins,
 * the loser tab is orphaned at `about:blank`); different-name races
 * converge on the first registry target visible to `getTargets`, with
 * the narrow window where a tab was registered in a since-closed
 * duplicate registry degrading to a fresh tab on the next invocation.
 * Gate semantics are unchanged per tab: goto is gated before navigation
 * on the requested URL; click/type are gated immediately before
 * execution on the tab's current (post-navigation, `location.href`-
 * refreshed) URL, exactly as in slice 2, now on the resolved tab's
 * session. Receipts (slice 3) gain an additive top-level `tab` field
 * (`<name>` or `null` when `--tab` was not used), covered by the entry
 * hash; the slice-4 verifier tolerates its absence in legacy pre-tab
 * entries and validates it when present. `--json` success gains `tab`
 * only when `--tab` was used.
 *
 * Slice-6 tab management (`browser tabs list|close`, sibling of the
 * slice-4 `browser receipts` dispatch): manage the slice-5 registry
 * without navigating. `tabs list [--json]` connects to the daemon
 * (starting it when needed, same probe/start lifecycle as navigate),
 * reads the registry map, and reports each named tab with its CURRENT
 * `url`/`title` from `Target.getTargets` (the tab's own page, never a
 * stored snapshot); a registration whose `targetId` is no longer a
 * live page target is flagged `stale: true` with null url/title. An
 * absent registry target reads as an empty list (no registry is
 * created just to list it). `tabs close <name|all> [--json]` closes
 * the named target(s) with `Target.closeTarget` and unregisters them
 * from the registry map; `all` is reserved in this position (a tab
 * literally named `all` is closed by `all` along with the rest) and
 * closes every named tab only — the registry target itself persists,
 * empty, and a pre-existing daemon is never stopped (cleanup decision
 * below). Closing a single stale registration just unregisters it (no
 * `closeTarget` for a target that is already gone) and reports
 * `stale: true`. Gate decision: `close` IS gated, like click/type —
 * each tab to close is gated immediately before any close/unregister
 * frame through `evaluateBrowserGate(cwd, tabUrl, 'close-tab', name)`
 * (input `{action:'close-tab', url:<current url>, selector:<name>}`;
 * `extractToolIntent` picks the URL when present, else the selector/
 * name, exactly the click/type shape). It is deliberately gated AFTER
 * the registry read and BEFORE the first close frame (all tabs are
 * gated before any is closed, so a gate block closes nothing), not
 * pre-daemon like goto: a closing tab's identity and current URL only
 * exist in the daemon registry, so gating a guessed name/URL first
 * would gate the wrong target. Deny or enforce-mode approval-required
 * blocks with exit 3 (the file-wide gate exit); advisory
 * approval-required notes loudly on stderr and proceeds — closing is
 * destructive (tab state is lost), so the M3 "every browser action
 * gated" bar applies. `list` is NOT gated: it is a read-only local
 * enumeration (getTargets + one registry evaluate), no navigation or
 * page execution, like the offline receipts verifier. Daemon
 * lifecycle: both verbs use the navigate probe/start lifecycle and
 * stop the daemon ONLY when this invocation started it (a list/close
 * against a fresh daemon therefore leaves nothing running; tabs on a
 * pre-existing daemon, and the registry, survive). Exit codes for
 * this group: 0 ok (empty registry → friendly empty output for list,
 * `closed: (none)` for `close all`) · 1 daemon/connect failure
 * (including an absent tinybrowser binary — unlike navigate's 2, this
 * group follows the receipts-group convention) and, for `close`, a
 * well-formed but absent tab name (documented: the name is valid
 * input that simply is not registered, so it is a runtime miss, not
 * usage) · 2 usage (missing/unknown subcommand, missing/extra/
 * malformed name or option; malformed means not `all` and failing
 * `BROWSER_TAB_NAME_RE`) · 3 close blocked by the permission gate.
 * `--json` list: `{tabs:[{name,targetId,url,title,stale}],count}`;
 * `--json` close: `{closed:[{name,targetId,stale}],count}`. `--help`
 * at every level exits 0 before any config/gate/binary/daemon contact.
 *
 * Slice-7 tab management (M3 follow-on: `browser tabs rename|gc`):
 * `rename <old> <new>` rewrites ONE registry key (`old -> targetId`
 * becomes `new -> the same targetId`) through a single guarded
 * registry `Runtime.evaluate`; the tab page itself is never
 * navigated, closed, or recreated (no `createTarget`/`closeTarget`
 * frames, `targetId` preserved). Gate decision: rename IS gated
 * like close — `evaluateBrowserGate(cwd, tabUrl, 'rename-tab', old)`
 * after the registry read and before the mutation frame — because it
 * writes the shared registry another invocation may act on (a rename
 * can redirect a concurrent `--tab <new>` onto this tab). Deny or
 * enforce-mode approval-required blocks with exit 3 and sends no
 * mutation frame; advisory approval-required notes loudly on stderr
 * and proceeds. An absent `<old>` exits 1 (mirroring close-unknown);
 * an already-registered `<new>` (including `old === new`) also exits
 * 1 with nothing changed — rename never merges two tabs, so close or
 * rename the existing tab first. Renaming a STALE registration (its
 * targetId is gone) is allowed: it is harmless bookkeeping of a dead
 * mapping, and the result flags `stale: true` in both `--json` and
 * human output; `gc` can then drop the renamed dead entry. `gc`
 * removes stale registry entries only (same stale definition as
 * list) via one unregister evaluate, never `closeTarget`, and is
 * UNGATED: it never touches a live tab or page, only prunes dead
 * references, like list's read of the registry. Like list, `gc`
 * never creates a registry target just to read/collect it.
 * `--json` rename: `{oldName,newName,targetId,stale}`; `--json` gc:
 * `{removed:[{name,targetId,stale}],count}`. Group exit codes now
 * also cover: rename absent-old / existing-new -> 1 (nothing
 * changed) · rename gate-blocked -> 3 · gc 0 including
 * nothing-to-collect (1 daemon failure, 2 usage; gc is never
 * gate-blocked because it is ungated).
 *
 * Exit codes: 0 ok · 1 usage/runtime (incl. action selector not found
 * and the receipts-parent preflight) ·
 * 2 tinybrowser binary absent, or invalid `--tab` name (usage) ·
 * 3 permission-gate deny. `--json` success
 * emits `{url, finalUrl, title, screenshotPath, bytes, sandboxDisabled,
 * actions}` — the slice-1 keys plus additive `actions:[{kind, selector,
 * ok}]` (typed text is never included), additive `tab` only when
 * `--tab` was used, and, only when `--receipts` was
 * given and the write succeeded, `receiptPath`/`receiptHash`; all
 * diagnostics go to stderr so stdout stays parseable.
 */

import { execFile } from 'node:child_process';
import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { stderr, stdout } from 'node:process';
import { promisify } from 'node:util';
import { loadConfig } from '../config.js';
import { resolveModulesConfig } from '../../safety/modules-config.js';
import { createRuntimePermissionEngine } from '../../safety/lokahi-runtime.js';
import { canonicalizeJcs, sha256Hex } from '../../safety/lokahi-crypto.js';
import type { PermissionDecision } from '../../tools/permission.js';
import type { Subcommand } from './index.js';

const execFileAsync = promisify(execFile);

export const BROWSER_USAGE = [
  'usage: dirgha browser <url> [--screenshot <path>] [--out-dir <dir>] [--binary <path>] [--json] [--timeout <ms>] [--click <css-selector>] [--type <css-selector> <text>] [--tab <name>] [--receipts <path>]',
  '  <url>              http(s) URL to navigate to (required)',
  '  --screenshot <p>   Write the PNG screenshot to this exact path',
  '  --out-dir <dir>    Directory for the default screenshot name (default: ./dirgha-browser)',
  '  --binary <path>    Path to the tinybrowser binary (default: $TINYBROWSER_BINARY, else `tinybrowser` on PATH)',
  '  --click <sel>      Click the element matching the CSS selector, after load (slice 2: at most one)',
  '  --type <sel> <txt> Focus the element matching the CSS selector and insert <txt> (slice 2: at most one)',
  '  --tab <name>       Reuse-or-create the named tab <name> ([A-Za-z0-9][A-Za-z0-9_-]{0,63}); named tabs + daemon stay alive for reuse (stop manually with `tinybrowser daemon stop`)',
  '  --receipts <path>  Append one hash-chained JSONL receipt to <path> (parent dir must exist; typed text never recorded)',
  '  browser receipts verify <path> [--json]  Verify a receipts JSONL chain offline, read-only (exit 0 valid incl. empty · 1 invalid/unreadable · 2 usage)',
  '  browser tabs list|close|rename|gc [--json]  List named tabs with current url/title (stale flagged), close one/all named tabs, rename a registry entry (same targetId, gated), or gc stale entries (exit 0 ok · 1 daemon failure/unknown-or-conflicting tab name · 2 usage · 3 rename/close gate-blocked)',
  '  --json             Machine-readable: {url,finalUrl,title,screenshotPath,bytes,sandboxDisabled,actions:[{kind,selector,ok}],tab?,receiptPath?,receiptHash?}',
  '  --timeout <ms>     Navigation/load timeout in milliseconds (default: 30000)',
  '  -h, --help         Show this help',
  '  Exit codes: 0 ok · 1 usage/runtime · 2 tinybrowser not found / invalid --tab name · 3 denied by the permission gate',
  '  Actions run in argv order after navigate+load, before the screenshot, and each is permission-gated. tinybrowser is never downloaded.',
].join('\n');

export const TINYBROWSER_INSTALL_URL = 'https://github.com/tinybrowser-dev/tinybrowser';
export const TINYBROWSER_RELEASES_URL = 'https://github.com/tinybrowser-dev/tinybrowser/releases';

const DEFAULT_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// Argument parsing (pure)
// ---------------------------------------------------------------------------

/** One gated page action requested on the command line (slice 2). */
export type BrowserActionSpec =
  | { kind: 'click'; selector: string }
  | { kind: 'type'; selector: string; text: string };

/** One completed page action, as recorded in `--json` output. */
export interface BrowserActionResult {
  kind: 'click' | 'type';
  selector: string;
  ok: boolean;
}

export interface BrowserArgs {
  url?: string;
  screenshot?: string;
  outDir?: string;
  binary?: string;
  /** `--receipts <path>` (slice 3: last occurrence wins, like `--screenshot`). */
  receipts?: string;
  /** `--click <css-selector>` (slice 2: at most one). */
  click?: string;
  /** `--type <css-selector> <text>` selector (slice 2: at most one). */
  typeSelector?: string;
  /** `--type <css-selector> <text>` text. */
  typeText?: string;
  /** `--tab <name>` named tab (slice 5: slug-validated; last occurrence wins). */
  tab?: string;
  /** Requested actions in argv order (click/type aliases above mirror these). */
  actions: BrowserActionSpec[];
  json: boolean;
  timeoutMs: number;
  help: boolean;
  error?: string;
  /**
   * Exit code `run()` uses for `error` (default 1). Invalid `--tab`
   * names set 2 (slice-5 usage exit); every other parse error keeps
   * the historical exit 1.
   */
  errorExitCode?: number;
}

/** Valid `--tab` names: 1-64 chars, alphanumerics plus `-`/`_` after the first char. */
export const BROWSER_TAB_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export function isValidBrowserTabName(name: string): boolean {
  return BROWSER_TAB_NAME_RE.test(name);
}

const VALUE_FLAGS = new Set(['screenshot', 'out-dir', 'binary', 'timeout', 'click', 'tab', 'receipts']);

/** Pure argv parser for the browser subcommand tail. Never throws. */
export function parseBrowserArgs(argv: string[]): BrowserArgs {
  const out: BrowserArgs = {
    json: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    help: false,
    actions: [],
  };
  const positionals: string[] = [];
  let endOfFlags = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (endOfFlags) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      endOfFlags = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      out.help = true;
      continue;
    }
    if (arg === '--json') {
      out.json = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const inlineValue = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (name === 'type') {
        // `--type <css-selector> <text>` (or `--type=<css-selector> <text>`):
        // the only two-value flag. The text is taken literally even when it
        // starts with a single '-'; a `--…` token there means the text was
        // omitted. Slice 2 allows a single --type.
        if (out.typeSelector !== undefined) {
          return {
            ...out,
            error: '--type may only be specified once (slice 2 limit: single --type)',
          };
        }
        let selector: string;
        if (inlineValue !== undefined) {
          if (inlineValue.length === 0) {
            return { ...out, error: '--type requires <css-selector> <text>' };
          }
          selector = inlineValue;
        } else {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith('-')) {
            return { ...out, error: '--type requires <css-selector> <text>' };
          }
          selector = next;
          i++;
        }
        const text = argv[i + 1];
        if (text === undefined || text.startsWith('--')) {
          return { ...out, error: '--type requires <css-selector> <text>' };
        }
        i++;
        out.typeSelector = selector;
        out.typeText = text;
        out.actions.push({ kind: 'type', selector, text });
        continue;
      }
      if (!VALUE_FLAGS.has(name)) {
        return { ...out, error: `unknown option: --${name}` };
      }
      let value: string;
      if (inlineValue !== undefined) {
        // `--tab=` (empty) falls through to slug validation below
        // (exit 2); every other flag keeps the requires-value error.
        if (inlineValue.length === 0 && name !== 'tab') {
          return { ...out, error: `--${name} requires a value` };
        }
        value = inlineValue;
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) {
          return { ...out, error: `--${name} requires a value` };
        }
        value = next;
        i++;
      }
      if (name === 'screenshot') out.screenshot = value;
      else if (name === 'out-dir') out.outDir = value;
      else if (name === 'binary') out.binary = value;
      else if (name === 'tab') {
        if (!isValidBrowserTabName(value)) {
          return {
            ...out,
            error:
              `--tab requires a valid tab name matching ${BROWSER_TAB_NAME_RE.source} ` +
              `(got "${value}")`,
            errorExitCode: 2,
          };
        }
        out.tab = value;
      }
      else if (name === 'receipts') out.receipts = value;
      else if (name === 'click') {
        if (out.click !== undefined) {
          return {
            ...out,
            error: '--click may only be specified once (slice 2 limit: single --click)',
          };
        }
        out.click = value;
        out.actions.push({ kind: 'click', selector: value });
      }
      else if (name === 'timeout') {
        if (!/^\d+$/.test(value) || Number.parseInt(value, 10) <= 0) {
          return { ...out, error: `--timeout must be a positive integer (got "${value}")` };
        }
        out.timeoutMs = Number.parseInt(value, 10);
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      return { ...out, error: `unknown option: ${arg}` };
    }
    positionals.push(arg);
  }

  if (positionals.length > 1) {
    return { ...out, error: `expected exactly one <url>, got ${positionals.length}` };
  }
  if (positionals.length === 1) out.url = positionals[0];
  return out;
}

// ---------------------------------------------------------------------------
// tinybrowser binary + daemon (pure helpers exported for tests)
// ---------------------------------------------------------------------------

/** `--binary` wins, then `$TINYBROWSER_BINARY`, then `tinybrowser` on PATH. */
export function resolveTinybrowserBinary(opts: {
  explicit?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = opts.env ?? process.env;
  return opts.explicit?.trim() || env.TINYBROWSER_BINARY?.trim() || 'tinybrowser';
}

export interface TinybrowserDaemonInfo {
  url: string;
  pid: number;
  port: number;
  host?: string;
  profile?: string;
}

/**
 * Parse the JSON line `tinybrowser daemon start` prints, e.g.
 * `{"profile":"default","pid":12345,"host":"127.0.0.1","port":41234,"url":"http://127.0.0.1:41234"}`.
 * Tolerates surrounding non-JSON lines. Derives `url` from `port` or
 * `port` from `url` when only one is present.
 */
export function parseDaemonJson(stdoutText: string): TinybrowserDaemonInfo {
  const trimmed = stdoutText.trim();
  const candidates: string[] = [];
  if (trimmed) candidates.push(trimmed);
  for (const line of trimmed.split(/\r?\n/).map((l) => l.trim()).reverse()) {
    if (line.startsWith('{') && line.endsWith('}')) candidates.push(line);
  }
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    const rec = parsed as Record<string, unknown>;
    const urlValue = typeof rec.url === 'string' && rec.url.trim() ? rec.url.trim() : undefined;
    let portValue =
      typeof rec.port === 'number' && Number.isFinite(rec.port) ? Math.trunc(rec.port) : undefined;
    if (portValue === undefined && urlValue) {
      try {
        const p = Number.parseInt(new URL(urlValue).port, 10);
        if (Number.isFinite(p) && p > 0) portValue = p;
      } catch {
        /* fall through to the no-usable-endpoint error below */
      }
    }
    if (portValue === undefined && !urlValue) continue;
    if (portValue !== undefined && (portValue < 1 || portValue > 65_535)) continue;
    const url = urlValue ?? `http://127.0.0.1:${portValue}`;
    const port = portValue ?? Number.parseInt(new URL(url).port, 10);
    if (!Number.isFinite(port) || port < 1 || port > 65_535) continue;
    const pid =
      typeof rec.pid === 'number' && Number.isFinite(rec.pid) ? Math.trunc(rec.pid) : 0;
    const info: TinybrowserDaemonInfo = { url, pid, port };
    if (typeof rec.host === 'string' && rec.host.trim()) info.host = rec.host.trim();
    if (typeof rec.profile === 'string' && rec.profile.trim()) info.profile = rec.profile.trim();
    return info;
  }
  throw new Error(
    `could not parse tinybrowser daemon {url,pid,port} JSON from stdout: ${trimmed.slice(0, 200)}`,
  );
}

/** Retry-with-`--no-sandbox` detection: only a Landlock failure qualifies. */
export function shouldRetryWithoutSandbox(text: string): boolean {
  return text.toLowerCase().includes('landlock');
}

export function daemonStartArgs(noSandbox: boolean): string[] {
  return ['daemon', 'start', ...(noSandbox ? ['--no-sandbox'] : [])];
}

function binaryAbsentMessage(binary: string): string {
  return [
    `dirgha browser: tinybrowser not found (looked for "${binary}" via \`tinybrowser --version\`).`,
    `Install tinybrowser: ${TINYBROWSER_INSTALL_URL}`,
    `Releases: ${TINYBROWSER_RELEASES_URL}`,
    'Or point --binary <path> / $TINYBROWSER_BINARY at an existing tinybrowser executable.',
    'dirgha browser never downloads tinybrowser.',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Screenshot path naming (pure)
// ---------------------------------------------------------------------------

export function screenshotFileName(url: string, now: Date): string {
  let host = 'page';
  try {
    host = new URL(url).hostname || 'page';
  } catch {
    host = 'page';
  }
  const safeHost =
    host.replace(/[^a-zA-Z0-9.-]+/g, '-').replace(/^-+|-+$/g, '') || 'page';
  const timestamp = now.toISOString().replace(/[:.]/g, '-');
  return `${safeHost}-${timestamp}.png`;
}

export function resolveScreenshotPath(opts: {
  cwd: string;
  url: string;
  now?: Date;
  screenshot?: string;
  outDir?: string;
}): string {
  if (opts.screenshot) return resolve(opts.cwd, opts.screenshot);
  const dir = resolve(opts.cwd, opts.outDir ?? 'dirgha-browser');
  return join(dir, screenshotFileName(opts.url, opts.now ?? new Date()));
}

// ---------------------------------------------------------------------------
// CDP framing / session routing (pure helpers) + minimal client
// ---------------------------------------------------------------------------

export interface CdpMessage {
  id?: number;
  method?: string;
  params?: unknown;
  sessionId?: string;
  result?: unknown;
  error?: unknown;
}

/**
 * Frame one CDP message. Flattened-session commands carry `sessionId`;
 * browser-level commands (Target.*) pass no sessionId and must not.
 */
export function buildCdpMessage(
  id: number,
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string,
): { id: number; method: string; params?: Record<string, unknown>; sessionId?: string } {
  const message: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string } = {
    id,
    method,
  };
  if (params !== undefined) message.params = params;
  if (sessionId !== undefined) message.sessionId = sessionId;
  return message;
}

/** Strict routing: when a session is expected, the message must name it. */
export function isCdpMessageForSession(message: CdpMessage, sessionId?: string): boolean {
  if (sessionId === undefined) return true;
  return message.sessionId === sessionId;
}

export function isPageLoadEvent(message: CdpMessage, sessionId?: string): boolean {
  return message.method === 'Page.loadEventFired' && isCdpMessageForSession(message, sessionId);
}

/** Extract the string value of a `Runtime.evaluate` result; throws on exceptions. */
export function parseEvaluateStringValue(result: unknown): string {
  if (typeof result !== 'object' || result === null) return '';
  const rec = result as Record<string, unknown>;
  const exception = rec.exceptionDetails as Record<string, unknown> | undefined;
  if (exception) {
    const text =
      (exception.exception as Record<string, unknown> | undefined)?.description ??
      exception.text ??
      'Runtime.evaluate threw';
    throw new Error(String(text).split('\n')[0]);
  }
  const inner = rec.result as Record<string, unknown> | undefined;
  const value = inner?.value;
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  return String(value);
}

// ---------------------------------------------------------------------------
// Named tabs (slice 5): resolve-or-create a page target by name
// ---------------------------------------------------------------------------
//
// Why a registry target: CDP `TargetInfo` carries only
// `targetId`/`type`/`title`/`url`/… — there is no name/label field, and
// a working tab's title/url are overwritten when it navigates, so a
// name->targetId map cannot be read back off the tab itself. A single
// extra target that never navigates (marker URL + title below) holds
// the map in its page JS; working tabs are real, distinct targets
// found/registered through it. See the file header for the full design,
// cleanup decision (named tabs and the daemon stay alive), and races.

/** URL the tab-registry target is created at (it never navigates away). */
export const BROWSER_TAB_REGISTRY_URL = 'about:blank#dirgha-tab-registry';
/** Title stamped on the tab-registry target (fallback registry marker). */
export const BROWSER_TAB_REGISTRY_TITLE = 'dirgha-tab-registry';
const TAB_REGISTRY_GLOBAL = '__dirghaTabs';

/** One `Target.getTargets` entry, reduced to the fields resolution uses. */
export interface CdpTargetInfo {
  targetId: string;
  type?: string;
  url?: string;
  title?: string;
  openerId?: string;
}

/** Parse a `Target.getTargets` result; malformed entries are skipped. */
export function parseCdpTargetInfos(result: unknown): CdpTargetInfo[] {
  if (typeof result !== 'object' || result === null) return [];
  const infos = (result as Record<string, unknown>).targetInfos;
  if (!Array.isArray(infos)) return [];
  const out: CdpTargetInfo[] = [];
  for (const raw of infos) {
    if (typeof raw !== 'object' || raw === null) continue;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.targetId !== 'string' || !rec.targetId) continue;
    const info: CdpTargetInfo = { targetId: rec.targetId };
    if (typeof rec.type === 'string') info.type = rec.type;
    if (typeof rec.url === 'string') info.url = rec.url;
    if (typeof rec.title === 'string') info.title = rec.title;
    if (typeof rec.openerId === 'string') info.openerId = rec.openerId;
    out.push(info);
  }
  return out;
}

/**
 * The (first) tab-registry target in a `getTargets` list: a page(-like)
 * target at the marker URL or carrying the marker title. Matching both
 * markers keeps resolution working even if one does not propagate.
 */
export function findBrowserTabRegistryTarget(
  targets: readonly CdpTargetInfo[],
): CdpTargetInfo | undefined {
  return targets.find(
    (t) =>
      (t.type === undefined || t.type === 'page') &&
      (t.url === BROWSER_TAB_REGISTRY_URL || t.title === BROWSER_TAB_REGISTRY_TITLE),
  );
}

/**
 * Registry expression: stamp the marker title and initialise the
 * `name -> targetId` map. Runs on the never-navigated registry page,
 * so the global survives for the daemon's lifetime.
 */
export function buildTabRegistryInitExpression(): string {
  return (
    `(() => { /*dirgha-browser-tab:init*/ document.title = ${JSON.stringify(BROWSER_TAB_REGISTRY_TITLE)}; ` +
    `const w = window; ` +
    `w[${JSON.stringify(TAB_REGISTRY_GLOBAL)}] = ` +
    `(w[${JSON.stringify(TAB_REGISTRY_GLOBAL)}] && typeof w[${JSON.stringify(TAB_REGISTRY_GLOBAL)}] === "object") ` +
    `? w[${JSON.stringify(TAB_REGISTRY_GLOBAL)}] : {}; return "ok"; })()`
  );
}

/** Registry expression: read the targetId registered for `tabName` ("" when absent). */
export function buildTabRegistryLookupExpression(tabName: string): string {
  return (
    `(() => { /*dirgha-browser-tab:lookup*/ const v = (window[${JSON.stringify(TAB_REGISTRY_GLOBAL)}] || {})[${JSON.stringify(tabName)}]; ` +
    `return typeof v === "string" ? v : ""; })()`
  );
}

/** Registry expression: register `targetId` under `tabName`. */
export function buildTabRegistryRegisterExpression(tabName: string, targetId: string): string {
  return (
    `(() => { /*dirgha-browser-tab:register*/ const w = window; ` +
    `w[${JSON.stringify(TAB_REGISTRY_GLOBAL)}] = ` +
    `(w[${JSON.stringify(TAB_REGISTRY_GLOBAL)}] && typeof w[${JSON.stringify(TAB_REGISTRY_GLOBAL)}] === "object") ` +
    `? w[${JSON.stringify(TAB_REGISTRY_GLOBAL)}] : {}; ` +
    `w[${JSON.stringify(TAB_REGISTRY_GLOBAL)}][${JSON.stringify(tabName)}] = ${JSON.stringify(targetId)}; return "ok"; })()`
  );
}

/** Registry expression: snapshot the whole `name -> targetId` map as a JSON string. */
export function buildTabRegistrySnapshotExpression(): string {
  return (
    `(() => { /*dirgha-browser-tab:snapshot*/ return JSON.stringify(window[${JSON.stringify(TAB_REGISTRY_GLOBAL)}] || {}); })()`
  );
}

/** Registry expression: unregister `names` (absent names are ignored in-page). */
export function buildTabRegistryUnregisterExpression(names: readonly string[]): string {
  return (
    `(() => { /*dirgha-browser-tab:unregister*/ const w = window; ` +
    `if (!w[${JSON.stringify(TAB_REGISTRY_GLOBAL)}] || typeof w[${JSON.stringify(TAB_REGISTRY_GLOBAL)}] !== "object") return "ok"; ` +
    `for (const n of ${JSON.stringify([...names])}) delete w[${JSON.stringify(TAB_REGISTRY_GLOBAL)}][n]; return "ok"; })()`
  );
}

/**
 * Registry expression: rename `oldName` to `newName`, keeping the
 * same `targetId`. Guarded in-page so a registry changed between the
 * caller's snapshot read and this evaluate cannot be clobbered:
 * returns `"missing"` when `oldName` no longer maps to `targetId`,
 * `"exists"` when `newName` is now registered, else `"ok"` with the
 * single key rewritten (the tab target itself is never touched).
 */
export function buildTabRegistryRenameExpression(
  oldName: string,
  newName: string,
  targetId: string,
): string {
  return (
    `(() => { /*dirgha-browser-tab:rename*/ const w = window; ` +
    `const oldName = ${JSON.stringify(oldName)}; const newName = ${JSON.stringify(newName)}; ` +
    `const targetId = ${JSON.stringify(targetId)}; const m = ` +
    `(w[${JSON.stringify(TAB_REGISTRY_GLOBAL)}] && typeof w[${JSON.stringify(TAB_REGISTRY_GLOBAL)}] === "object") ` +
    `? w[${JSON.stringify(TAB_REGISTRY_GLOBAL)}] : {}; ` +
    `if (m[oldName] !== targetId) return "missing"; ` +
    `if (Object.prototype.hasOwnProperty.call(m, newName)) return "exists"; ` +
    `delete m[oldName]; m[newName] = targetId; w[${JSON.stringify(TAB_REGISTRY_GLOBAL)}] = m; return "ok"; })()`
  );
}

/**
 * Parse a registry snapshot evaluate value (a JSON string) into a
 * `name -> targetId` map. Non-string values are dropped (a corrupt
 * entry must not masquerade as a live tab); malformed JSON throws.
 */
export function parseBrowserTabRegistrySnapshot(value: string): Record<string, string> {
  if (!value.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('tab registry snapshot is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('tab registry snapshot is not a JSON object');
  }
  const out: Record<string, string> = {};
  for (const [name, targetId] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof targetId === 'string' && targetId.length > 0) out[name] = targetId;
  }
  return out;
}

/** One named tab as reported by slice-6 `tabs list`/`tabs close`. */
export interface BrowserNamedTabInfo {
  name: string;
  targetId: string;
  /** Current page URL from `Target.getTargets`; null when stale. */
  url: string | null;
  /** Current page title from `Target.getTargets`; null when stale. */
  title: string | null;
  /** True when the registered targetId is no longer a live page target. */
  stale: boolean;
}

/**
 * Join a registry map with a `getTargets` list (pure): current
 * url/title come from the live target, never from the registry; an
 * entry whose targetId is absent (or no longer page-typed) is stale
 * with null url/title. The registry target itself is never reported
 * as a named tab. Sorted by name (codepoint order, stable everywhere).
 */
export function buildBrowserTabList(opts: {
  registryMap: Record<string, string>;
  targets: readonly CdpTargetInfo[];
  registryTargetId?: string;
}): BrowserNamedTabInfo[] {
  const byId = new Map<string, CdpTargetInfo>();
  for (const t of opts.targets) {
    if (t.targetId && !byId.has(t.targetId)) byId.set(t.targetId, t);
  }
  const out: BrowserNamedTabInfo[] = [];
  for (const name of Object.keys(opts.registryMap).sort()) {
    const targetId = opts.registryMap[name];
    if (!targetId || targetId === opts.registryTargetId) continue;
    const live = byId.get(targetId);
    const isLive = live !== undefined && (live.type === undefined || live.type === 'page');
    out.push({
      name,
      targetId,
      url: isLive ? (live.url ?? null) : null,
      title: isLive ? (live.title ?? null) : null,
      stale: !isLive,
    });
  }
  return out;
}

export interface BrowserTabResolution {
  targetId: string;
  sessionId: string;
  /** True when this call created the tab target (false when it reused one). */
  created: boolean;
  registryTargetId: string;
}

/**
 * Resolve-or-create the tab named `tabName` over an existing CDP client
 * (`Target.getTargets` → registry lookup → `Target.createTarget` when
 * absent/stale → `Target.attachToTarget`, flattened). Registers a newly
 * created tab in the registry before attaching to it. Never closes the
 * resolved tab; the only target it may close is a duplicate registry
 * target it just created that lost a concurrent creation race (before
 * anything was registered in it). Callers with `--tab` must likewise
 * leave the tab and the daemon alive (see header).
 */
export async function resolveBrowserTabTarget(opts: {
  client: BrowserCdpRequester;
  tabName: string;
  timeoutMs: number;
}): Promise<BrowserTabResolution> {
  const { client, tabName, timeoutMs } = opts;
  let registryTargetId = '';
  let registrySessionId = '';
  const getTargets = async (): Promise<CdpTargetInfo[]> =>
    parseCdpTargetInfos(
      await client.request('Target.getTargets', {}, undefined, timeoutMs),
    );
  const attach = async (targetId: string): Promise<string> => {
    const attached = (await client.request(
      'Target.attachToTarget',
      { targetId, flatten: true },
      undefined,
      timeoutMs,
    )) as Record<string, unknown> | null;
    const sessionId = typeof attached?.sessionId === 'string' ? attached.sessionId : undefined;
    if (!sessionId) throw new Error('Target.attachToTarget did not return a sessionId');
    return sessionId;
  };
  const evaluateOnRegistry = async (expression: string): Promise<string> =>
    parseEvaluateStringValue(
      await client.request(
        'Runtime.evaluate',
        { expression, returnByValue: true },
        registrySessionId,
        timeoutMs,
      ),
    );

  let targets = await getTargets();

  const existingRegistry = findBrowserTabRegistryTarget(targets);
  if (!existingRegistry) {
    const created = (await client.request(
      'Target.createTarget',
      { url: BROWSER_TAB_REGISTRY_URL },
      undefined,
      timeoutMs,
    )) as Record<string, unknown> | null;
    const createdId = typeof created?.targetId === 'string' ? created.targetId : undefined;
    if (!createdId) throw new Error('Target.createTarget (tab registry) did not return a targetId');
    registryTargetId = createdId;
    registrySessionId = await attach(createdId);
    await evaluateOnRegistry(buildTabRegistryInitExpression());
    // A concurrent invocation may have created a registry first; keep
    // the first one visible to getTargets canonical and close ours
    // (nothing is registered in it yet, so no tab can be lost).
    targets = await getTargets();
    const canonical = findBrowserTabRegistryTarget(targets);
    if (canonical && canonical.targetId !== createdId) {
      try {
        await client.request('Target.closeTarget', { targetId: createdId }, undefined, 5_000);
      } catch {
        /* best-effort: a leftover duplicate registry is harmless */
      }
      registryTargetId = canonical.targetId;
      registrySessionId = await attach(canonical.targetId);
    }
  } else {
    registryTargetId = existingRegistry.targetId;
    registrySessionId = await attach(registryTargetId);
  }

  const mappedId = await evaluateOnRegistry(buildTabRegistryLookupExpression(tabName));
  // Re-read targets so a stale registration (tab closed since) and a
  // tab closed mid-resolution both degrade to create, not a bad attach.
  targets = await getTargets();
  const existingTab =
    mappedId && mappedId !== registryTargetId
      ? targets.find(
          (t) =>
            t.targetId === mappedId && (t.type === undefined || t.type === 'page'),
        )
      : undefined;
  if (existingTab) {
    return {
      targetId: existingTab.targetId,
      sessionId: await attach(existingTab.targetId),
      created: false,
      registryTargetId,
    };
  }

  const created = (await client.request(
    'Target.createTarget',
    { url: 'about:blank' },
    undefined,
    timeoutMs,
  )) as Record<string, unknown> | null;
  const targetId = typeof created?.targetId === 'string' ? created.targetId : undefined;
  if (!targetId) throw new Error('Target.createTarget did not return a targetId');
  await evaluateOnRegistry(buildTabRegistryRegisterExpression(tabName, targetId));
  return {
    targetId,
    sessionId: await attach(targetId),
    created: true,
    registryTargetId,
  };
}

// ---------------------------------------------------------------------------
// Gated page actions (slice 2): click / type
// ---------------------------------------------------------------------------

/** `Runtime.evaluate` expression for a click; throws in-page when absent. */
export function buildClickExpression(selector: string): string {
  return (
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); ` +
    `if (!el) throw new Error("dirgha browser: click selector not found: " + ${JSON.stringify(selector)}); ` +
    `el.click(); return "ok"; })()`
  );
}

/** `Runtime.evaluate` expression that scrolls to + focuses an element for typing. */
export function buildFocusExpression(selector: string): string {
  return (
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); ` +
    `if (!el) throw new Error("dirgha browser: type selector not found: " + ${JSON.stringify(selector)}); ` +
    `el.scrollIntoView({ block: "center" }); el.focus(); return "ok"; })()`
  );
}

/** Minimal CDP surface `executeBrowserActions` needs (satisfied by CdpClient). */
export interface BrowserCdpRequester {
  request(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs?: number,
  ): Promise<unknown>;
}

export interface BrowserActionGateDecision {
  allowed: boolean;
  requiresApproval: boolean;
  enforce: boolean;
  reason: string;
}

export type BrowserActionGateCheck = (
  action: BrowserActionSpec,
  currentUrl: string,
) => Promise<BrowserActionGateDecision>;

/** Receipt gate classification for one step (slice 3; see file header). */
export type BrowserReceiptGate = 'allow' | 'approval-advisory' | 'blocked-enforce' | 'denied';

/**
 * One step as recorded in a slice-3 receipt: the goto verdict first
 * (`selector: null`), then each attempted click/type. `ok` is whether
 * the step itself completed, independent of `gate`. Typed text is
 * never part of this record.
 */
export interface BrowserReceiptAction {
  kind: 'goto' | 'click' | 'type';
  selector: string | null;
  ok: boolean;
  gate: BrowserReceiptGate;
}

/** Map a gate decision to its receipt classification. */
export function classifyBrowserGateDecision(decision: {
  allowed: boolean;
  requiresApproval: boolean;
  enforce: boolean;
}): BrowserReceiptGate {
  if (!decision.allowed) return 'denied';
  if (decision.requiresApproval && decision.enforce) return 'blocked-enforce';
  if (decision.requiresApproval) return 'approval-advisory';
  return 'allow';
}

/**
 * A per-action gate verdict blocked execution. Carries the actions that
 * already completed so the caller can report them on stderr (the run
 * stops there: no further actions, no screenshot, exit 3), plus the
 * slice-3 receipt trail (completed steps plus the blocked step) and
 * the last known URL for the same purpose.
 */
export class BrowserGateDeniedError extends Error {
  readonly completed: BrowserActionResult[];
  readonly action: BrowserActionSpec;
  readonly receiptActions: BrowserReceiptAction[];
  readonly currentUrl: string;
  constructor(
    message: string,
    completed: BrowserActionResult[],
    action: BrowserActionSpec,
    opts?: { receiptActions?: BrowserReceiptAction[]; currentUrl?: string },
  ) {
    super(message);
    this.name = 'BrowserGateDeniedError';
    this.completed = completed;
    this.action = action;
    this.receiptActions = opts?.receiptActions ?? [];
    this.currentUrl = opts?.currentUrl ?? '';
  }
}

/**
 * A click/type execution failure (e.g. selector not found). Subclasses
 * Error with the same message the plain-Error path always produced;
 * carries the completed actions, the receipt trail (completed steps
 * plus the failed step, whose gate classification is the verdict that
 * allowed the attempt), and the last known URL.
 */
export class BrowserActionExecutionError extends Error {
  readonly completed: BrowserActionResult[];
  readonly action: BrowserActionSpec;
  readonly receiptActions: BrowserReceiptAction[];
  readonly currentUrl: string;
  constructor(
    message: string,
    completed: BrowserActionResult[],
    action: BrowserActionSpec,
    opts?: { receiptActions?: BrowserReceiptAction[]; currentUrl?: string },
  ) {
    super(message);
    this.name = 'BrowserActionExecutionError';
    this.completed = completed;
    this.action = action;
    this.receiptActions = opts?.receiptActions ?? [];
    this.currentUrl = opts?.currentUrl ?? '';
  }
}

export function formatCompletedActions(completed: readonly BrowserActionResult[]): string {
  if (completed.length === 0) return '(none)';
  return completed.map((a) => `${a.kind} ${JSON.stringify(a.selector)} ok`).join('; ');
}

function actionLabel(action: BrowserActionSpec): string {
  return `${action.kind} ${JSON.stringify(action.selector)}`;
}

/**
 * Gate, then execute, each action in order. See the file header for the
 * gate-intent shape. Execution errors (selector not found, CDP failure)
 * throw BrowserActionExecutionError (an Error with the historical plain
 * message) — the caller maps those to exit 1; gate blocks throw
 * BrowserGateDeniedError (-> exit 3) with `completed` attached.
 * `onReceiptAction` (slice 3) receives one BrowserReceiptAction per
 * attempted step, in order, exactly once — including the blocked or
 * failed step — and the same trail is returned / carried on the errors
 * so receipt writers need not rely on the callback alone.
 * Typed text is never put in the gate input, the result records, the
 * receipt records, or any error message.
 */
export async function executeBrowserActions(opts: {
  client: BrowserCdpRequester;
  sessionId: string;
  actions: readonly BrowserActionSpec[];
  timeoutMs: number;
  currentUrl: string;
  gateCheck: BrowserActionGateCheck;
  onAdvisoryNote?: (message: string) => void;
  /** Slice-3 receipt sink: called once per attempted action, in order. */
  onReceiptAction?: (record: BrowserReceiptAction) => void;
  /** Re-read `location.href` after each action (a click may navigate). */
  refreshCurrentUrlFromPage?: boolean;
}): Promise<{
  actions: BrowserActionResult[];
  currentUrl: string;
  receiptActions: BrowserReceiptAction[];
}> {
  const completed: BrowserActionResult[] = [];
  const receiptActions: BrowserReceiptAction[] = [];
  const record = (entry: BrowserReceiptAction): void => {
    receiptActions.push(entry);
    opts.onReceiptAction?.(entry);
  };
  let currentUrl = opts.currentUrl;

  for (const action of opts.actions) {
    let decision: BrowserActionGateDecision;
    try {
      decision = await opts.gateCheck(action, currentUrl);
    } catch (err) {
      record({ kind: action.kind, selector: action.selector, ok: false, gate: 'denied' });
      throw new BrowserGateDeniedError(
        `${actionLabel(action)}: gate evaluation failed: ${describeError(err)}`,
        [...completed],
        action,
        { receiptActions: [...receiptActions], currentUrl },
      );
    }
    if (!decision.allowed) {
      record({ kind: action.kind, selector: action.selector, ok: false, gate: 'denied' });
      throw new BrowserGateDeniedError(
        `${actionLabel(action)}: ${decision.reason}`,
        [...completed],
        action,
        { receiptActions: [...receiptActions], currentUrl },
      );
    }
    if (decision.requiresApproval && decision.enforce) {
      record({
        kind: action.kind,
        selector: action.selector,
        ok: false,
        gate: 'blocked-enforce',
      });
      throw new BrowserGateDeniedError(
        `${actionLabel(action)}: approval required (${decision.reason}); ` +
          'this one-shot command cannot collect approvals - use the interactive/agent flow',
        [...completed],
        action,
        { receiptActions: [...receiptActions], currentUrl },
      );
    }
    const gate = classifyBrowserGateDecision(decision);
    if (decision.requiresApproval) {
      opts.onAdvisoryNote?.(
        `dirgha browser: note: ${actionLabel(action)} would require approval in enforce mode ` +
          `(${decision.reason}); proceeding on explicit invocation (lokahi mode != enforce)\n`,
      );
    }

    try {
      if (action.kind === 'click') {
        parseEvaluateStringValue(
          await opts.client.request(
            'Runtime.evaluate',
            { expression: buildClickExpression(action.selector), returnByValue: true },
            opts.sessionId,
            opts.timeoutMs,
          ),
        );
      } else {
        parseEvaluateStringValue(
          await opts.client.request(
            'Runtime.evaluate',
            { expression: buildFocusExpression(action.selector), returnByValue: true },
            opts.sessionId,
            opts.timeoutMs,
          ),
        );
        await opts.client.request(
          'Input.insertText',
          { text: action.text },
          opts.sessionId,
          opts.timeoutMs,
        );
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message.split('\n')[0] : String(err);
      record({ kind: action.kind, selector: action.selector, ok: false, gate });
      throw new BrowserActionExecutionError(`${actionLabel(action)} failed: ${detail}`, [...completed], action, {
        receiptActions: [...receiptActions],
        currentUrl,
      });
    }

    completed.push({ kind: action.kind, selector: action.selector, ok: true });
    record({ kind: action.kind, selector: action.selector, ok: true, gate });

    if (opts.refreshCurrentUrlFromPage) {
      try {
        const href = parseEvaluateStringValue(
          await opts.client.request(
            'Runtime.evaluate',
            { expression: 'location.href', returnByValue: true },
            opts.sessionId,
            opts.timeoutMs,
          ),
        );
        if (href) currentUrl = href;
      } catch {
        /* best-effort: keep the last known URL for the next gate check */
      }
    }
  }

  return { actions: completed, currentUrl, receiptActions };
}

// ---------------------------------------------------------------------------
// Slice-6/7 tab management: list / close / rename / gc over an existing CDP client
// ---------------------------------------------------------------------------
//
// `listNamedBrowserTabs` never creates a registry target: no registry
// in `getTargets` means an empty registry, honestly reported.
// `closeNamedBrowserTabs` gates EVERY tab to close (through the
// injected `gateCheck`, built by the runner on `evaluateBrowserGate`
// with action 'close-tab') before sending any `Target.closeTarget` or
// unregister evaluate, so a gate block closes nothing; it then closes
// each live target and unregisters it (stale registrations are only
// unregistered). The registry target is never closed.

/** One closed tab, as reported by slice-6 `tabs close`. */
export interface ClosedBrowserTab {
  name: string;
  targetId: string;
  stale: boolean;
}

/** Gate check for one tab to close (slice 6); see header for the input shape. */
export type BrowserTabCloseGateCheck = (
  tab: BrowserNamedTabInfo,
) => Promise<BrowserActionGateDecision>;

/** A well-formed tab name that is not in the registry (runner: exit 1). */
export class BrowserTabNotFoundError extends Error {
  readonly tabName: string;
  constructor(tabName: string) {
    super(`no such named tab: "${tabName}" (not in the tab registry; see \`dirgha browser tabs list\`)`);
    this.name = 'BrowserTabNotFoundError';
    this.tabName = tabName;
  }
}

/** A close gate verdict blocked closing a tab (runner: exit 3). */
export class BrowserTabGateDeniedError extends Error {
  readonly tabName: string;
  constructor(message: string, tabName: string) {
    super(message);
    this.name = 'BrowserTabGateDeniedError';
    this.tabName = tabName;
  }
}

/**
 * The `new` name of a rename is already registered (runner: exit 1,
 * nothing changed — rename never merges two tabs).
 */
export class BrowserTabRenameTargetExistsError extends Error {
  readonly tabName: string;
  constructor(tabName: string) {
    super(
      `tab name "${tabName}" already exists in the tab registry ` +
        '(rename refused, nothing changed; tabs are never merged - close or rename the existing tab first)',
    );
    this.name = 'BrowserTabRenameTargetExistsError';
    this.tabName = tabName;
  }
}

/** One renamed tab, as reported by slice-7 `tabs rename`. */
export interface RenamedBrowserTab {
  oldName: string;
  newName: string;
  /** Preserved across the rename (the tab target is never recreated). */
  targetId: string;
  /** True when the renamed registration's targetId is already gone. */
  stale: boolean;
}

/** Gate check for one tab to rename (slice 7); receives the OLD tab info. */
export type BrowserTabRenameGateCheck = (
  tab: BrowserNamedTabInfo,
  newName: string,
) => Promise<BrowserActionGateDecision>;

async function getCdpTargets(
  client: BrowserCdpRequester,
  timeoutMs: number,
): Promise<CdpTargetInfo[]> {
  return parseCdpTargetInfos(
    await client.request('Target.getTargets', {}, undefined, timeoutMs),
  );
}

async function attachBrowserTarget(
  client: BrowserCdpRequester,
  targetId: string,
  timeoutMs: number,
): Promise<string> {
  const attached = (await client.request(
    'Target.attachToTarget',
    { targetId, flatten: true },
    undefined,
    timeoutMs,
  )) as Record<string, unknown> | null;
  const sessionId = typeof attached?.sessionId === 'string' ? attached.sessionId : undefined;
  if (!sessionId) throw new Error('Target.attachToTarget did not return a sessionId');
  return sessionId;
}

/**
 * Read the registry over `client`: `getTargets`, find the registry
 * target, attach to it, snapshot its map. Returns a null registry id
 * and an empty map when no registry target exists (never creates one).
 */
async function readBrowserTabRegistry(opts: {
  client: BrowserCdpRequester;
  timeoutMs: number;
}): Promise<{
  registryTargetId: string | null;
  registrySessionId: string | null;
  registryMap: Record<string, string>;
  targets: CdpTargetInfo[];
}> {
  const { client, timeoutMs } = opts;
  const targets = await getCdpTargets(client, timeoutMs);
  const registry = findBrowserTabRegistryTarget(targets);
  if (!registry) return { registryTargetId: null, registrySessionId: null, registryMap: {}, targets };
  const sessionId = await attachBrowserTarget(client, registry.targetId, timeoutMs);
  const snapshot = parseEvaluateStringValue(
    await client.request(
      'Runtime.evaluate',
      { expression: buildTabRegistrySnapshotExpression(), returnByValue: true },
      sessionId,
      timeoutMs,
    ),
  );
  return {
    registryTargetId: registry.targetId,
    registrySessionId: sessionId,
    registryMap: parseBrowserTabRegistrySnapshot(snapshot),
    targets,
  };
}

/**
 * List the named tabs (slice 6): current url/title from
 * `Target.getTargets`, stale registrations flagged. Does not create
 * a registry target and does not close anything; the caller owns the
 * client and the daemon lifecycle.
 */
export async function listNamedBrowserTabs(opts: {
  client: BrowserCdpRequester;
  timeoutMs: number;
}): Promise<{
  tabs: BrowserNamedTabInfo[];
  count: number;
  registryTargetId: string | null;
}> {
  const { registryTargetId, registryMap, targets } = await readBrowserTabRegistry(opts);
  const tabs = buildBrowserTabList({
    registryMap,
    targets,
    ...(registryTargetId !== null ? { registryTargetId } : {}),
  });
  return { tabs, count: tabs.length, registryTargetId };
}

/**
 * Close named tab(s) (slice 6): `targetName` is a tab name or the
 * reserved `'all'` (every named tab; the registry target persists).
 * Every resolved tab is gated first (when `gateCheck` is given): a
 * deny, a gate-evaluation failure, or enforce-mode approval-required
 * throws BrowserTabGateDeniedError before any close/unregister frame
 * is sent; advisory approval-required invokes `onAdvisoryNote` and
 * proceeds. Then each live target is closed (`Target.closeTarget`)
 * and unregistered; stale registrations are only unregistered.
 * An unknown single name throws BrowserTabNotFoundError; `'all'` on
 * an empty registry closes nothing and succeeds.
 */
export async function closeNamedBrowserTabs(opts: {
  client: BrowserCdpRequester;
  /** Tab name, or `'all'` for every named tab (reserved: see header). */
  targetName: string;
  timeoutMs: number;
  gateCheck?: BrowserTabCloseGateCheck;
  onAdvisoryNote?: (message: string) => void;
}): Promise<{ closed: ClosedBrowserTab[]; count: number; registryTargetId: string | null }> {
  const { client, timeoutMs, targetName } = opts;
  const { registryTargetId, registrySessionId, registryMap, targets } =
    await readBrowserTabRegistry(opts);
  const allTabs = buildBrowserTabList({
    registryMap,
    targets,
    ...(registryTargetId !== null ? { registryTargetId } : {}),
  });

  let toClose: BrowserNamedTabInfo[];
  if (targetName === 'all') {
    toClose = allTabs;
  } else {
    const found = allTabs.find((t) => t.name === targetName);
    if (!found) throw new BrowserTabNotFoundError(targetName);
    toClose = [found];
  }

  // Gate phase: every tab first, so a block on a later tab leaves
  // earlier ones untouched (no close/unregister frame has been sent).
  if (opts.gateCheck && registryTargetId !== null) {
    for (const tab of toClose) {
      let decision: BrowserActionGateDecision;
      try {
        decision = await opts.gateCheck(tab);
      } catch (err) {
        throw new BrowserTabGateDeniedError(
          `close-tab ${JSON.stringify(tab.name)}: gate evaluation failed: ${describeError(err)}`,
          tab.name,
        );
      }
      if (!decision.allowed) {
        throw new BrowserTabGateDeniedError(
          `close-tab ${JSON.stringify(tab.name)}: ${decision.reason}`,
          tab.name,
        );
      }
      if (decision.requiresApproval && decision.enforce) {
        throw new BrowserTabGateDeniedError(
          `close-tab ${JSON.stringify(tab.name)}: approval required (${decision.reason}); ` +
            'this one-shot command cannot collect approvals - use the interactive/agent flow',
          tab.name,
        );
      }
      if (decision.requiresApproval) {
        opts.onAdvisoryNote?.(
          `dirgha browser tabs: note: close-tab ${JSON.stringify(tab.name)} would require approval in enforce mode ` +
            `(${decision.reason}); proceeding on explicit invocation (lokahi mode != enforce)\n`,
        );
      }
    }
  }

  const closed: ClosedBrowserTab[] = [];
  if (toClose.length > 0 && registryTargetId !== null && registrySessionId !== null) {
    const unregister = async (name: string): Promise<void> => {
      parseEvaluateStringValue(
        await client.request(
          'Runtime.evaluate',
          { expression: buildTabRegistryUnregisterExpression([name]), returnByValue: true },
          registrySessionId,
          timeoutMs,
        ),
      );
    };
    for (const tab of toClose) {
      if (!tab.stale) {
        await client.request('Target.closeTarget', { targetId: tab.targetId }, undefined, timeoutMs);
      }
      await unregister(tab.name);
      closed.push({ name: tab.name, targetId: tab.targetId, stale: tab.stale });
    }
  }
  return { closed, count: closed.length, registryTargetId };
}

/**
 * Rename one registry entry (slice 7): `oldName -> targetId` becomes
 * `newName -> the same targetId`. Registry-only: the tab page is
 * never navigated, closed, or recreated (no `Target.createTarget` /
 * `Target.closeTarget` frames are ever sent), and the single guarded
 * rename evaluate is the only mutation frame. An absent `oldName`
 * throws BrowserTabNotFoundError and an already-registered `newName`
 * (including `oldName === newName`) throws
 * BrowserTabRenameTargetExistsError — both before any gate check or
 * mutation frame, with nothing changed. When `gateCheck` is given it
 * runs on the resolved OLD tab after the registry read and before
 * the mutation frame, exactly like close: a deny, a gate-evaluation
 * failure, or enforce-mode approval-required throws
 * BrowserTabGateDeniedError with no mutation sent; advisory
 * approval-required invokes `onAdvisoryNote` and proceeds. A stale
 * old registration may be renamed (harmless bookkeeping of a dead
 * mapping) and is flagged `stale: true` in the result.
 */
export async function renameNamedBrowserTab(opts: {
  client: BrowserCdpRequester;
  oldName: string;
  newName: string;
  timeoutMs: number;
  gateCheck?: BrowserTabRenameGateCheck;
  onAdvisoryNote?: (message: string) => void;
}): Promise<{ renamed: RenamedBrowserTab; registryTargetId: string | null }> {
  const { client, timeoutMs, oldName, newName } = opts;
  const { registryTargetId, registrySessionId, registryMap, targets } =
    await readBrowserTabRegistry(opts);
  const allTabs = buildBrowserTabList({
    registryMap,
    targets,
    ...(registryTargetId !== null ? { registryTargetId } : {}),
  });

  const found = allTabs.find((t) => t.name === oldName);
  if (!found) throw new BrowserTabNotFoundError(oldName);
  if (allTabs.some((t) => t.name === newName)) {
    throw new BrowserTabRenameTargetExistsError(newName);
  }

  // Gate phase: the OLD tab, after the registry read, before the
  // first (and only) mutation frame — rename writes shared daemon
  // state another invocation may act on, so it is gated like close.
  if (opts.gateCheck && registryTargetId !== null) {
    let decision: BrowserActionGateDecision;
    try {
      decision = await opts.gateCheck(found, newName);
    } catch (err) {
      throw new BrowserTabGateDeniedError(
        `rename-tab ${JSON.stringify(oldName)}: gate evaluation failed: ${describeError(err)}`,
        oldName,
      );
    }
    if (!decision.allowed) {
      throw new BrowserTabGateDeniedError(
        `rename-tab ${JSON.stringify(oldName)}: ${decision.reason}`,
        oldName,
      );
    }
    if (decision.requiresApproval && decision.enforce) {
      throw new BrowserTabGateDeniedError(
        `rename-tab ${JSON.stringify(oldName)}: approval required (${decision.reason}); ` +
          'this one-shot command cannot collect approvals - use the interactive/agent flow',
        oldName,
      );
    }
    if (decision.requiresApproval) {
      opts.onAdvisoryNote?.(
        `dirgha browser tabs: note: rename-tab ${JSON.stringify(oldName)} would require approval in enforce mode ` +
          `(${decision.reason}); proceeding on explicit invocation (lokahi mode != enforce)\n`,
      );
    }
  }

  // `found` implies a registry target exists; this guard only keeps
  // the types honest if that invariant ever changes.
  if (registryTargetId === null || registrySessionId === null) {
    throw new Error('tab registry is unavailable (rename cannot proceed)');
  }
  const outcome = parseEvaluateStringValue(
    await client.request(
      'Runtime.evaluate',
      {
        expression: buildTabRegistryRenameExpression(oldName, newName, found.targetId),
        returnByValue: true,
      },
      registrySessionId,
      timeoutMs,
    ),
  );
  // The registry may have changed between the snapshot read and the
  // guarded evaluate; map its verdicts onto the same errors.
  if (outcome === 'exists') throw new BrowserTabRenameTargetExistsError(newName);
  if (outcome === 'missing') throw new BrowserTabNotFoundError(oldName);
  if (outcome !== 'ok') {
    throw new Error(`tab registry rename returned an unexpected value: ${JSON.stringify(outcome)}`);
  }
  return {
    renamed: { oldName, newName, targetId: found.targetId, stale: found.stale },
    registryTargetId,
  };
}

/**
 * Garbage-collect stale registry entries (slice 7): unregister every
 * registration whose targetId is no longer a live page target (the
 * same `stale` definition as `tabs list`), via one unregister
 * evaluate. Live tabs are never touched (no `closeTarget` frames),
 * and an absent registry target collects nothing — a registry is
 * never created just to collect it. Ungated by design (see header):
 * this only prunes dead references. Succeeds with an empty `removed`
 * list when nothing is stale.
 */
export async function gcNamedBrowserTabs(opts: {
  client: BrowserCdpRequester;
  timeoutMs: number;
}): Promise<{ removed: ClosedBrowserTab[]; count: number; registryTargetId: string | null }> {
  const { client, timeoutMs } = opts;
  const { registryTargetId, registrySessionId, registryMap, targets } =
    await readBrowserTabRegistry(opts);
  const allTabs = buildBrowserTabList({
    registryMap,
    targets,
    ...(registryTargetId !== null ? { registryTargetId } : {}),
  });
  const removed: ClosedBrowserTab[] = allTabs
    .filter((t) => t.stale)
    .map((t) => ({ name: t.name, targetId: t.targetId, stale: true }));

  if (removed.length > 0 && registryTargetId !== null && registrySessionId !== null) {
    parseEvaluateStringValue(
      await client.request(
        'Runtime.evaluate',
        {
          expression: buildTabRegistryUnregisterExpression(removed.map((t) => t.name)),
          returnByValue: true,
        },
        registrySessionId,
        timeoutMs,
      ),
    );
  }
  return { removed, count: removed.length, registryTargetId };
}

export interface CdpSocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  sessionId?: string;
  timer: ReturnType<typeof setTimeout>;
}

interface EventWaiter {
  method: string;
  sessionId?: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Minimal CDP client over Node's global WebSocket (no new dependencies). */
export class CdpClient {
  private readonly socket: CdpSocketLike;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly waiters = new Set<EventWaiter>();
  private closed = false;

  constructor(socket: CdpSocketLike) {
    this.socket = socket;
    socket.addEventListener('message', (event: unknown) => {
      const data = (event as { data?: unknown } | null)?.data;
      this.handleMessage(typeof data === 'string' ? data : String(data ?? ''));
    });
    socket.addEventListener('close', () => this.failAll(new Error('CDP socket closed')));
    socket.addEventListener('error', () => this.failAll(new Error('CDP socket error')));
  }

  request(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('CDP socket closed'));
    const id = this.nextId++;
    const message = buildCdpMessage(id, method, params, sessionId);
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, sessionId, timer });
      try {
        this.socket.send(JSON.stringify(message));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  waitForEvent(method: string, sessionId: string | undefined, timeoutMs: number): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('CDP socket closed'));
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const waiter: EventWaiter = {
        method,
        sessionId,
        resolve: resolvePromise,
        reject: rejectPromise,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          rejectPromise(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs),
      };
      this.waiters.add(waiter);
    });
  }

  handleMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof parsed !== 'object' || parsed === null) return;
    const message = parsed as CdpMessage;

    for (const waiter of [...this.waiters]) {
      if (message.method === waiter.method && isCdpMessageForSession(message, waiter.sessionId)) {
        this.waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(message.params ?? message);
      }
    }

    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    if (pending.sessionId !== undefined && message.sessionId !== pending.sessionId) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error !== undefined && message.error !== null) {
      const detail =
        typeof message.error === 'object'
          ? JSON.stringify(message.error)
          : String(message.error);
      pending.reject(new Error(`CDP error: ${detail}`));
    } else {
      pending.resolve(message.result);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error('CDP socket closed'));
    try {
      this.socket.close();
    } catch {
      /* best-effort */
    }
  }

  private failAll(err: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.waiters.clear();
  }
}

type WebSocketConstructor = new (url: string) => CdpSocketLike & { readyState: number };

export async function connectCdpWebSocket(url: string, timeoutMs: number): Promise<CdpClient> {
  const WS = (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
  if (!WS) {
    throw new Error('global WebSocket is not available (Node >= 22 required)');
  }
  const socket = new WS(url);
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(
      () => rejectPromise(new Error(`CDP WebSocket connect timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolvePromise();
    });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      rejectPromise(new Error('CDP WebSocket connect failed'));
    });
  });
  return new CdpClient(socket);
}

// ---------------------------------------------------------------------------
// Process helpers (tinybrowser binary / daemon)
// ---------------------------------------------------------------------------

class TinybrowserExecError extends Error {
  readonly stdout: string;
  readonly stderr: string;
  constructor(message: string, stdoutText: string, stderrText: string) {
    super(message);
    this.name = 'TinybrowserExecError';
    this.stdout = stdoutText;
    this.stderr = stderrText;
  }
}

async function execTinybrowser(
  binary: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync(binary, args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    return {
      stdout: String(result.stdout ?? ''),
      stderr: String(result.stderr ?? ''),
    };
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown; message?: unknown; code?: unknown };
    const stdoutText = typeof e.stdout === 'string' ? e.stdout : '';
    const stderrText = typeof e.stderr === 'string' ? e.stderr : '';
    const message =
      typeof e.message === 'string' && e.message ? e.message : 'tinybrowser execution failed';
    throw new TinybrowserExecError(message, stdoutText, stderrText);
  }
}

/** Probe `<binary> --version`; any failure means "absent" for our purposes. */
export async function locateTinybrowserBinary(binary: string, cwd: string): Promise<boolean> {
  try {
    await execFileAsync(binary, ['--version'], {
      cwd,
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

async function probeDaemonRunning(binary: string, cwd: string): Promise<boolean> {
  try {
    await execTinybrowser(binary, ['daemon', 'status'], cwd, 5_000);
    return true;
  } catch {
    return false;
  }
}

async function startTinybrowserDaemon(
  binary: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ info: TinybrowserDaemonInfo; sandboxDisabled: boolean }> {
  const execTimeout = Math.max(15_000, timeoutMs);
  try {
    const { stdout: out } = await execTinybrowser(binary, daemonStartArgs(false), cwd, execTimeout);
    return { info: parseDaemonJson(out), sandboxDisabled: false };
  } catch (err) {
    const combined =
      err instanceof TinybrowserExecError
        ? `${err.stderr}\n${err.stdout}\n${err.message}`
        : err instanceof Error
          ? err.message
          : String(err);
    if (!shouldRetryWithoutSandbox(combined)) throw err;
    const { stdout: out } = await execTinybrowser(binary, daemonStartArgs(true), cwd, execTimeout);
    return { info: parseDaemonJson(out), sandboxDisabled: true };
  }
}

async function fetchCdpWebSocketUrl(port: number, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`tinybrowser /json/version returned HTTP ${res.status}`);
    }
    const data = (await res.json()) as Record<string, unknown>;
    const wsUrl = data.webSocketDebuggerUrl;
    if (typeof wsUrl !== 'string' || !wsUrl) {
      throw new Error('tinybrowser /json/version did not return webSocketDebuggerUrl');
    }
    return wsUrl;
  } finally {
    clearTimeout(timer);
  }
}

function describeError(err: unknown): string {
  let text = '';
  if (err instanceof TinybrowserExecError) {
    text = err.stderr.trim() || err.stdout.trim() || err.message;
  } else if (err instanceof Error) {
    text = err.message;
  } else {
    text = String(err);
  }
  const first = text.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? 'unknown error';
  return first.length > 500 ? `${first.slice(0, 500)}…` : first;
}

// ---------------------------------------------------------------------------
// Permission gate (see header for the seam rationale)
// ---------------------------------------------------------------------------

/**
 * Gate one browser action. `action` defaults to `goto` (slice-1 call
 * shape and input are unchanged); `click`/`type` pass
 * `{action, url, selector}` — `extractToolIntent` maps all three to a
 * `network` check on `url` (see header). Typed text is never included.
 * Slice 6 `close-tab` and slice-7 `rename-tab` pass
 * `{action, url?, selector:<old tab name>}` (url omitted when the tab
 * is stale/unknown), mapping the same way.
 */
export async function evaluateBrowserGate(
  cwd: string,
  url: string,
  action: 'goto' | 'click' | 'type' | 'close-tab' | 'rename-tab' = 'goto',
  selector?: string,
): Promise<PermissionDecision & { enforce: boolean }> {
  const config = await loadConfig(cwd);
  const resolved = resolveModulesConfig({
    profile: config.profile,
    configured: config.modules,
    flags: {},
  });
  for (const warning of resolved.warnings) {
    stderr.write(`[dirgha] warning: ${warning}\n`);
  }
  const enforce = resolved.modules.lokahi.mode === 'enforce';
  if (resolved.errors.length > 0) {
    return {
      allowed: false,
      reason: resolved.errors.join('; '),
      requiresApproval: false,
      enforce,
    };
  }
  const engine = createRuntimePermissionEngine({
    cwd,
    modules: resolved.modules,
    onAdvisory: (msg) => {
      stderr.write(`${msg}\n`);
    },
  });
  return {
    ...engine.checkCall({
      id: `dirgha-browser-${action}`,
      name: 'browser',
      input:
        action === 'goto'
          ? { action: 'goto', url }
          : action === 'close-tab' || action === 'rename-tab'
            ? // Slice 6/7: the tab's current URL when known (stale tabs
              // pass ''), selector carries the (old) tab name.
              // extractToolIntent picks url first, else selector — the
              // click/type shape.
              { action, ...(url ? { url } : {}), ...(selector !== undefined ? { selector } : {}) }
            : selector !== undefined
              ? { action, url, selector }
              : { action, url },
    }),
    enforce,
  };
}

// ---------------------------------------------------------------------------
// Slice-3 receipts: hash-chained JSONL audit entries (opt-in)
// ---------------------------------------------------------------------------

export type BrowserReceiptOutcome = 'completed' | 'blocked' | 'error';

export interface BrowserReceiptEntry {
  v: 1;
  ts: string;
  url: string;
  finalUrl: string | null;
  /** Named tab (slice 5): the `--tab` name, or `null` when unused. Legacy entries may lack the field. */
  tab: string | null;
  actions: BrowserReceiptAction[];
  outcome: BrowserReceiptOutcome;
  exitCode: number;
  prevHash: string | null;
  hash: string;
}

/**
 * SHA-256 over the canonical JSON (RFC-8785 via `canonicalizeJcs` from
 * `safety/lokahi-crypto.ts`) of the entry minus its `hash` field.
 * `prevHash` is part of the hashed body, chaining each entry to its
 * predecessor; recomputing this over a stored line detects tampering.
 */
export function computeBrowserReceiptHash(body: Omit<BrowserReceiptEntry, 'hash'>): string {
  // Strip a stray `hash` defensively: the hashed body is by definition
  // the entry minus its hash field, on every call path.
  const copy = { ...(body as unknown as Record<string, unknown>) };
  delete copy.hash;
  return sha256Hex(canonicalizeJcs(copy));
}

/** Recompute-and-compare check for a parsed receipt entry. */
export function verifyBrowserReceipt(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
  const rec = entry as Record<string, unknown>;
  if (typeof rec.hash !== 'string') return false;
  const { hash, ...rest } = rec;
  try {
    return computeBrowserReceiptHash(rest as Omit<BrowserReceiptEntry, 'hash'>) === hash;
  } catch {
    return false;
  }
}

const RECEIPT_HASH_RE = /^[a-f0-9]{64}$/;

/**
 * The `hash` of the last entry in a receipts file, or `null` for the
 * genesis entry (file absent or empty). A malformed last line is an
 * error rather than a silent re-genesis: chaining onto garbage would
 * destroy the audit trail's evidentiary value.
 */
async function readLastBrowserReceiptHash(path: string): Promise<string | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return null;
    throw err;
  }
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
  if (lines.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(lines[lines.length - 1]);
  } catch {
    throw new Error(`receipt file ${path} last entry is malformed JSON`);
  }
  const hash =
    typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>).hash
      : undefined;
  if (typeof hash !== 'string' || !RECEIPT_HASH_RE.test(hash)) {
    throw new Error(`receipt file ${path} last entry has no valid hash`);
  }
  return hash;
}

/**
 * Append ONE receipt entry to `path` (creating the file if absent;
 * the parent directory must already exist — the caller preflights
 * that and fails plain exit 1, never creating directory trees).
 * Action records are re-built field-by-field so nothing beyond
 * kind/selector/ok/gate can reach the file — typed text cannot leak
 * even if a caller hands over a wider object.
 */
export async function appendBrowserReceipt(opts: {
  path: string;
  url: string;
  finalUrl: string | null;
  /** Named tab (slice 5): `--tab` name, or null/omitted for the default tab. */
  tab?: string | null;
  actions: readonly BrowserReceiptAction[];
  outcome: BrowserReceiptOutcome;
  exitCode: number;
  now?: Date;
}): Promise<BrowserReceiptEntry> {
  const tab = opts.tab ?? null;
  if (tab !== null && !isValidBrowserTabName(tab)) {
    throw new Error(`invalid browser tab name: ${JSON.stringify(tab)}`);
  }
  const prevHash = await readLastBrowserReceiptHash(opts.path);
  const body: Omit<BrowserReceiptEntry, 'hash'> = {
    v: 1,
    ts: (opts.now ?? new Date()).toISOString(),
    url: opts.url,
    finalUrl: opts.finalUrl,
    tab,
    actions: opts.actions.map((a) => ({
      kind: a.kind,
      selector: a.selector,
      ok: a.ok,
      gate: a.gate,
    })),
    outcome: opts.outcome,
    exitCode: opts.exitCode,
    prevHash,
  };
  const entry: BrowserReceiptEntry = { ...body, hash: computeBrowserReceiptHash(body) };
  await appendFile(opts.path, `${JSON.stringify(entry)}\n`, 'utf8');
  return entry;
}

// ---------------------------------------------------------------------------
// Slice-4 receipts verification: `dirgha browser receipts verify <path>`
// ---------------------------------------------------------------------------
//
// Kept in this file (not a separate `browserReceipts.ts`) because the
// dispatch lives in `browserSubcommand.run` below and the verifier
// builds directly on the slice-3 exports above (`verifyBrowserReceipt`,
// `computeBrowserReceiptHash`) plus the module-private
// `RECEIPT_HASH_RE`. A separate runner module would have to import
// those helpers from `browser.ts` while `browser.ts` imports the
// runner — a circular import — for no benefit: this is the same
// sectioning slice 3 already used for receipts in this file.

export const BROWSER_RECEIPTS_USAGE = [
  'usage: dirgha browser receipts verify <path> [--json]',
  '',
  'Verify a hash-chained browser receipts JSONL file (written with',
  '`dirgha browser --receipts <path>`) offline. Read-only: the file is',
  'never modified, and no browser, permission gate, or config is touched.',
  '',
  'subcommands:',
  '  verify <path>   Recompute every entry hash and check the prevHash',
  '                  chain from genesis; report the first bad entry',
  '',
  '  --json          Machine-readable: one JSON object to stdout',
  '  -h, --help      Show this help',
  '',
  'exit codes: 0 chain valid (an empty file is valid, 0 entries) ·',
  '            1 verification failure or unreadable file · 2 usage error',
].join('\n');

export const BROWSER_RECEIPTS_VERIFY_USAGE = [
  'usage: dirgha browser receipts verify <path> [--json]',
  '',
  'Verify a hash-chained browser receipts JSONL file offline, read-only.',
  'Each entry must have all v1 fields (`tab` is a tab-name string or null,',
  'absent only in legacy pre-tab entries), `prevHash` must chain from genesis',
  '(`null` for the first entry, then the previous entry\'s `hash`), and',
  '`hash` must equal sha256Hex(canonicalizeJcs(entry without hash)).',
  'The first failure stops the scan; `outcomes` counts only the verified',
  'prefix before it. Reasons: hash-mismatch · chain-break ·',
  'malformed-json · missing-fields. An empty file is valid (0 entries).',
  '',
  '  --json          Machine-readable: {path,valid,entries,verifiedEntries,',
  '                  outcomes:{completed,blocked,error},firstBadLine,',
  '                  firstBadIndex,reason,detail} (firstBadLine is 1-based,',
  '                  firstBadIndex 0-based; both null when valid)',
  '  -h, --help      Show this help',
  '',
  'exit codes: 0 chain valid (incl. empty file) ·',
  '            1 verification failure or unreadable file · 2 usage error',
].join('\n');

/** Why a receipts chain failed verification (`unreadable` is runner-level). */
export type BrowserReceiptsVerifyReason =
  | 'malformed-json'
  | 'missing-fields'
  | 'chain-break'
  | 'hash-mismatch'
  | 'unreadable';

export interface BrowserReceiptsVerifyResult {
  valid: boolean;
  /** Non-empty JSONL lines in the file (blank lines are ignored, as in slice 3). */
  entries: number;
  /** Entries that passed every check before the first failure. */
  verifiedEntries: number;
  /** Per-outcome counts over the verified prefix only. */
  outcomes: Record<BrowserReceiptOutcome, number>;
  /** 1-based line of the first bad entry, or null when valid/unreadable. */
  firstBadLine: number | null;
  /** 0-based index of the first bad entry, or null when valid/unreadable. */
  firstBadIndex: number | null;
  reason: BrowserReceiptsVerifyReason | null;
  detail: string | null;
}

/**
 * Validate the required v1 fields of one parsed entry. Returns a
 * detail message for the first problem, or null when the shape is
 * complete. Extra fields are tolerated: they are covered by `hash`.
 */
function browserReceiptFieldError(rec: Record<string, unknown>): string | null {
  if (rec.v !== 1) return 'missing or invalid field "v" (expected 1)';
  if (typeof rec.ts !== 'string' || rec.ts.length === 0) {
    return 'missing or invalid field "ts" (expected a timestamp string)';
  }
  if (typeof rec.url !== 'string') return 'missing or invalid field "url" (expected a string)';
  if (rec.finalUrl !== null && typeof rec.finalUrl !== 'string') {
    return 'missing or invalid field "finalUrl" (expected a string or null)';
  }
  // Slice 5: `tab` is written by every new entry (name or null) but is
  // absent in legacy pre-tab entries, which must keep verifying.
  if (
    'tab' in rec &&
    rec.tab !== null &&
    !(typeof rec.tab === 'string' && isValidBrowserTabName(rec.tab))
  ) {
    return 'missing or invalid field "tab" (expected a tab-name string or null)';
  }
  if (!Array.isArray(rec.actions)) {
    return 'missing or invalid field "actions" (expected an array)';
  }
  const gates: readonly string[] = ['allow', 'approval-advisory', 'blocked-enforce', 'denied'];
  for (let a = 0; a < rec.actions.length; a++) {
    const action = rec.actions[a] as unknown;
    if (typeof action !== 'object' || action === null || Array.isArray(action)) {
      return `actions[${a}] is not an object`;
    }
    const act = action as Record<string, unknown>;
    if (act.kind !== 'goto' && act.kind !== 'click' && act.kind !== 'type') {
      return `actions[${a}] missing or invalid field "kind"`;
    }
    if (act.selector !== null && typeof act.selector !== 'string') {
      return `actions[${a}] missing or invalid field "selector"`;
    }
    if (typeof act.ok !== 'boolean') return `actions[${a}] missing or invalid field "ok"`;
    if (typeof act.gate !== 'string' || !gates.includes(act.gate)) {
      return `actions[${a}] missing or invalid field "gate"`;
    }
  }
  if (rec.outcome !== 'completed' && rec.outcome !== 'blocked' && rec.outcome !== 'error') {
    return 'missing or invalid field "outcome" (expected completed|blocked|error)';
  }
  if (typeof rec.exitCode !== 'number' || !Number.isInteger(rec.exitCode)) {
    return 'missing or invalid field "exitCode" (expected an integer)';
  }
  if (
    rec.prevHash !== null &&
    (typeof rec.prevHash !== 'string' || !RECEIPT_HASH_RE.test(rec.prevHash))
  ) {
    return 'missing or invalid field "prevHash" (expected null or a sha256 hex string)';
  }
  if (typeof rec.hash !== 'string' || !RECEIPT_HASH_RE.test(rec.hash)) {
    return 'missing or invalid field "hash" (expected a sha256 hex string)';
  }
  return null;
}

/**
 * Verify a whole receipts file's text (pure; no I/O). Extends the
 * slice-3 single-entry `verifyBrowserReceipt` with field validation
 * and `prevHash` chaining. Check order per entry is deliberate:
 * malformed JSON → missing fields → chain break → hash mismatch, so a
 * deleted entry surfaces as a chain break at the following entry
 * (whose own hash still recomputes) and an edited field surfaces as a
 * hash mismatch. Blank lines are ignored, mirroring the slice-3
 * last-line reader; indices count non-empty lines only.
 */
export function verifyBrowserReceiptChain(text: string): BrowserReceiptsVerifyResult {
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
  const outcomes: Record<BrowserReceiptOutcome, number> = {
    completed: 0,
    blocked: 0,
    error: 0,
  };
  let prevHash: string | null = null;
  let verifiedEntries = 0;
  const fail = (
    index: number,
    reason: BrowserReceiptsVerifyReason,
    detail: string,
  ): BrowserReceiptsVerifyResult => ({
    valid: false,
    entries: lines.length,
    verifiedEntries,
    outcomes,
    firstBadLine: index + 1,
    firstBadIndex: index,
    reason,
    detail,
  });

  for (let i = 0; i < lines.length; i++) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[i]);
    } catch {
      return fail(i, 'malformed-json', `line ${i + 1} is not valid JSON`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return fail(i, 'missing-fields', 'entry is not a JSON object');
    }
    const rec = parsed as Record<string, unknown>;
    const fieldError = browserReceiptFieldError(rec);
    if (fieldError) return fail(i, 'missing-fields', fieldError);
    if (rec.prevHash !== prevHash) {
      return fail(
        i,
        'chain-break',
        i === 0
          ? `genesis entry prevHash must be null (got ${JSON.stringify(rec.prevHash)})`
          : 'prevHash does not match the previous entry\'s hash',
      );
    }
    if (!verifyBrowserReceipt(parsed)) {
      return fail(
        i,
        'hash-mismatch',
        'hash does not match the recomputed sha256 of the canonical entry without hash',
      );
    }
    outcomes[rec.outcome as BrowserReceiptOutcome]++;
    verifiedEntries++;
    prevHash = rec.hash as string;
  }

  return {
    valid: true,
    entries: lines.length,
    verifiedEntries,
    outcomes,
    firstBadLine: null,
    firstBadIndex: null,
    reason: null,
    detail: null,
  };
}

export interface BrowserReceiptsArgs {
  subcommand?: 'verify';
  path?: string;
  json: boolean;
  help: boolean;
  helpTopic?: 'verify';
  error?: string;
}

/**
 * Pure argv parser for the tail after `browser receipts` (hooks-style:
 * `argv[0]` is the sub-subcommand). Never throws. Help wins over
 * errors, matching `parseHooksArgs`.
 */
export function parseBrowserReceiptsArgs(argv: string[]): BrowserReceiptsArgs {
  const out: BrowserReceiptsArgs = { json: false, help: false };
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    out.help = true;
    if (argv[0] === 'verify') out.helpTopic = 'verify';
    return out;
  }
  if (argv.length === 0) {
    return { ...out, error: 'missing subcommand (expected verify)' };
  }
  if (argv[0] !== 'verify') {
    return { ...out, error: `unknown subcommand "${argv[0]}" (expected verify)` };
  }
  out.subcommand = 'verify';

  const positionals: string[] = [];
  let endOfFlags = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (endOfFlags) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      endOfFlags = true;
      continue;
    }
    if (arg === '--json') {
      out.json = true;
      continue;
    }
    if (arg.startsWith('--json=')) {
      const raw = arg.slice('--json='.length);
      if (raw === 'true' || raw === '1') out.json = true;
      else if (raw === 'false' || raw === '0') out.json = false;
      else return { ...out, error: `--json expects a boolean value (got "${raw}")` };
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      return { ...out, error: `unknown option: ${arg}` };
    }
    positionals.push(arg);
  }

  if (positionals.length === 0) {
    return { ...out, error: 'missing <path> (receipts JSONL file to verify)' };
  }
  if (positionals.length > 1) {
    return { ...out, error: `expected exactly one <path>, got ${positionals.length}` };
  }
  out.path = positionals[0];
  return out;
}

function browserReceiptsUsageFor(args: BrowserReceiptsArgs): string {
  return args.helpTopic === 'verify' || args.subcommand === 'verify'
    ? BROWSER_RECEIPTS_VERIFY_USAGE
    : BROWSER_RECEIPTS_USAGE;
}

function formatReceiptOutcomes(outcomes: Record<BrowserReceiptOutcome, number>): string {
  return `completed: ${outcomes.completed}, blocked: ${outcomes.blocked}, error: ${outcomes.error}`;
}

function printBrowserReceiptsVerifyResult(
  path: string,
  result: BrowserReceiptsVerifyResult,
  json: boolean,
): void {
  if (json) {
    stdout.write(`${JSON.stringify({ path, ...result })}\n`);
    return;
  }
  // Plain text only (no ANSI, like the rest of this file): captured
  // output stays parseable on and off a TTY.
  stdout.write(`browser receipts verify: ${path}\n`);
  if (result.valid) {
    stdout.write(
      `valid: ${result.verifiedEntries} entries (${formatReceiptOutcomes(result.outcomes)})\n`,
    );
    return;
  }
  if (result.reason === 'unreadable') {
    stdout.write(`invalid: unreadable: ${result.detail}\n`);
  } else {
    stdout.write(
      `invalid: ${result.reason} at line ${result.firstBadLine} (index ${result.firstBadIndex}): ${result.detail}\n`,
    );
  }
  stdout.write(
    `entries: ${result.entries}, verified: ${result.verifiedEntries} (${formatReceiptOutcomes(result.outcomes)})\n`,
  );
}

async function runBrowserReceiptsVerify(args: BrowserReceiptsArgs, cwd: string): Promise<number> {
  const path = resolve(cwd, args.path as string);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    const result: BrowserReceiptsVerifyResult = {
      valid: false,
      entries: 0,
      verifiedEntries: 0,
      outcomes: { completed: 0, blocked: 0, error: 0 },
      firstBadLine: null,
      firstBadIndex: null,
      reason: 'unreadable',
      detail: `cannot read receipts file: ${describeError(err)}`,
    };
    printBrowserReceiptsVerifyResult(path, result, args.json);
    return 1;
  }
  const result = verifyBrowserReceiptChain(text);
  printBrowserReceiptsVerifyResult(path, result, args.json);
  return result.valid ? 0 : 1;
}

/** Tail after `browser receipts`: help first (zero side effects), usage errors exit 2. */
async function runBrowserReceipts(argv: string[], cwd: string): Promise<number> {
  const args = parseBrowserReceiptsArgs(argv);
  if (args.help) {
    stdout.write(`${browserReceiptsUsageFor(args)}\n`);
    return 0;
  }
  if (args.error) {
    stderr.write(`dirgha browser receipts: ${args.error}\n${browserReceiptsUsageFor(args)}\n`);
    return 2;
  }
  return runBrowserReceiptsVerify(args, cwd);
}

// ---------------------------------------------------------------------------
// Slice-6/7 tab management: `dirgha browser tabs list|close|rename|gc`
// ---------------------------------------------------------------------------
//
// Sibling of the slice-4 receipts dispatch (see the header for the
// full design: gate decision, daemon lifecycle, exit codes). Help is
// handled before any binary probe or daemon contact — with a garbage
// `$TINYBROWSER_BINARY` every help form still exits 0.

export const BROWSER_TABS_USAGE = [
  'usage: dirgha browser tabs list [--json] [--binary <path>] [--timeout <ms>]',
  '       dirgha browser tabs close <name|all> [--json] [--binary <path>] [--timeout <ms>]',
  '       dirgha browser tabs rename <old> <new> [--json] [--binary <path>] [--timeout <ms>]',
  '       dirgha browser tabs gc [--json] [--binary <path>] [--timeout <ms>]',
  '',
  'Manage the named tabs created with `dirgha browser <url> --tab <name>`',
  '(the registry target holds the name -> targetId map).',
  '',
  'subcommands:',
  '  list            List named tabs with their CURRENT url/title from',
  '                  Target.getTargets; stale registrations (target gone)',
  '                  are flagged stale. Connects to the tinybrowser daemon,',
  '                  starting it if needed (and stopping it only if this',
  '                  invocation started it). Read-only and ungated.',
  '  close <name|all>',
  '                  Close the named tab(s) and unregister them. `all`',
  '                  closes every named tab only; the empty registry',
  '                  target persists. Each close is permission-gated',
  '                  (close-tab) before any tab is closed.',
  '  rename <old> <new>',
  '                  Rename a registry entry: <new> takes over the SAME',
  '                  targetId; the tab page is never navigated, closed,',
  '                  or recreated. Permission-gated (rename-tab) before',
  '                  the registry is rewritten; renaming a stale entry',
  '                  is allowed and flagged stale.',
  '  gc              Remove stale registry entries only (target gone);',
  '                  live tabs are never touched. Ungated; never creates',
  '                  a registry just to collect it.',
  '',
  '  --json          Machine-readable (see list/close/rename/gc help for the shape)',
  '  --binary <path> Path to the tinybrowser binary (default: $TINYBROWSER_BINARY, else `tinybrowser` on PATH)',
  '  --timeout <ms>  CDP timeout in milliseconds (default: 30000)',
  '  -h, --help      Show this help',
  '',
  'exit codes: 0 ok (empty registry / nothing to gc is ok) · 1 daemon/connect',
  '            failure, unknown tab name on close/rename, or rename <new>',
  '            already registered (nothing changed; tabs are never merged) ·',
  '            2 usage error · 3 close/rename blocked by the permission gate',
].join('\n');

export const BROWSER_TABS_LIST_USAGE = [
  'usage: dirgha browser tabs list [--json] [--binary <path>] [--timeout <ms>]',
  '',
  'List the named tabs in the slice-5 registry with their CURRENT',
  'url/title (from Target.getTargets TargetInfo — the tab\'s own page,',
  'never a stored snapshot). A registration whose targetId is no longer',
  'a live page target is reported with stale: true and null url/title.',
  'An absent registry target (no tabs ever created) is an empty list.',
  'Connects to the tinybrowser daemon, starting it if needed, and stops',
  'it only if this invocation started it. Read-only; not gated.',
  '',
  '  --json          Machine-readable: {tabs:[{name,targetId,url,title,stale}],count}',
  '  --binary <path> Path to the tinybrowser binary (default: $TINYBROWSER_BINARY, else `tinybrowser` on PATH)',
  '  --timeout <ms>  CDP timeout in milliseconds (default: 30000)',
  '  -h, --help      Show this help',
  '',
  'exit codes: 0 ok (incl. empty registry) · 1 daemon/connect failure · 2 usage',
].join('\n');

export const BROWSER_TABS_CLOSE_USAGE = [
  'usage: dirgha browser tabs close <name|all> [--json] [--binary <path>] [--timeout <ms>]',
  '',
  'Close the named tab (Target.closeTarget on its current targetId) and',
  'unregister it from the tab registry. `all` is reserved here: it closes',
  'every named tab only — the registry target itself persists, empty.',
  'Closing a stale registration (target already gone) just unregisters it.',
  'Each tab to close is permission-gated (evaluateBrowserGate action',
  '`close-tab`, on the tab\'s current URL) before any tab is closed:',
  'in enforce mode a deny or approval requirement blocks the whole close.',
  'Connects to the tinybrowser daemon, starting it if needed, and stops',
  'it only if this invocation started it; a pre-existing daemon and the',
  'registry survive.',
  '',
  '  <name|all>      Tab name ([A-Za-z0-9][A-Za-z0-9_-]{0,63}) or `all`. A',
  '                  well-formed but unregistered name exits 1.',
  '  --json          Machine-readable: {closed:[{name,targetId,stale}],count}',
  '  --binary <path> Path to the tinybrowser binary (default: $TINYBROWSER_BINARY, else `tinybrowser` on PATH)',
  '  --timeout <ms>  CDP timeout in milliseconds (default: 30000)',
  '  -h, --help      Show this help',
  '',
  'exit codes: 0 ok (incl. `close all` on an empty registry) ·',
  '            1 daemon/connect failure or unknown tab name · 2 usage ·',
  '            3 blocked by the permission gate',
].join('\n');

export const BROWSER_TABS_RENAME_USAGE = [
  'usage: dirgha browser tabs rename <old> <new> [--json] [--binary <path>] [--timeout <ms>]',
  '',
  'Rename a tab-registry entry: `<new>` takes over the SAME targetId',
  '`<old>` pointed at. Registry-only bookkeeping: the tab page itself is',
  'never navigated, closed, or recreated (no createTarget/closeTarget).',
  '`<new>` must not already be registered (including `<old> === <new>`):',
  'rename never merges two tabs — a conflicting name exits 1 with',
  'nothing changed, so close or rename the existing tab first. An absent',
  '`<old>` also exits 1. Renaming a stale registration (its target is',
  'already gone) is allowed and reported with stale: true. The rename is',
  'permission-gated (evaluateBrowserGate action `rename-tab`, on the old',
  'tab\'s current URL) after the registry read and before the registry',
  'is rewritten: in enforce mode a deny or approval requirement blocks',
  'the rename (exit 3, no mutation). Connects to the tinybrowser daemon,',
  'starting it if needed, and stops it only if this invocation started',
  'it; a pre-existing daemon and the tab survive.',
  '',
  '  <old>           Registered tab name ([A-Za-z0-9][A-Za-z0-9_-]{0,63})',
  '  <new>           New tab name (same slug rule; must not be registered)',
  '  --json          Machine-readable: {oldName,newName,targetId,stale}',
  '  --binary <path> Path to the tinybrowser binary (default: $TINYBROWSER_BINARY, else `tinybrowser` on PATH)',
  '  --timeout <ms>  CDP timeout in milliseconds (default: 30000)',
  '  -h, --help      Show this help',
  '',
  'exit codes: 0 ok · 1 daemon/connect failure, unknown <old>, or <new>',
  '            already registered (nothing changed) · 2 usage (missing/',
  '            extra, or malformed name) · 3 blocked by the permission gate',
].join('\n');

export const BROWSER_TABS_GC_USAGE = [
  'usage: dirgha browser tabs gc [--json] [--binary <path>] [--timeout <ms>]',
  '',
  'Garbage-collect the tab registry: unregister every stale entry (its',
  'targetId is no longer a live page target, the same stale definition',
  'as `tabs list`). Live named tabs are never touched (no closeTarget)',
  'and no registry target is created just to collect it — an absent',
  'registry collects nothing. Ungated: gc only prunes dead references',
  'and never acts on a live tab or page. Connects to the tinybrowser',
  'daemon, starting it if needed, and stops it only if this invocation',
  'started it; a pre-existing daemon survives.',
  '',
  '  --json          Machine-readable: {removed:[{name,targetId,stale}],count}',
  '  --binary <path> Path to the tinybrowser binary (default: $TINYBROWSER_BINARY, else `tinybrowser` on PATH)',
  '  --timeout <ms>  CDP timeout in milliseconds (default: 30000)',
  '  -h, --help      Show this help',
  '',
  'exit codes: 0 ok (incl. nothing to gc) · 1 daemon/connect failure · 2 usage',
].join('\n');

export interface BrowserTabsArgs {
  subcommand?: 'list' | 'close' | 'rename' | 'gc';
  /** Tab name or `'all'` for close; absent for list/rename/gc. */
  name?: string;
  /** Old tab name for rename. */
  oldName?: string;
  /** New tab name for rename. */
  newName?: string;
  json: boolean;
  binary?: string;
  timeoutMs: number;
  help: boolean;
  helpTopic?: 'list' | 'close' | 'rename' | 'gc';
  error?: string;
}

/**
 * Pure argv parser for the tail after `browser tabs`. Never throws.
 * Help wins over errors, matching `parseBrowserReceiptsArgs`.
 */
export function parseBrowserTabsArgs(argv: string[]): BrowserTabsArgs {
  const out: BrowserTabsArgs = { json: false, timeoutMs: DEFAULT_TIMEOUT_MS, help: false };
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    out.help = true;
    if (argv[0] === 'list' || argv[0] === 'close' || argv[0] === 'rename' || argv[0] === 'gc') {
      out.helpTopic = argv[0];
    }
    return out;
  }
  if (argv.length === 0) {
    return { ...out, error: 'missing subcommand (expected list, close, rename or gc)' };
  }
  if (argv[0] !== 'list' && argv[0] !== 'close' && argv[0] !== 'rename' && argv[0] !== 'gc') {
    return {
      ...out,
      error: `unknown subcommand "${argv[0]}" (expected list, close, rename or gc)`,
    };
  }
  const subcommand = argv[0];
  out.subcommand = subcommand;

  const positionals: string[] = [];
  let endOfFlags = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (endOfFlags) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      endOfFlags = true;
      continue;
    }
    if (arg === '--json') {
      out.json = true;
      continue;
    }
    if (arg.startsWith('--json=')) {
      const raw = arg.slice('--json='.length);
      if (raw === 'true' || raw === '1') out.json = true;
      else if (raw === 'false' || raw === '0') out.json = false;
      else return { ...out, error: `--json expects a boolean value (got "${raw}")` };
      continue;
    }
    if (arg.startsWith('--binary') || arg.startsWith('--timeout')) {
      const eq = arg.indexOf('=');
      const flagName = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      if (flagName !== 'binary' && flagName !== 'timeout') {
        return { ...out, error: `unknown option: ${arg}` };
      }
      let value: string;
      if (eq >= 0) {
        value = arg.slice(eq + 1);
        if (value.length === 0) return { ...out, error: `--${flagName} requires a value` };
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) {
          return { ...out, error: `--${flagName} requires a value` };
        }
        value = next;
        i++;
      }
      if (flagName === 'binary') {
        out.binary = value;
      } else {
        if (!/^\d+$/.test(value) || Number.parseInt(value, 10) <= 0) {
          return { ...out, error: `--timeout must be a positive integer (got "${value}")` };
        }
        out.timeoutMs = Number.parseInt(value, 10);
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      return { ...out, error: `unknown option: ${arg}` };
    }
    positionals.push(arg);
  }

  if (subcommand === 'list' || subcommand === 'gc') {
    if (positionals.length > 0) {
      return { ...out, error: `expected no positional arguments, got ${positionals.length}` };
    }
    return out;
  }
  if (subcommand === 'rename') {
    if (positionals.length === 0) {
      return { ...out, error: 'missing <old> <new> (tab names to rename)' };
    }
    if (positionals.length === 1) {
      return { ...out, error: 'missing <new> (new tab name for rename)' };
    }
    if (positionals.length > 2) {
      return { ...out, error: `expected exactly two <old> <new>, got ${positionals.length}` };
    }
    const [oldName, newName] = positionals;
    if (!isValidBrowserTabName(oldName)) {
      return {
        ...out,
        error:
          `invalid old tab name "${oldName}" (expected a name matching ${BROWSER_TAB_NAME_RE.source})`,
      };
    }
    if (!isValidBrowserTabName(newName)) {
      return {
        ...out,
        error:
          `invalid new tab name "${newName}" (expected a name matching ${BROWSER_TAB_NAME_RE.source})`,
      };
    }
    out.oldName = oldName;
    out.newName = newName;
    return out;
  }
  // close
  if (positionals.length === 0) {
    return { ...out, error: 'missing <name|all> (named tab to close)' };
  }
  if (positionals.length > 1) {
    return { ...out, error: `expected exactly one <name|all>, got ${positionals.length}` };
  }
  const name = positionals[0];
  if (name !== 'all' && !isValidBrowserTabName(name)) {
    return {
      ...out,
      error:
        `invalid tab name "${name}" (expected "all" or a name matching ${BROWSER_TAB_NAME_RE.source})`,
    };
  }
  out.name = name;
  return out;
}

function browserTabsUsageFor(args: BrowserTabsArgs): string {
  if (args.helpTopic === 'list' || args.subcommand === 'list') return BROWSER_TABS_LIST_USAGE;
  if (args.helpTopic === 'close' || args.subcommand === 'close') return BROWSER_TABS_CLOSE_USAGE;
  if (args.helpTopic === 'rename' || args.subcommand === 'rename') {
    return BROWSER_TABS_RENAME_USAGE;
  }
  if (args.helpTopic === 'gc' || args.subcommand === 'gc') return BROWSER_TABS_GC_USAGE;
  return BROWSER_TABS_USAGE;
}

function printBrowserTabsList(tabs: readonly BrowserNamedTabInfo[], json: boolean): void {
  if (json) {
    stdout.write(`${JSON.stringify({ tabs, count: tabs.length })}\n`);
    return;
  }
  if (tabs.length === 0) {
    stdout.write('tabs: (none)\n');
    return;
  }
  stdout.write(`tabs: ${tabs.length}\n`);
  for (const tab of tabs) {
    const where = tab.stale ? '(stale: no such target)' : (tab.url ?? '(no url)');
    const title = tab.title ? ` "${tab.title}"` : '';
    stdout.write(`  ${tab.name} ${tab.targetId} ${where}${title}\n`);
  }
}

function printBrowserTabsClose(closed: readonly ClosedBrowserTab[], json: boolean): void {
  if (json) {
    stdout.write(`${JSON.stringify({ closed, count: closed.length })}\n`);
    return;
  }
  if (closed.length === 0) {
    stdout.write('closed: (none)\n');
    return;
  }
  for (const tab of closed) {
    stdout.write(`closed: ${tab.name} (${tab.targetId})${tab.stale ? ' (stale)' : ''}\n`);
  }
}

function printBrowserTabsRename(renamed: RenamedBrowserTab, json: boolean): void {
  if (json) {
    stdout.write(`${JSON.stringify(renamed)}\n`);
    return;
  }
  stdout.write(
    `renamed: ${renamed.oldName} -> ${renamed.newName} (${renamed.targetId})${renamed.stale ? ' (stale)' : ''}\n`,
  );
}

function printBrowserTabsGc(removed: readonly ClosedBrowserTab[], json: boolean): void {
  if (json) {
    stdout.write(`${JSON.stringify({ removed, count: removed.length })}\n`);
    return;
  }
  if (removed.length === 0) {
    stdout.write('removed: (none)\n');
    return;
  }
  for (const tab of removed) {
    stdout.write(`removed: ${tab.name} (${tab.targetId})\n`);
  }
}

/**
 * Tail after `browser tabs`: help first (zero side effects, no daemon
 * contact), usage errors exit 2. All verbs connect with the navigate
 * probe/start lifecycle and stop the daemon only when this invocation
 * started it. Daemon/binary/connect failures exit 1; a gate block on
 * close/rename exits 3; an unknown tab name on close/rename and an
 * already-registered rename target exit 1. `gc` is ungated.
 */
async function runBrowserTabs(argv: string[], cwd: string): Promise<number> {
  const args = parseBrowserTabsArgs(argv);
  if (args.help) {
    stdout.write(`${browserTabsUsageFor(args)}\n`);
    return 0;
  }
  if (args.error) {
    stderr.write(`dirgha browser tabs: ${args.error}\n${browserTabsUsageFor(args)}\n`);
    return 2;
  }

  const binary = resolveTinybrowserBinary({ explicit: args.binary });
  if (!(await locateTinybrowserBinary(binary, cwd))) {
    stderr.write(`${binaryAbsentMessage(binary)}\n`);
    return 1;
  }

  let client: CdpClient | undefined;
  let startedByUs = false;
  try {
    startedByUs = !(await probeDaemonRunning(binary, cwd));
    const started = await startTinybrowserDaemon(binary, cwd, args.timeoutMs);
    const wsUrl = await fetchCdpWebSocketUrl(started.info.port, args.timeoutMs);
    client = await connectCdpWebSocket(wsUrl, args.timeoutMs);

    if (args.subcommand === 'list') {
      const result = await listNamedBrowserTabs({ client, timeoutMs: args.timeoutMs });
      printBrowserTabsList(result.tabs, args.json);
      return 0;
    }

    if (args.subcommand === 'rename') {
      const result = await renameNamedBrowserTab({
        client,
        oldName: args.oldName as string,
        newName: args.newName as string,
        timeoutMs: args.timeoutMs,
        gateCheck: (tab) => evaluateBrowserGate(cwd, tab.url ?? '', 'rename-tab', tab.name),
        onAdvisoryNote: (message) => {
          stderr.write(message);
        },
      });
      printBrowserTabsRename(result.renamed, args.json);
      return 0;
    }

    if (args.subcommand === 'gc') {
      const result = await gcNamedBrowserTabs({ client, timeoutMs: args.timeoutMs });
      printBrowserTabsGc(result.removed, args.json);
      return 0;
    }

    const result = await closeNamedBrowserTabs({
      client,
      targetName: args.name as string,
      timeoutMs: args.timeoutMs,
      gateCheck: (tab) => evaluateBrowserGate(cwd, tab.url ?? '', 'close-tab', tab.name),
      onAdvisoryNote: (message) => {
        stderr.write(message);
      },
    });
    printBrowserTabsClose(result.closed, args.json);
    return 0;
  } catch (err) {
    if (err instanceof BrowserTabNotFoundError) {
      stderr.write(`dirgha browser tabs: ${err.message}\n`);
      return 1;
    }
    if (err instanceof BrowserTabRenameTargetExistsError) {
      stderr.write(`dirgha browser tabs: ${err.message}\n`);
      return 1;
    }
    if (err instanceof BrowserTabGateDeniedError) {
      stderr.write(`dirgha browser tabs: denied by permission gate: ${err.message}\n`);
      return 3;
    }
    stderr.write(`dirgha browser tabs: ${describeError(err)}\n`);
    return 1;
  } finally {
    try {
      client?.close();
    } catch {
      /* best-effort cleanup */
    }
    if (startedByUs) {
      try {
        await execTinybrowser(binary, ['daemon', 'stop'], cwd, 5_000);
      } catch {
        /* best-effort cleanup */
      }
    }
  }
}

/** `--json` success output (slice-1/2 keys plus slice-3 additive receipts). */
export interface BrowserResult {
  url: string;
  finalUrl: string;
  title: string;
  screenshotPath: string;
  bytes: number;
  sandboxDisabled: boolean;
  actions: BrowserActionResult[];
  /** Named tab (slice 5): present only when `--tab` was used. */
  tab?: string;
  receiptPath?: string;
  receiptHash?: string;
}

export interface BrowserResultInput extends Omit<BrowserResult, 'receiptPath' | 'receiptHash'> {
  receiptPath?: string;
  receiptHash?: string;
}

/**
 * Build the success result exactly as `run()` prints it. `tab` is added
 * (after `actions`, preserving slice-1/2 key order) only when supplied
 * — i.e. `--tab` was used. Receipt keys are added (after `tab`/`actions`)
 * only when BOTH are supplied — i.e. `--receipts` was used and its write
 * succeeded. Without them the object is the ux8 shape key-for-key.
 */
export function buildBrowserResult(opts: BrowserResultInput): BrowserResult {
  const result: BrowserResult = {
    url: opts.url,
    finalUrl: opts.finalUrl,
    title: opts.title,
    screenshotPath: opts.screenshotPath,
    bytes: opts.bytes,
    sandboxDisabled: opts.sandboxDisabled,
    actions: opts.actions,
  };
  if (opts.tab !== undefined) {
    result.tab = opts.tab;
  }
  if (opts.receiptPath !== undefined && opts.receiptHash !== undefined) {
    result.receiptPath = opts.receiptPath;
    result.receiptHash = opts.receiptHash;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Subcommand
// ---------------------------------------------------------------------------

export const browserSubcommand: Subcommand = {
  name: 'browser',
  description: 'Navigate tinybrowser to a URL, optionally click/type, and save a PNG screenshot',
  async run(argv, ctx): Promise<number> {
    // Slice-4 sub-subcommand, scoped like hooks' `list|test`: only a
    // leading `receipts` token delegates here. A bare `receipts`
    // positional previously failed URL validation (exit 1), so no
    // valid navigate invocation is shadowed by this dispatch.
    if (argv[0] === 'receipts') {
      return runBrowserReceipts(argv.slice(1), ctx.cwd);
    }
    // Slice-6 sub-subcommand, sibling of `receipts`: only a leading
    // `tabs` token delegates here (a bare `tabs` positional previously
    // failed URL validation, so no valid navigate invocation that
    // could reach the daemon is shadowed — `tabs` is not a valid URL).
    if (argv[0] === 'tabs') {
      return runBrowserTabs(argv.slice(1), ctx.cwd);
    }
    // Help first (T-333 pattern): zero side effects — do not even probe
    // the tinybrowser binary, load config, or touch the filesystem.
    if (argv.includes('--help') || argv.includes('-h')) {
      stdout.write(`${BROWSER_USAGE}\n`);
      return 0;
    }

    const args = parseBrowserArgs(argv);
    if (args.error) {
      stderr.write(`dirgha browser: ${args.error}\n${BROWSER_USAGE}\n`);
      // 1 for every parse error except invalid --tab names (2, slice 5).
      return args.errorExitCode ?? 1;
    }
    if (!args.url) {
      stderr.write(`dirgha browser: missing <url>\n${BROWSER_USAGE}\n`);
      return 1;
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(args.url);
    } catch {
      stderr.write(`dirgha browser: invalid URL "${args.url}" (expected e.g. https://example.com)\n`);
      return 1;
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      stderr.write(`dirgha browser: only http(s) URLs are supported (got "${args.url}")\n`);
      return 1;
    }

    const cwd = ctx.cwd;
    const url = args.url;

    // Slice-3 receipts preflight: the parent directory must already
    // exist (never create surprising trees). Checked after URL
    // validation but before gate/binary, so a missing parent fails
    // plain exit 1 with no browser side effects and no entry (there
    // is nowhere to write one). Only the read-only stat touches the
    // filesystem here; the file itself is appended to at flush time.
    let receiptsPath: string | undefined;
    if (args.receipts) {
      receiptsPath = resolve(cwd, args.receipts);
      const parent = dirname(receiptsPath);
      let parentIsDir = false;
      try {
        parentIsDir = (await stat(parent)).isDirectory();
      } catch {
        parentIsDir = false;
      }
      if (!parentIsDir) {
        stderr.write(`dirgha browser: receipts directory does not exist: ${parent}\n`);
        return 1;
      }
    }

    // Receipt trail for this invocation (populated only matters when
    // --receipts was given; without it flushReceipt is a no-op and
    // the run is byte-identical to before slice 3). `flushReceipt`
    // appends at most once; a write failure warns loudly and keeps
    // the run's exit code (see header).
    const receiptActions: BrowserReceiptAction[] = [];
    let gotoReceipt: BrowserReceiptAction | undefined;
    let receiptFinalUrl: string | null = null;
    let receiptSettled = false;
    const flushReceipt = async (
      outcome: BrowserReceiptOutcome,
      code: number,
    ): Promise<BrowserReceiptEntry | undefined> => {
      if (!receiptsPath || receiptSettled) return undefined;
      receiptSettled = true;
      try {
        return await appendBrowserReceipt({
          path: receiptsPath,
          url,
          finalUrl: receiptFinalUrl,
          tab: args.tab ?? null,
          actions: receiptActions,
          outcome,
          exitCode: code,
        });
      } catch (err) {
        stderr.write(
          `dirgha browser: warning: failed to write receipt to ${receiptsPath}: ${describeError(err)} ` +
            `(run exit ${code} unchanged)\n`,
        );
        return undefined;
      }
    };

    // Gate BEFORE navigate (and before touching the binary/filesystem):
    // a deny exits 3 with a reason and takes no screenshot.
    let decision: Awaited<ReturnType<typeof evaluateBrowserGate>>;
    try {
      decision = await evaluateBrowserGate(cwd, url);
    } catch (err) {
      receiptActions.push({ kind: 'goto', selector: null, ok: false, gate: 'denied' });
      stderr.write(
        `dirgha browser: denied by permission gate: gate evaluation failed: ${describeError(err)}\n`,
      );
      await flushReceipt('blocked', 3);
      return 3;
    }
    if (!decision.allowed) {
      receiptActions.push({ kind: 'goto', selector: null, ok: false, gate: 'denied' });
      stderr.write(`dirgha browser: denied by permission gate: ${decision.reason}\n`);
      await flushReceipt('blocked', 3);
      return 3;
    }
    if (decision.requiresApproval && decision.enforce) {
      // Fail-closed in enforce mode: no approval bus exists on this
      // one-shot path, so an escalate verdict blocks like a deny (header).
      receiptActions.push({ kind: 'goto', selector: null, ok: false, gate: 'blocked-enforce' });
      stderr.write(
        `dirgha browser: denied by permission gate: approval required (${decision.reason}); ` +
          `this one-shot command cannot collect approvals - use the interactive/agent flow\n`,
      );
      await flushReceipt('blocked', 3);
      return 3;
    }
    // Gate passed (allow or advisory): record the goto verdict now;
    // its `ok` flips true only once navigate+load have succeeded.
    gotoReceipt = {
      kind: 'goto',
      selector: null,
      ok: false,
      gate: classifyBrowserGateDecision(decision),
    };
    receiptActions.push(gotoReceipt);
    if (decision.requiresApproval) {
      // Advisory/off modes: the explicit invocation is the user's approval
      // for this URL. Say so loudly on stderr; the gate verdict and its
      // reason are preserved in the decision for auditability.
      stderr.write(
        `dirgha browser: note: network action would require approval in enforce mode (${decision.reason}); ` +
          `proceeding on explicit invocation (lokahi mode != enforce)\n`,
      );
    }

    const binary = resolveTinybrowserBinary({ explicit: args.binary });
    if (!(await locateTinybrowserBinary(binary, cwd))) {
      stderr.write(`${binaryAbsentMessage(binary)}\n`);
      await flushReceipt('error', 2);
      return 2;
    }

    let client: CdpClient | undefined;
    let targetId: string | undefined;
    // Slice 5: with `--tab`, the named target (and the daemon, even one
    // this invocation started) must survive this invocation for reuse.
    let leaveTabAlive = false;
    let startedByUs = false;
    let sandboxDisabled = false;
    let exitCode = 0;

    try {
      // `daemon start` reuses an already-running daemon for the profile;
      // only stop a daemon this invocation actually started.
      startedByUs = !(await probeDaemonRunning(binary, cwd));
      const started = await startTinybrowserDaemon(binary, cwd, args.timeoutMs);
      sandboxDisabled = started.sandboxDisabled;

      const wsUrl = await fetchCdpWebSocketUrl(started.info.port, args.timeoutMs);
      client = await connectCdpWebSocket(wsUrl, args.timeoutMs);

      let sessionId = '';
      if (args.tab !== undefined) {
        // Slice 5: resolve-or-create the named tab; it (and the daemon)
        // stay alive after this invocation — see `finally`.
        leaveTabAlive = true;
        const resolved = await resolveBrowserTabTarget({
          client,
          tabName: args.tab,
          timeoutMs: args.timeoutMs,
        });
        targetId = resolved.targetId;
        sessionId = resolved.sessionId;
      } else {
        const created = (await client.request(
          'Target.createTarget',
          { url: 'about:blank' },
          undefined,
          args.timeoutMs,
        )) as Record<string, unknown> | null;
        targetId = typeof created?.targetId === 'string' ? created.targetId : undefined;
        if (!targetId) throw new Error('Target.createTarget did not return a targetId');

        const attached = (await client.request(
          'Target.attachToTarget',
          { targetId, flatten: true },
          undefined,
          args.timeoutMs,
        )) as Record<string, unknown> | null;
        const attachedSessionId =
          typeof attached?.sessionId === 'string' ? attached.sessionId : undefined;
        if (!attachedSessionId) throw new Error('Target.attachToTarget did not return a sessionId');
        sessionId = attachedSessionId;
      }

      await client.request('Page.enable', {}, sessionId, args.timeoutMs);

      // Register the load waiter BEFORE navigate so a fast load cannot
      // race past us; the .catch branch only marks it handled if the
      // navigate step below throws first (awaiting it still rethrows).
      const loadPromise = client.waitForEvent('Page.loadEventFired', sessionId, args.timeoutMs);
      loadPromise.catch(() => undefined);

      const nav = (await client.request(
        'Page.navigate',
        { url: parsedUrl.href },
        sessionId,
        args.timeoutMs,
      )) as Record<string, unknown> | null;
      if (typeof nav?.errorText === 'string' && nav.errorText) {
        throw new Error(`navigation failed: ${nav.errorText}`);
      }
      await loadPromise;
      // Navigation+load succeeded: the goto step completed and the
      // page URL is now known (redirects refine it via location.href).
      receiptFinalUrl = parsedUrl.href;
      if (gotoReceipt) gotoReceipt.ok = true;

      // Slice 2: gated click/type actions, in argv order, after load and
      // before the screenshot. Each action re-gates against the current
      // URL (refreshed from the page after every action) immediately
      // before it executes; a gate block throws BrowserGateDeniedError
      // (handled below: exit 3, no screenshot), an execution failure
      // (e.g. selector not found) throws BrowserActionExecutionError
      // (-> exit 1). Receipt records arrive via onReceiptAction.
      let currentUrl = parsedUrl.href;
      let completedActions: BrowserActionResult[] = [];
      if (args.actions.length > 0) {
        const executed = await executeBrowserActions({
          client,
          sessionId,
          actions: args.actions,
          timeoutMs: args.timeoutMs,
          currentUrl,
          gateCheck: (action, url) =>
            evaluateBrowserGate(cwd, url, action.kind, action.selector),
          onAdvisoryNote: (message) => {
            stderr.write(message);
          },
          onReceiptAction: (entry) => {
            receiptActions.push(entry);
          },
          refreshCurrentUrlFromPage: true,
        });
        completedActions = executed.actions;
        currentUrl = executed.currentUrl;
        receiptFinalUrl = currentUrl;
      }

      const title = parseEvaluateStringValue(
        await client.request(
          'Runtime.evaluate',
          { expression: 'document.title', returnByValue: true },
          sessionId,
          args.timeoutMs,
        ),
      );
      const finalUrl =
        parseEvaluateStringValue(
          await client.request(
            'Runtime.evaluate',
            { expression: 'location.href', returnByValue: true },
            sessionId,
            args.timeoutMs,
          ),
        ) || currentUrl;
      receiptFinalUrl = finalUrl;

      const shot = (await client.request(
        'Page.captureScreenshot',
        { format: 'png' },
        sessionId,
        args.timeoutMs,
      )) as Record<string, unknown> | null;
      const dataB64 = typeof shot?.data === 'string' ? shot.data : undefined;
      if (!dataB64) throw new Error('Page.captureScreenshot did not return base64 data');
      const png = Buffer.from(dataB64, 'base64');
      if (png.length === 0) throw new Error('Page.captureScreenshot returned empty PNG data');

      const screenshotPath = resolveScreenshotPath({
        cwd,
        url: args.url,
        screenshot: args.screenshot,
        outDir: args.outDir,
      });
      await mkdir(dirname(screenshotPath), { recursive: true });
      await writeFile(screenshotPath, png);

      // Slice 3: flush the receipt BEFORE printing so the success
      // output can carry receiptPath/receiptHash (additive keys).
      const receiptEntry = await flushReceipt('completed', 0);
      const result = buildBrowserResult({
        url,
        finalUrl,
        title,
        screenshotPath,
        bytes: png.length,
        sandboxDisabled,
        actions: completedActions,
        ...(args.tab !== undefined ? { tab: args.tab } : {}),
        ...(receiptEntry && receiptsPath
          ? { receiptPath: receiptsPath, receiptHash: receiptEntry.hash }
          : {}),
      });

      if (args.json) {
        stdout.write(`${JSON.stringify(result)}\n`);
      } else {
        stdout.write(`url: ${result.url}\n`);
        stdout.write(`final: ${result.finalUrl}\n`);
        stdout.write(`title: ${result.title || '(none)'}\n`);
        stdout.write(`screenshot: ${result.screenshotPath} (${result.bytes} bytes)\n`);
        if (result.tab !== undefined) {
          stdout.write(`tab: ${result.tab}\n`);
        }
        if (receiptEntry && receiptsPath) {
          stdout.write(`receipt: ${receiptsPath} ${receiptEntry.hash}\n`);
        }
        if (result.actions.length > 0) {
          stdout.write(`actions: ${formatCompletedActions(result.actions)}\n`);
        }
        if (result.sandboxDisabled) {
          stdout.write('sandbox: disabled (host kernel lacks Landlock)\n');
        }
      }
    } catch (err) {
      if (err instanceof BrowserGateDeniedError) {
        // Mid-sequence gate block: stop, no screenshot (we never got
        // there), exit 3, and report what already ran.
        exitCode = 3;
        if (err.currentUrl) receiptFinalUrl = err.currentUrl;
        stderr.write(`dirgha browser: denied by permission gate: ${err.message}\n`);
        stderr.write(
          `dirgha browser: already completed actions: ${formatCompletedActions(err.completed)}\n`,
        );
      } else {
        exitCode = 1;
        if (err instanceof BrowserActionExecutionError && err.currentUrl) {
          receiptFinalUrl = err.currentUrl;
        }
        stderr.write(`dirgha browser: ${describeError(err)}\n`);
      }
    } finally {
      // Slice 5: a named tab is left alive for reuse — no closeTarget
      // for it, and the daemon is not stopped either (cleanup is
      // manual/daemon-side). The default path is unchanged.
      if (client && targetId && !leaveTabAlive) {
        try {
          await client.request('Target.closeTarget', { targetId }, undefined, 5_000);
        } catch {
          /* best-effort cleanup */
        }
      }
      try {
        client?.close();
      } catch {
        /* best-effort cleanup */
      }
      if (startedByUs && !leaveTabAlive) {
        try {
          await execTinybrowser(binary, ['daemon', 'stop'], cwd, 5_000);
        } catch {
          /* best-effort cleanup */
        }
      }
    }
    // Error/blocked exits from the main try have not flushed yet
    // (success flushed before printing). Flush once, after cleanup;
    // a write failure warns and keeps `exitCode` (see header).
    if (receiptsPath && !receiptSettled) {
      await flushReceipt(exitCode === 3 ? 'blocked' : exitCode === 0 ? 'completed' : 'error', exitCode);
    }
    return exitCode;
  },
};
