# Screens and flows atlas

<!-- evidence: desktop/src/app/i18n.test.ts packages/control-plane/test/observability-workspace-metrics.test.ts packages/control-plane/test/observability.test.ts -->

Grounded inventory of every surface's screens/destinations and the canonical flows
across them. Every name below is read from source in this worktree on 2026-12-21;
paths are repository-relative. Where evidence is rendered (screenshot matrix) or
automated (test file), it is named; everything else is marked as a gap in §3.

Sources of truth per surface:

| Surface | Source of truth | Rendered evidence |
|---|---|---|
| Desktop | `desktop/src/App.tsx`, `desktop/src/app/useDesktopUi.ts`, `desktop/src/features/**` | `docs/validation/screenshots/desktop/INDEX.md` (8 scenes × 3 widths), `desktop/evidence/responsive-matrix/INDEX.md` (9 scenes × 3 widths × 2 themes = 54 PNGs) |
| Web console (control plane) | `packages/control-plane/src/routes.ts`, `packages/control-plane/src/static.ts` | none rendered (API tested under `packages/control-plane/test/`) |
| Mobile | `mobile/src/views.ts`, `mobile/src/approvals/`, `mobile/src/pairing/`, `mobile/src/push/` | none rendered (`docs/mobile/network-sse-resilience.md` ships views + stylesheet, not screenshots) |
| CLI | `bin/dirgha.mjs`, `src/cli/help-text.ts`, `src/cli/subcommands/index.ts` | `docs/validation/cli-evidence.md`, `docs/validation/evidence/cli/*.json` |
| TUI | `src/tui/`, `src/tui/ink/` | `docs/validation/evidence/cli/cli-05-approval-frames.json`, `cli-09-slash-registry.json`, `cli-24-usage-meter.json` |
| MCP / native host / extension | `src/mcp/`, `crates/native-host/src/main.rs`, `extensions/firefox-mv3/` | none rendered |

The honesty notes in `docs/desktop/VISUAL-EVIDENCE.md` apply to every desktop
screenshot cited here: the real shell and styles against deterministic fixture
backends (`desktop/src/screenshot/fixtures.ts`), no live sidecar, network,
database or filesystem.

---

## 1. Screen inventory per surface

### 1.1 Desktop (`desktop/src/`)

**Sidebar destinations** — labels are the i18n defaultValues in
`desktop/src/features/navigation/DesktopSidebar.tsx` (lines 358–478); the id set
is `DesktopDestination` in `desktop/src/app/useDesktopUi.ts`:

| Label | Destination id | Rendered by (`features/management/ManagementWorkspace.tsx`) |
|---|---|---|
| Sessions | `threads` | `ThreadConversation` + `Composer` (thread view) |
| Automations | `automations` | `features/automations/AutomationsPage.tsx` |
| Skills | `skills` | `features/extensions/SkillsPage.tsx` |
| Plugins | `plugins` | `features/plugins/PluginsPage.tsx` |
| Extensions | `extensions` | `features/extensions/manager/ExtensionsManagerPage.tsx` + `marketplace/MarketplacePanel.tsx` |
| MCP | `mcp` | `features/mcp/McpPage.tsx` (fallback destination) |
| Agent inbox | `agents` | `features/agents/AgentPanelPage.tsx` |
| Task manager | `tasks` | `features/tasks/TaskManagerPage.tsx` |
| Repo wiki | `wiki` | `features/wiki/WikiPanelPage.tsx` |
| Science runs | `science` | `features/science/SciencePanelPage.tsx` |
| Control plane | `control-plane` | `features/controlplane/ControlPlanePage.tsx` |
| Enterprise | `enterprise` | `features/enterprise/EnterpriseSurfacesPage.tsx` |
| Evidence | `evidence` | `features/evidence/EvidencePage.tsx` |
| Issues | `issues` | `features/issues/IssuesPage.tsx` |
| Notifications | `notifications` | `features/notifications/inbox/NotificationInboxPage.tsx` |
| Worktree lanes | `lanes` | `features/lanes/LanesPage.tsx` |

Above the destination list the sidebar carries a project scope popover
(`features/scope/ScopeSelector.tsx`: organization → workspace → project, backed
by a control-plane scope client), project/session tree (`SessionTree.tsx`),
session search, and a Settings button.

**Inspector tabs** — `DesktopInspectorTab` in `useDesktopUi.ts`; labels are the
i18n defaultValues in `features/inspector/Inspector.tsx` (lines 270–280):

| Tab | Panel component |
|---|---|
| changes | `ChangesPanel.tsx` |
| files | `FilesPanel.tsx` |
| verify | `VerifyPanel.tsx` (offline bundle/receipt verification) |
| artifacts | `ArtifactsPanel.tsx` (+ `ArtifactPreview.tsx`) |
| browser | `BrowserProofPanel.tsx` |
| computer | computer-use proof panel |
| tests | `TestsPanel.tsx` |
| checkpoints | `CheckpointsPanel.tsx` |
| terminal | `workbench/TerminalPanel.tsx` |
| details | `DetailsPanel.tsx` (approval deep-link target) |
| git | `features/gitprs/GitPanel.tsx` |

The right side pane (`features/shell/SidePane.tsx`, tab set at line 104) hosts
these under three pane tabs: **Overview** (the inspector), **Issues**
(`sidePaneIssues`), and **File** (path-zoom file viewer/workbench).

**Settings** (`features/settings/`) — three groups and 17 sections; labels and
availability come from `settingsSectionMeta.ts` (single source of truth):

| Group | Sections (availability) |
|---|---|
| Agent | Instructions (available) · Skills (available) · Plugins (available) · Sessions (available) · Git & PRs (available) |
| Review | Repositories (available) · Agent config (available) |
| Organization | General (available) · Notifications (available) · Keyboard shortcuts (available) · Identity & access (available) · Policy (unavailable) · Members (unavailable) · Billing (unavailable) · Usage (available) · Activity (unavailable) · Audit log (unavailable) |

The rail marks every unavailable section with a `Not available yet` pill
(`SettingsDialog.tsx`, `SettingsDialog.module.css`): the pill is `aria-hidden`,
so the button's accessible name stays the plain section label, and the
placeholder page announces the status once opened
(`SettingsDialog.test.tsx`). Every placeholder reads the same way
(`UnavailableSection.tsx`): the status, `Missing` (what Settings cannot do yet)
and `Where to find it today` (the real in-app surface that already holds the
data — the Enterprise workspace for Policy, Members, Billing, Activity and
Audit log, General for local diagnostics), and it renders no button, input,
select or link, so nothing looks enabled when it is not.

Git & PRs is not a placeholder: it renders the Inspector's `GitPanel` for the
active Session's workspace over the local `git/status`, `git/branch/*`,
`git/pull-request/list` and `git/pull-request/files` RPCs. Three honest states
stand in for data it does not have: no Session open (the section says so and
renders no panel), a workspace with no GitHub origin remote (pull requests say
so and branches and changes still render), and a failed remote read (the
reason is named). `settingsSectionMeta.ts` marks it `available`, so the command
palette opens it instead of disabling it.

Settings has cross-section search and deep links (`settingsSearch.ts`,
`SettingsDialog.tsx`): `/` focuses search, `Ctrl/Cmd+,` opens/refocuses
Settings, every section/card exposes a copyable `#`-hash deep link, and legacy
ids `models` and `agent-presets` are normalized to `agent-config` and
`instructions` so old deep links still land. Identity & access is a backed page
(`features/identity/IdentitySection.tsx`): it reads account, workspace
membership and SSO state through the control-plane connection, says the
identity service is not configured when there is none, and its search row
describes that instead of calling it missing (`settingsSearch.ts`).

**Dialogs and overlays (all mounted from `App.tsx` unless noted):**

| Surface | Component | Notes |
|---|---|---|
| Command palette | `features/navigation/CommandPalette.tsx` | file + session search providers; settings rows from section metadata; opens with the first available option active and keeps one active while filtering (cmdk registration); a provider that throws synchronously goes through the same rejection path as an async failure (`CommandPalette.test.tsx`, `paletteProviders.test.ts`) |
| Approval card (in-thread) | `features/execution/ApprovalCard.tsx` | Allow once / Allow for Session (names its exact scope) / Deny; plan-gated calls deny-only until the plan is approved |
| Plan review | `features/plan/PlanReview.tsx` | approve-before-execute plans; `plan-review` screenshot scene |
| Trust folder | `features/thread/TrustFolderDialog.tsx` + inline trust notice | gates `agentExecutionEnabled` |
| Onboarding launchpad | `features/onboarding/OnboardingLaunchpad.tsx` | shown when no project is open |
| Onboarding checklist | `features/onboarding/OnboardingChecklist.tsx` | 3 live-state steps; `onboarding` screenshot scene |
| Telemetry consent | `features/telemetry/TelemetryConsentPrompt.tsx` | mounted at shell level in `desktopMain.tsx`; compact dialog with a pinned footer and the event list behind a disclosure |
| Voice input (dictation) settings | `features/settings/DictationSettingsCard.tsx` | Settings → General; enable, endpoint, model, language hint, API key env var, timeout, max recording, test microphone; writes the user-scoped `dictation` block through `settings/update`; the composer microphone appears after saving (`DictationSettingsCard.test.tsx`, `useDictation.test.ts`) |
| Full-access confirm | `features/settings/sections/PermissionCard.tsx` | "Use Full access by default?" acknowledgement before saving `full_access` |
| Handoff | `features/handoff/HandoffDialog.tsx` | send/receive/cloud panels; continues into a new Session |
| Rename session | `features/navigation/RenameThreadDialog.tsx` | |
| Workflow composer | `features/workflows/WorkflowComposer.tsx` | paper-mode sessions |
| Notification center + tray | `features/notifications/NotificationCenter.tsx`, `useDesktopTray` | approval/run deep links resolve to thread/item/inspector tab |
| Update notice, runtime notice, startup skeleton | `features/shell/*` | `RuntimeNotice`, `StartupSkeleton` |

**Keyboard and accessibility** — shell-level chords are dispatched by one
window listener in `app/useCommandKeybindings.ts`; the chord chart is the
keybindings registry in `app/settings/keybindings.ts` (with
`app/settings/chords.ts`), so a remap in Settings is honoured by the very next
press. `nav.command-palette` (Ctrl/Cmd+K) is owned by that dispatcher and
nowhere else — the sidebar does not listen for it (`useCommandKeybindings.ts`
header comment; `useCommandKeybindings.test.tsx`). The composer's slash menu is
keyboard-navigable (ArrowUp/ArrowDown selection, Enter accept, Escape
dismisses: `features/execution/Composer.tsx` key handling, covered in
`Composer.test.tsx`). Inspector tabs use roving tabindex (active tab
`tabIndex={0}`, others `-1`: `features/inspector/Inspector.tsx`, covered by
`features/inspector/InspectorKeyboard.test.tsx`). Toggling split/unified review
remounts the diff table, so `HunkReview.tsx` restores focus to the hunk that
had it (`data-hunk-key`), while a focused toggle keeps its own focus so repeated
activation still works (`HunkReview.test.tsx`, `ChangesPanel.test.tsx`).
Minimum interactive target size is a token: `--target-size-min: 24px` with
`min-width`/`min-height` applied to interactive controls in
`desktop/src/styles/tokens.css`. The
transcript-mode picker advertises the *effective* chord from the registry via
`effectiveKeybinding` (`features/execution/TranscriptModePicker.tsx`,
`TranscriptModePicker.test.tsx`: default chord, remapped chord, live remap
while mounted, translated label with the real chord). The same effective chord
is exposed as `aria-keyshortcuts` (ARIA syntax, `Meta` for the platform
modifier on macOS) on the bound triggers — sidebar open-project, new-Session,
palette and settings buttons, tab strip, pane controls, review toggle,
transcript picker and onboarding launchpad — and omitted when a command has no
valid binding (`DesktopSidebar.tsx`, `TabStrip.tsx`, `PaneControls.tsx`,
`ThreadHeader.tsx`, `TranscriptModePicker.tsx`, `OnboardingLaunchpad.tsx`;
covered by `ShellChrome.test.tsx`, `ThreadHeader.test.tsx`,
`OnboardingLaunchpad.test.tsx`, `DesktopSidebar.test.tsx`).
`app/keybindings.consistency.test.ts` pins the registries together: palette
`COMMANDS`, `KEYBINDING_COMMANDS` and the hand-wired trigger ids have no
orphan rows, no chord collision on either platform, and no unknown command id.

Desktop e2e journeys live in `desktop/src/e2e/` (`desktopJourneys.test.tsx`
with 27 named scenarios, plus `automationsWikiJourney`, `extensionsJourney`,
`lanesJourney`, `scopeIdentityJourney`, `telemetryJourney`).

**Display naming** — user-visible module names read `Dirgha <Module>`; a legacy
name survives in parentheses only where the CLI or package still uses it.
`Savvy` displays as `Dirgha Computer Use (Savvy)`
(`features/settings/SavvySettings.tsx`, `features/computer/ComputerUsePanel.tsx`)
and trace surfaces display `Dirgha Guard trace`
(`features/controlplane/TraceDrawer.tsx`, `features/inspector/VerifyPanel.tsx`).

**Localization** — English is the source of truth inline at each call site;
zh-CN (`app/i18n.zh-CN.ts`) is partial by design, and a missing key renders its
English defaultValue, never a key name. `app/i18n.test.ts` enforces the catalog
contract (no empty values, placeholders preserved, no zh-CN value identical to
English outside a documented allowlist) and a ratchet: 1100
known-untranslated keys as of 21 Dec 2026, a number that may only go down.
Palette chrome was translated in the same pass; the palette footer hints
(`↑↓ navigate` / `↵ select` / `esc close`) are still hard-coded in
`CommandPalette.tsx`, not catalog keys.

A web build of the same shell exists (`desktop/src/webMain.tsx`, `webShell.module.css`);
`SidePane` accepts an `openInNewWindowReason` for hosts that cannot open a
second window (web build).

### 1.2 Web console (control plane, `packages/control-plane/src/`)

The API surface is wired in `routes.ts`: **45 route registrars** across these
sections (section names are the `src/` slice directories):

health · observability · auth · auth OAuth · auth OIDC · auth SCIM · workspaces
(+ files + invites) · tokens · policies · approvals · traces · evidence · stack
health · scans · demo · contact · leads · local models · chat (+ chat stream) ·
artifacts · billing · settings · specs · github · agents · avatars (+ team,
memory, computer, relay, observability) · runners · state · automations · runs
(+ comments) · acp · mcp · pilot · pairing · push · shared-projects.

Static hosting (`static.ts`) serves a built `dirgha-web/dist` when
`STATIC_DIR` is set; client routes under `/app` and `/app/…`, plus shared run
records `/r/<token>`, fall back to the console shell `app/index.html`. The
console's own React screens are **not in this repository** (they build from
`dirgha-web`), so console screens cannot be inventoried from this worktree —
only the API sections above and the route contract are verifiable here.

Route coverage is guarded by `packages/control-plane/test/route-coverage.test.ts`
among ~50 test files (`settings.test.ts`, `runs.test.ts`, `runners.test.ts`,
`runner-crash-recovery.test.ts`, `scim-routes.test.ts`,
`tenant-isolation.test.ts`, `slo.test.ts`, `observability.test.ts`, …). The
observability slice (`packages/control-plane/src/observability/` — `slo.ts`,
`slo.json`, `metrics.ts`, `otel.ts`, `alerts.ts`, `routes.ts`) backs the
operator SLO/quota/spend endpoint documented in
`docs/operations/SLO.md`, including the `windowSeconds` semantics (the age of
the bounded retained observation window, not a fixed window).

### 1.3 Mobile (`mobile/src/`)

There is no screen router; the surface is a set of plain-DOM view builders
(320px-first, `styles.css`) driven by stores:

| View / screen | Source |
|---|---|
| Mobile shell + connection banner (offline/paused/live states) | `views.ts` (`renderMobileShell`, `renderConnectionBanner`) |
| Run list (queued/running/waiting_approval/succeeded/failed/cancelled, stream status, stale flag) | `views.ts` (`renderRunList`), store `runs.ts`, SSE client `sse.ts` |
| Diff review | `views.ts` (`renderDiffReview`) + `diff.ts` |
| Approval sheet | `approvals/sheet.ts` (`renderApprovalSheet`) — Approve/Deny with two-tap arm/confirm, expiry countdown, biometric-gated approve (`approvals/biometrics.ts`), offline queue (`approvals/outbox.ts`), `dirgha://` deep links (`approvals/deep-link.ts`) |
| Outbox conflict card | `outbox/conflict.ts` (`renderConflictCard`) |
| Voice dictation control | `voice/views.ts` (`renderDictationControl`) |
| QR pairing | `pairing/` (qr, scanner, protocol deep link, devices) |
| Push inbox + redacted payloads | `push/` (inbox, delivery, channels, redaction) |
| Attachments | `files/attachment.ts` |
| Share in/out | `share/` (`inbound.ts`, `share.ts`) |
| Privacy screen / WebView nav guard / cert pinning | `security/` (`privacy-screen.ts`, `webview-navigation.ts`, `cert-pinning.ts`) |

Automated evidence only: `mobile/src/__tests__/` (~30 files, including
`outbox-airplane-e2e.test.ts`, `masvs.test.ts`, `runs-diff-views.test.ts`,
`privacy-screen.test.ts`). **No rendered mobile screenshots exist.**

### 1.4 CLI (`bin/dirgha.mjs`, `src/cli/`)

Entry modes from `src/cli/help-text.ts` (the single source of `dirgha --help`):
interactive REPL · one-shot prompt · stdin `--print` · `--json` NDJSON ·
`run --output-format stream-json` (schema-validated JSONL).

The lazy verb manifest in `src/cli/subcommands/index.ts` holds **78 verbs**
(drift-guard test: `src/cli/subcommands/__tests__/lazy-manifest.test.ts`),
grouped by purpose as they appear in `--help`:

| Group | Verbs |
|---|---|
| Coding/agent | ask · chat · run · compact · undo · resume · hunks · scaffold · eval |
| Diagnostics/status | doctor · status · stats · audit · ping · support · modules · hardware · monitor |
| Auth/first run | login · logout · setup · update · telemetry · completion |
| Keys/identity | keys · identity · register |
| Workspace knowledge | init · memory · kb · wiki · knowledge · rules · skills · lsp |
| Security/policy | scan · policy · approvals · guard · receipt · evidence · verify · formal |
| Cost/ledger | cost · ledger · spend |
| Orchestration | agent · agents · orchestra & fleet & cluster (v1 dispatcher, `bin/dirgha.mjs`) · triage · stack · integrations · node · gpu · lab · science · teleop |
| Sessions/history | sessions · export-session · import-session · history · state |
| Surfaces | desktop · web · demo · savvy · plugin · mcp · computer · pr · release · browser-qa · digest · optimize · avatar · voice |

In-REPL slash commands: `src/cli/slash/manifest.ts` — **46 built-in commands**
(init, keys, models, help, clear, agent, agents, commands, login, setup, status,
memory, learn, curator, compact, cost, diff, usage, mode, exit, history, hunks,
resume, rewind, fork, clone, rename, review, sandbox, session, theme, fleet,
spawn, account, paste, provider, update, upgrade, config, connect, export, fs,
mcp, loop, voice, computer), lazy-loaded and registry-validated (evidence
`cli-09-slash-registry.json`).

### 1.5 TUI (`src/tui/`)

The ink app (`src/tui/ink/App.tsx`) composes these panels/components
(`src/tui/ink/components/`):

- Transcript and streaming: `VirtualTranscript`, `StreamingText`,
  `ThinkingBlock`, `ToolBox` / `ToolGroup` / `DenseToolMessage`, `DiffView`.
- Input and completion: `InputBox` (vim bindings), `SlashComplete`,
  `AtFileComplete`, `PasteCollapse`.
- Overlay channels (`use-overlays.ts`): **models** (`ModelPicker`,
  `ProviderPicker`, `OpenRouterCompanyPicker`, `ModelSwitchPrompt`), **help**
  (`HelpOverlay`), **theme** (`ThemePicker`), **sandbox** (`SandboxPicker`),
  plus `KeySetOverlay`.
- Execution state: `ApprovalPrompt`, `PromptQueueIndicator`, `TaskIndicator`,
  `GPUJobIndicator`, `SubagentDashboard` / `SubagentPanel`,
  `RecommendationCards`, `SpinnerGlyph`.
- Chrome: `StatusBar`, session tabs (`session-tabs.ts`), usage meter
  (`usage-meter.ts`), notifications + sound, `Logo`, turn footer.
- Accessibility/modes: `plain.ts` screen-reader mode (linear ASCII, no
  animations/alternate screen), theme catalogue + high-contrast and
  colorblind-safe themes, reduced-motion guard (`motion.ts`).

Evidence: `docs/validation/evidence/cli/cli-05-approval-frames.json` (approval
prompt frames), `cli-24-usage-meter.json`, `cli-15-theme-reload.json`,
`cli-06-permission-modes.json`.

### 1.6 MCP / native host / browser extension

- **MCP server**: `src/mcp/server.ts` exposes Dirgha tools over stdio
  (`dirgha mcp serve`); `tool-bridge.ts`, `loader.ts`, `mcp-config.ts`,
  `client.ts`, `savvy-mcp.ts` (opt-in, `dirgha savvy`, default OFF).
- **Native host (Rust)**: `crates/native-host/src/main.rs` —
  `dirgha-native-host` commands: `--mcp` (MCP stdio loop),
  `--native-messaging`, `audit`, `scan-repo`, `flywheel`, `benchmark`,
  `eval-robot`, `gateway-demo`, `gateway`, `sbom-vex`, `computer`, `cockpit`
  (loopback token via private file; non-loopback binds require an explicit
  token), `app`, `acceptance`, `live-llm`, `evidence`, `providers`,
  `--self-test`.
- **Firefox MV3 extension** (`extensions/firefox-mv3/`): `manifest.json`
  ("Dirgha v2 Sovereign Agentic Runtime & Lokahi Gate", id
  `dirgha-v2@dirgha.ai`), `content-agent-dom.js` (Agent-DOM), `background.js`
  (loads `lokahi_gate.wasm` in-browser; Native Messaging JSON-RPC to
  `ai.dirgha.native_host` — message types `DIRGHA_FETCH_VIA_SESSION`,
  `DIRGHA_WASM_RED_TEAM_50`, `DIRGHA_RPC`; S2 actions require a signed native
  approval or the gate denies with `RULE-18-S2-APPROVAL-REQUIRED`),
  `ai.dirgha.native_host.json` (binds to `target/release/dirgha-native-host.exe`).

---

## 2. Canonical flow matrix

Entry point → key states → evidence per surface. **V** = verified with a named
file/test/screenshot; **GAP** = no rendered or automated evidence found in this
worktree.

### (a) First run / onboarding

| Surface | Entry point | Key states | Evidence |
|---|---|---|---|
| Desktop | Launchpad (no project) → checklist dock | 3 live-state steps — provider-key, workspace, first-message; "Skip for now" persisted; progress survives restart | V: `OnboardingChecklist.test.tsx`, `desktopJourneys.test.tsx` scenarios "onboarding: …", screenshots `docs/validation/screenshots/desktop/320/onboarding.png`, `docs/validation/screenshots/desktop/768/onboarding.png`, `docs/validation/screenshots/desktop/1440/onboarding.png` |
| Desktop | Telemetry consent at shell start | ask once, persisted decision, preview before opt-in; compact dialog, pinned answers, event list behind a disclosure | V: `TelemetryConsentPrompt.test.tsx`, `telemetryJourney.test.tsx`, `desktop/scripts/telemetry-consent-dry-run.mjs` (Chromium dry run at 1440×900, 1152×720, 1024×640, 360×680, 360×560) |
| CLI | `dirgha setup` / first-run | wizard writes config; clean mode `--clean` ignores it | V: `src/cli/setup.ts`, `src/cli/first-run.ts` exist; no rendered evidence |
| TUI | First REPL start | KeySetOverlay / ProviderPicker overlay | Partial: `KeySetOverlay.tsx` exists; no first-run journey test found |
| Web console | — | account creation lives in auth routes (`auth/routes.ts`, `registerAuthRoutes`) | GAP (no console UI in repo) |
| Mobile | Pairing | QR pairing → pairing deep link | Partial: `pairing/*.test.ts`; no onboarding flow doc or screenshots |

### (b) Connect provider / BYOK

| Surface | Entry point | Key states | Evidence |
|---|---|---|---|
| Desktop | Settings → Review → Agent config | "Step 1 · Connect a provider" → template or custom provider → credential (write-only key or env var reference) → "Save and check" probe → connection status (Model verified / Catalog connected / Needs attention) | V: `ConnectionSettings.tsx`, `ConnectionProbe.test.tsx`, `ConnectionVerification.tsx` |
| Desktop (control plane scope) | Control plane → Connection | address + credential, signed-in state, live events | V: `ControlPlanePage.tsx` `ConnectionPanel` |
| CLI | `dirgha keys list/set/get/clear` · `dirgha login` | BYOK store `~/.dirgha/keys.json` | V: `src/cli/subcommands/keys.ts`, `help-text.ts` |
| TUI | `/provider`, `/keys`, model overlay | picker + key set overlay | Partial: components exist; no end-to-end test found |
| Web console | `POST /api/v1/tokens`, settings PATCH | server **rejects** credential-shaped settings — "BYOK keys are browser-only and are never stored" | V: `packages/control-plane/src/tokens/routes.ts`, `settings/routes.ts` `assertSafe`, `settings.test.ts` |
| Mobile | — | — | GAP: no provider/BYOK screen |

### (c) Open / trust workspace

| Surface | Entry point | Key states | Evidence |
|---|---|---|---|
| Desktop | Open project → trust prompt | `trustState` untrusted → `TrustFolderDialog` or inline "Trust folder" notice; agent execution stays disabled until trusted; folder-unavailable keeps the session readable | V: `TrustFolderDialog.tsx`, trust notice in `App.tsx`, `scopeIdentityJourney.test.tsx`, App tests ("requires acknowledgement…", "requires confirmation before enabling persistent Full access") |
| CLI | Run in a directory; `--sandbox off/auto/strict` | sandbox confines shell/git to cwd, fails closed where no OS sandbox; network opt-in/deny flags | V: `help-text.ts` options block |
| TUI | Same flags via REPL | `/sandbox` overlay | Partial: `SandboxPicker.tsx` exists |
| Web console | `registerWorkspaceRoutes` + files | workspace records, file routes | V: `packages/control-plane/test/workspaces.test.ts` |
| Mobile | Pairing to a desktop/server workspace | paired-device trust | Partial: `pairing/devices.ts` + tests; no trust-elevation UI |

### (d) New session + turn

| Surface | Entry point | Key states | Evidence |
|---|---|---|---|
| Desktop | New Session (sidebar/tab strip/palette) → Composer → send | queued → running → waiting_approval → finished; steer into running turn when advertised; interrupt; retry; draft survives remount; unreadable-session recovery | V: `desktopJourneys.test.tsx` chat scenarios; `Composer.test.tsx` |
| CLI | `dirgha ask/run/chat`, stdin `--print`, `--json` | headless turn, schema-validated output, stable exit codes, hard caps (`--max-turns/-tokens/-tool-calls/-cost-usd`) | V: `help-text.ts`; `src/cli/run-stream.ts` |
| TUI | REPL prompt | turn footer, prompt queue, steer | V: `prompt-queue.ts`, `steer.ts`, evidence JSONs |
| Web console | `registerChatRoutes` / `chat/stream` | streamed chat | V: `packages/control-plane/test/specs-chat.test.ts` (chat slice tested) |
| Mobile | Run list (read-only session view) | run status + diff review; no composer | GAP: no send-turn UI |

### (e) Approval / deny / always-allow

| Surface | Entry point | Key states | Evidence |
|---|---|---|---|
| Desktop | ApprovalCard in thread (deep-linked from notifications, Details tab) | Allow once → `approved_once`; Allow for Session → `approved_session` (card names the exact scope); Deny → `denied`; plan-gated calls accept deny only until the plan is approved; busy card cannot decide twice; resolved card shows outcome | V: `ApprovalCard.test.tsx`, 5 `desktopJourneys` approval scenarios |
| Desktop | Control plane page → Approvals tab / ApprovalDrawer | remote tool-call approvals with counts | V: `ApprovalsPanel.tsx`, `ApprovalDrawer.test.tsx` |
| CLI | `dirgha approvals list/show/request/approve/deny/cancel/verify` | one approval center, `--json` | V: `src/cli/subcommands/approvals.ts`, `help-text.ts` |
| TUI | ApprovalPrompt overlay | approve/deny frames | V: `ApprovalPrompt.tsx`, `cli-05-approval-frames.json` |
| Web console | `registerApprovalRoutes` | approval queue API | V: route present; UI GAP |
| Mobile | Push → approval sheet (deep link) | Approve (two-tap + biometric; unavailable biometrics allow deny only), Deny, expiry; offline decision queued in outbox | V: `approvals/sheet.test.ts`, `approvals/outbox.test.ts`, `approvals/decide.test.ts` |
| Browser extension | Lokahi gate on S2 actions | deny with `RULE-18-S2-APPROVAL-REQUIRED` unless signed native approval | V: `extensions/firefox-mv3/background.js` |

Note: the desktop "always allow" is **per-Session** (`approved_session`), not a
persistent cross-session rule. Persistent policy lives in control-plane policy
routes / Lokahi manifests instead.

### (f) Receipt / verify

| Surface | Entry point | Key states | Evidence |
|---|---|---|---|
| Desktop | Inspector → verify tab | paste bundle JSON + optional PEM key → "Verify bundle" → chain/signature verdicts, "Verify a tampered copy" demo | V: `VerifyPanel.tsx`, `VerifyPanel.test.tsx`, `useBundleVerifier.test.tsx` |
| Desktop | Evidence destination | open canonical evidence bundle, pin Ed25519 key, verify every receipt locally, export canonical JSON — works with no control-plane connection | V: `EvidencePage.tsx`/`.test.tsx`; screenshot scene `enterprise-evidence` |
| CLI | `dirgha receipt verify --in <file> [--key <pem>] [--trust-store <json>]` · `dirgha evidence` | offline verification of canonical receipts/ledgers | V: `src/cli/subcommands/receipt.ts`, `help-text.ts`; `packages/receipt-conformance/` |
| Native host | `dirgha-native-host evidence` | evidence export/verify | V: `crates/native-host/src/main.rs` |
| Web console | `registerEvidenceRoutes`, `registerTraceRoutes` | evidence + trace APIs; offline trace verification feeds the desktop verify tab | V: `packages/control-plane/test/traces*.test.ts`; console UI GAP |
| Mobile | evidence read | partial evidence read | Partial: `mobile/evidence/` per `docs/architecture/STACK-TAXONOMY.md`; no viewer evidence found in this worktree |

### (g) Settings sync (scopes)

| Surface | Entry point | Key states | Evidence |
|---|---|---|---|
| Desktop | Settings dialog "write changes to" scope | every section patch carries a `ConfigScope` (user vs project) with risk acknowledgement for dangerous defaults | V: `SettingsSectionProps.scope` in `settingsSections.tsx`; App tests for scope-gated Full access |
| Desktop | Scope selector (sidebar) | organization → workspace → project via control-plane scope client; resets on sign-out | V: `scopeClient.ts`, `scopeIdentityJourney.test.tsx` |
| Web console | `GET/PATCH /api/v1/settings` | validated patch (`validateSettingsPatch`), credentials refused server-side | V: `settings/routes.ts`, `packages/control-plane/test/settings.test.ts` |
| CLI | `dirgha config` / `--profile <name>` | local config file; profiles developer/safe-dev/team/enterprise/robotics | V: `src/cli/config.ts`, `help-text.ts` |
| Cross-device | — | no documented settings sync between machines/surfaces | GAP |

### (h) Automation / runner

| Surface | Entry point | Key states | Evidence |
|---|---|---|---|
| Desktop | Automations destination | create/edit automation (`AutomationEditorForm`), run, open resulting session | V: `AutomationsPage.test.tsx`, `automationsWikiJourney.test.tsx` ("creates and runs an automation") |
| Desktop | Control plane → Automations tab | workspace automations panel from control-plane contract | V: `WorkspaceAutomationsPanel.tsx` + tests |
| Web console | `registerAutomationRoutes`, `registerRunRoutes`, `registerRunnerRoutes` | automations, runs (+ comments), runner fleet (executors, SSH transport, sandbox, relay); durable runner lease expiry / crash recovery (expired lease reclaimed, persisted checkpoint resumed, completed step not re-run) | V: `packages/control-plane/test/runner-*.test.ts`, `runs.test.ts`, `automations` slice; crash recovery: `packages/control-plane/test/runner-crash-recovery.test.ts` (real `DurableRunner` against the real durable-run store, injected fake clock) |
| CLI | no dedicated automation verb | orchestration verbs only (`fleet`, `orchestra`, `cluster`) | GAP (verb parity) |
| TUI | — | — | GAP |
| Mobile | run list consumes run events | read-only view of automation runs | Partial: `runs.ts` + SSE tests; no automation-management UI |

### (i) Operator operations (backup / restore, SLO)

| Flow | Key states | Evidence |
|---|---|---|
| Backup and restore drill | take a backup, restore it into a clean target, start the stack, verify data + receipts; run quarterly and after every schema migration or key-custody change; backup/restore is a release gate for the single-writer SQLite design | V: `docs/operations/BACKUP-RESTORE-DRILL.md` (drill runbook; day-to-day procedure in `deploy/compose/BACKUP-RESTORE.md`, decision in `docs/adr/0001-single-writer-sqlite.md`) |
| SLO / quota / spend snapshot | `GET /api/v1/observability/slo` — public aggregate (SLO definitions, evaluations, alerts, process metrics) or workspace-scoped response (bounded per-workspace `workspaceMetrics`, quota, spend, targets) with session/API-token auth and viewer role; `windowSeconds` is the age of the bounded retained observation window | V: `docs/operations/SLO.md`, `packages/control-plane/src/observability/` (`slo.ts`, `slo.json`, `metrics.ts`, `otel.ts`, `alerts.ts`, `routes.ts`), `packages/control-plane/test/slo.test.ts`, `packages/control-plane/test/observability.test.ts`, `packages/control-plane/test/observability-workspace-metrics.test.ts` |

### Diagrams (the four most important flows)

**Desktop approval (allow once / allow for session / deny):**

```mermaid
sequenceDiagram
    participant U as User
    participant AC as ApprovalCard
    participant C as Controller
    participant RT as Runtime
    U->>AC: Turn requests a protected tool call
    AC->>U: Show "Allow … to continue?" with scope hint
    alt plan-gated call
        AC-->>U: Deny only until the plan is approved
    end
    U->>AC: Allow once
    AC->>C: respond(approvalId, approved_once)
    C->>RT: approval decision
    RT-->>AC: approved_once
    U->>AC: Allow for Session
    AC->>C: respond(approvalId, approved_session)
    Note over AC: Card names the exact scope it covers
    U->>AC: Deny
    AC->>C: respond(approvalId, denied)
    RT-->>AC: Turn stops / records denial
```

**Provider connect (Settings → Agent config):**

```mermaid
stateDiagram-v2
    [*] --> NoProvider: Settings > Agent config, "Step 1 · Connect a provider"
    NoProvider --> Editing: Pick template or "Add a custom provider"
    Editing --> Probing: Paste API key (write-only) or env var reference
    Probing --> Probing: "Save and check" probes the form as shown
    Probing --> Connected: Model verified / Catalog connected
    Probing --> NeedsAttention: Probe fails
    NeedsAttention --> Editing: Fix endpoint or credential
    Connected --> [*]
    note right of Probing
        Saved keys are private and never
        returned to the app UI
    end note
```

**Receipt / bundle verify (desktop verify tab and Evidence page):**

```mermaid
sequenceDiagram
    participant U as User
    participant VP as VerifyPanel / EvidencePage
    participant V as Offline verifier
    U->>VP: Open evidence bundle JSON
    U->>VP: Pin issuer Ed25519 public key (PEM)
    U->>VP: Verify bundle
    VP->>V: verify(bundle, key)
    alt untampered
        V-->>VP: "Chain and signature hold" + per-verdict counts
    else tampered copy
        V-->>VP: "This bundle does not verify" (chain broken / signature bad)
    end
    VP-->>U: Show verdicts; Export canonical JSON works offline
```

**Onboarding (first run):**

```mermaid
stateDiagram-v2
    [*] --> Launchpad: no project open
    Launchpad --> Checklist: live-state steps "0 of 3"
    state Checklist {
        [*] --> ProviderKey
        ProviderKey --> Workspace
        Workspace --> FirstMessage
    }
    Workspace --> Settings: opens Settings > Agent config
    Workspace --> OpenProject: folder picker
    FirstMessage --> Thread: composer focus / new Session
    Checklist --> Thread: all steps done
    Checklist --> Dismissed: "Skip for now" (persisted)
    Dismissed --> [*]
    Thread --> [*]
```

---

## 3. Honest gaps

Flows or screens that exist on only some surfaces, or that have no rendered or
automated evidence, with file-level next steps:

1. **Web console UI is not in this repository.** `packages/control-plane`
   serves the API and hosts a built `dirgha-web/dist` (`static.ts`), but the
   console screens (`/app`, `/r/<token>`) come from the separate `dirgha-web`
   project and cannot be inventoried or screenshotted from here.
   *Next step:* capture a rendered console matrix in the `dirgha-web` repo, or
   vendor its route list here behind an explicit note.
2. **Mobile has no rendered evidence at all.** Every mobile claim rests on unit
   tests in `mobile/src/__tests__/`; `docs/mobile/network-sse-resilience.md`
   states explicitly that it ships views and a stylesheet, not screenshots.
   Web/mobile parity with the desktop flows is unverified.
   *Next step:* a headless WebView screenshot pass for `renderMobileShell`,
   `renderRunList`, `renderDiffReview`, `renderApprovalSheet` (same pattern as
   `desktop/scripts/desktop-screenshots.mjs`), stored under a new
   `docs/validation/screenshots/mobile/` directory (does not exist yet) with an
   `INDEX.md`.
3. **Mobile send-turn and provider/BYOK flows do not exist.** Mobile can view
   runs, diffs and approvals but cannot start a session, send a turn or connect
   a provider. Decide whether that is out of scope and record it in
   `docs/architecture/STACK-TAXONOMY.md` (which already marks receipt-verify
   for mobile as "Partial").
4. **Cross-device settings sync is a gap.** Desktop settings writes carry a
   `ConfigScope` (user/project) and the sidebar scope selector reads the
   control plane, but no flow syncs settings across machines or surfaces.
   *Next step:* either document scope semantics as machine-local in
   `docs/desktop/AGENTS.md` or add a control-plane-backed sync slice
   (`packages/control-plane/src/settings/`) with tests.
5. **Automation/runner has no CLI or TUI entry.** Automations are creatable on
   Desktop and backed by control-plane automations/runs/runners routes, but
   `src/cli/subcommands/` has no automation verb and the TUI has no panel.
   *Next step:* add `dirgha automations <list|create|run>` following the lazy
   manifest pattern in `src/cli/subcommands/index.ts` (with its drift-guard
   test), and note it in the CLI help text.
6. **Enterprise settings sections are honest placeholders.** Policy, Members,
   Billing, Activity, Audit log in Settings render the
   unavailable page, now tagged in the rail and cross-linked to where the data
   lives today (the Enterprise workspace); the real enterprise tables are in the Enterprise destination
   (`EnterpriseSurfacesPage.tsx`). The placeholder itself remains: none of
   these can be managed from Desktop Settings.
   *Next step:* replace a placeholder with a real section only when the
   control-plane route it needs exists.
7. **Resolved — narrow-width Settings rail squeeze and inspector tab overflow.**
   - *320px Settings rail squeeze (S7-6) — resolved.* Below ~560px the dialog
     body stacks and the fixed 200px rail becomes a horizontal strip above the
     content, so the content column is no longer squeezed at the 320px floor
     (`desktop/src/features/settings/SettingsDialog.module.css`,
     `@media (max-width: 560px)` block / `.rail`).
   - *Inspector tab overflow (S7-7) — resolved.* The eleven-tab strip is a
     horizontal scroller with a thin scrollbar and edge fade, and the selected
     tab is scrolled into view on every change, including deep-linked tabs
     chosen from outside the strip
     (`desktop/src/features/inspector/Inspector.module.css` `.tabs`,
     `desktop/src/features/inspector/Inspector.tsx` `scrollIntoView` effect).
   The screenshots in `docs/desktop/VISUAL-EVIDENCE.md` and
   `desktop/evidence/responsive-matrix/INDEX.md` predate these fixes; re-capture
   if fresh visual evidence of the resolved states is required.
8. **TUI and CLI flows lack journey tests.** CLI verbs and TUI components have
   frame/registry evidence JSONs (`docs/validation/evidence/cli/`) but no
   end-to-end journey equivalent to `desktop/src/e2e/desktopJourneys.test.tsx`
   for first-run, keys, or receipt verify.
   *Next step:* add journey tests beside `src/cli/__tests__/` and
   `src/tui/__tests__/` mirroring the desktop scenario names.
9. **Browser extension has no rendered evidence.** `extensions/firefox-mv3/`
   gate behaviour is code-reviewed only; there is no automated test or
   screenshot of the Agent-DOM/Lokahi gate in a real browser.
   *Next step:* a Playwright-driven load of the unpacked extension with a
   fixture page capturing gate deny/allow frames.
10. **Resolved — TUI HelpOverlay shortcut list synced.** `KEYBOARD_SHORTCUTS`
    in `src/tui/ink/components/HelpOverlay.tsx` is the exported shortcut list,
    kept in sync with the `useInput` handlers in `App.tsx`, `InputBox.tsx`,
    `use-transcript-scroll.ts`, `ApprovalPrompt.tsx`, `ModelSwitchPrompt.tsx`
    and the overlay pickers, and asserted by
    `src/tui/__tests__/help-overlay.test.tsx`. The CLI/TUI journey-test gap
    (item 8) remains open.
11. **zh-CN localization is partial.** `desktop/src/app/i18n.test.ts` ratchets
    1100 known-untranslated keys (21 Dec 2026) and the palette footer hints are
    hard-coded rather than catalog keys. Untranslated keys fall back to their
    English defaultValue, so nothing renders blank, but a zh-CN reader sees
    mixed languages.
    *Next step:* translate a surface batch, run `desktop/src/app/i18n.test.ts`
    where the desktop suite runs, then lower `KNOWN_UNTRANSLATED_KEYS`; move the
    footer hints into the catalog.
