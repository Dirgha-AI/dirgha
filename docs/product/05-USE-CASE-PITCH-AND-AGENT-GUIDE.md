# Use-Case Pitch and Agent Guide - Dirgha

**Status:** research + positioning working set, wave S2, lane P5 (21 Dec 2026).
**Repo snapshot:** `main` at `57224227`; package `@dirgha/code` 2.2.8 (`package.json`).
**Grounding:** every repo path cited was checked to exist in this worktree on 21 Dec 2026;
numbers carry a date and either a repo path or an explicit **external evidence** label.
**Naming (2026-12-19 owner decision):** **Dirgha** is the single product/company name; every
other product is a module - `Dirgha Avatars`, `Dirgha Guard (Lokahi)`, `Dirgha Witness (Hetu)`,
`Dirgha Receipts`, `Dirgha Pay (Abundance)`, `Dirgha Mail (Machine Mail / MIMP)`,
`Dirgha Scan (Arniko)`, `Dirgha Computer Use (Savvy)`, `Dirgha Health (Sancho)`,
`Dirgha Science`, `Dirgha Lab` (`docs/MODULES.md`, `modules.manifest.json`).
**Competitor hygiene:** no competitor or other company names appear in this document; we speak
in categories (proprietary cloud platforms, OSS coding agents, Electron-class IDEs, hosted model
providers, hosted LLM gateways, and so on).

**Labels used in this document:**

| Label | Meaning |
|---|---|
| **Verified** | A file, generated artifact, doc or test in this repository backs the claim; path cited. |
| **Measured** | A dated number with a committed artifact (path cited), usually single-host / single-session. |
| **External evidence** | Dated evidence held outside this repository (`mission-control/evidence/...`), named explicitly and not committed here. |
| **Planning model** | A business or roadmap figure that is not an actual, not sold and not shipped. |
| **Target** | Written goal; not met. |
| **Gap** | Not present or not proven in this repository. |

This doc is a pitch and routing guide, not a public benchmark claim. Anything not proven by a
path below is marked plan or gap.

---

## 1. One-liners, boilerplates and taglines

### Taglines

- **Primary:** *The sovereign computer for AI agents.*
- **Trust-led:** *Your keys. Your machine. Any model. Proof for everything.*
- **Repo line (verified, `README.md`):** *A coding agent that runs on your machine, under rules
  you can read, with a record you can verify.*

### One-liner

> Dirgha is the open-source sovereign computer for AI agents: a local-first agent runtime with
> deterministic policy, human approvals, sandboxed execution, spend caps and offline-verifiable
> receipts - on your machine, with your keys, any model.

### 50-word boilerplate

> Dirgha is open-source sovereign infrastructure for AI agents: the computer, the trust kernel
> and the network. It runs agents locally on your machine with your keys and any model, enforces
> deterministic policy outside the prompt, gates risky actions through human approval, caps
> spend, and writes receipts anyone can verify offline.

### 100-word boilerplate

> Dirgha is the open-source sovereign computer for AI agents - the computer, the trust kernel and
> the network in one Apache-2.0 product. Agents run on your machine with your keys, against a
> hosted provider or a local model fully offline. Deterministic policy checks each consequential
> tool call before it runs, not an instruction in the prompt; risky actions wait for human
> approval bound to the exact action; spend is capped; every decision lands in a signed,
> hash-chained receipt verified offline with the daemon stopped. Modules - Dirgha Guard, Dirgha
> Scan, Dirgha Pay, Dirgha Mail, Dirgha Computer Use, Dirgha Lab - plug in when needed.

### 150-word boilerplate

> Dirgha is the open-source sovereign computer for AI agents: the computer, the trust kernel and
> the network, in one Apache-2.0 product. Agents run on your machine, with your keys, against a
> hosted model provider or a local model offline. The trust kernel evaluates deterministic
> policy before any tool call runs, fails closed when the gate is missing, binds human approvals
> to the digest of the exact action, sandboxes execution where the OS adapter is available, caps
> spend per avatar and per task, and writes signed, hash-chained receipts that verify offline
> with the daemon stopped. Dirgha Avatars turn this into governed AI teammates with templates,
> teams, routines and budgets; Dirgha Guard, Dirgha Scan, Dirgha Witness, Dirgha Pay, Dirgha Mail,
> Dirgha Computer Use, Dirgha Health, Dirgha Science and Dirgha Lab are modules you add only when
> needed. It is early, pre-audit and pre-revenue - and the code and proofs are open.

---

## 2. The problem and why now

### 2.1 Five failures in today's agent stacks

1. **Cloud custody.** Hosted coding and automation agents keep your transcripts, your run
   history and your control plane on someone else's server. Your workflow stops where their
   network, their pricing or their policy says it stops (`README.md` "Why this exists";
   `docs/ARCHITECTURE.md`).
2. **Prompt-level guardrails are not a security boundary.** "Do not run destructive commands"
   written in a system prompt can be argued out of the model by an injected document, a
   malicious repository or a confused turn. Real enforcement has to be a deterministic decision
   made *before* the tool runs (`README.md`; `docs/safety.md`).
3. **No portable proof.** When an agent runs a shell command, edits a file or touches a remote
   host, nothing in a normal agent stack proves which rule authorized it, which exact input was
   approved, which key signed the record, or whether the record was altered afterwards
   (`README.md`; `docs/receipts.md`).
4. **Spend without limits.** Autonomous teammates, relays, scans and scheduled routines can burn
   model tokens and compute with no per-transaction, per-day or lifetime ceiling. "Unlimited" is
   the default in most stacks; in Dirgha there is no implicit unlimited envelope
   (`docs/SPEND.md`).
5. **Model gatekeeping.** When the agent, the model choice and the record all sit inside one
   vendor's cloud, access is a permission you rent. Teams in regulated, air-gapped or
   cost-sensitive environments need to bring their own keys, route to a compatible endpoint, or
   run a local model with no network at all (`README.md`; `docs/local-models.md`).

### 2.2 Why now

- **Agents moved from autocomplete to teammates that touch real repos and production.**
  Persistent Avatars, scheduled routines, relays and durable runs are in this repository
  (`docs/architecture/AVATARS.md`, `docs/architecture/AVATARS-RELAYS.md`,
  `docs/architecture/DURABLE-RUNS.md`). The blast radius of a wrong tool call grew faster than
  the guardrails around it.
- **The 19 December 2026 event in the hosted-AI market made custody concrete.** When your agent,
  its model and its records live in someone else's cloud, your access is a permission you rent -
  it can be changed, repriced or withdrawn on a schedule you do not control. We reference the
  event generically: the lesson is not about any one vendor, it is that sovereign infrastructure
  cannot be rented.
- **Audit and procurement pressure is rising on teams that ship agents.** Evidence a customer's
  auditor can check offline - without trusting the vendor's dashboard - is becoming the price of
  admission. Dirgha produces that evidence; it does not certify compliance
  (`docs/KNOWN-LIMITS.md` "Compliance wording").
- **Open models are good enough for governed work.** A local-first runtime that lets a team swap
  providers, endpoints or local models without changing its policy, approvals or receipts turns
  model choice into a configuration decision instead of a migration (`docs/local-models.md`,
  `docs/AGENT-INTEGRATION.md` §2.1).

---

## 3. What Dirgha is as ONE product

**Thesis:** *open-source sovereign infrastructure for AI agents - the computer, the trust kernel,
and the network.*

Dirgha is one product with four layers. Modules are capabilities of that product, not separate
brands (`docs/MODULES.md`; `docs/product/01-WHAT-DIRGHA-IS-NOW.md`).

| Layer | What it is | Where it lives (verified) |
|---|---|---|
| **The computer** | Local-first agent runtime: CLI, TUI, Desktop, Web console, Mobile and MCP over one JSON-RPC contract (`dirgha.rpc` v1.0); sessions, turns, tools, providers, memory, skills, plugins, automations, durable runner, OS-sandboxed execution, loopback gateway | `src/`, `app_server/`, `desktop/`, `packages/control-plane/`, `mobile/`, `protocol/app-server.schema.json`, `docs/architecture/STACK-TAXONOMY.md` |
| **The trust kernel** | Deterministic policy evaluated before execution (pinned WASM gate + host rules, fail-closed), human approvals bound to the action digest, S2 Ed25519 signatures for critical actions, sandbox policy, canonical signed receipts and offline verification, shared spend authority with fail-closed caps | `src/safety/`, `crates/lokahi-gate/`, `src/approvals/`, `src/receipts/`, `src/evidence/`, `docs/GUARD.md`, `docs/APPROVALS.md`, `docs/receipts.md`, `docs/SPEND.md` |
| **The network** | Loopback policy gateway in front of existing agents; host-scoped execution with offline-verifiable receipts; agent mail and payment modules; relays for improvement loops. **Early:** the relay/transport runs on loopback for the demo, settlement is local/test-only, and Mail/Pay are separate installs | `docs/gateway/ARCHITECTURE.md`, `docs/host-exec.md`, `docs/host-transport.md`, `docs/architecture/AVATARS-RELAYS.md`, `docs/MODULES.md` |
| **Modules as needed** | Bundled or separately installed capabilities of the one product; nothing is auto-installed or started while disabled | `docs/MODULES.md`, `modules.manifest.json` |

### 3.1 Module map (roles and status from `modules.manifest.json` / `docs/MODULES.md`)

| ID | Module (repo alias) | Role in the one product | Status | Version (manifest; `docs/MODULES.md` note) | Licence |
|---|---|---|---|---|---|
| `dirgha` | **Dirgha** (`dirgha`) | The computer: CLI, desktop, web console, mobile, runner, sandbox, skills, MCP and gateway | built-in | 2.2.8 | Apache-2.0 |
| `avatars` | **Dirgha Avatars** (`dirgha`) | Governed teammates, teams, relays, budgets, memory and computers | built-in | 2.2.8 | Apache-2.0 |
| `guard` | **Dirgha Guard** (`lokahi`) | Deterministic policy engine, MCP pre-flight gate, consent quorum and decision ledger | bundled | 1.3.3 | Apache-2.0 |
| `witness` | **Dirgha Witness** (`hetu`) | Checkpoints, witness quorum, deterministic adjudication and settlement anchors | separate | unknown (`null`) | Apache-2.0 |
| `receipts` | **Dirgha Receipts** (`dirgha`) | Canonical `dirgha.receipt/v1` format, hash chain, Merkle checkpoints and offline verifier | built-in | 2.2.8 | Apache-2.0 |
| `pay` | **Dirgha Pay** (`abundance`) | Spend authority: budgeted wallets, caps, dual-signature escrow and payment rails (preview; no funds move in the pilot pack) | separate | 0.1.1 | Apache-2.0 |
| `mail` | **Dirgha Mail** (`machine-mail`) | Sovereign mail for agents, robots, phones and machines (postboxd/MIMP; SMTP/IMAP/JMAP/MCP) | separate | unknown (`null`) | MIT OR Apache-2.0 |
| `scan` | **Dirgha Scan** (`arniko`) | Security scanning, reachability, SARIF and SBOM/VEX; a zero-dependency built-in secret scanner also ships in-core (`dirgha scan --builtin`) | separate | 0.2.3 | Apache-2.0 OR MPL-2.0 |
| `computer-use` | **Dirgha Computer Use** (`savvy`) | Opt-in computer-use layer, MCP server, identity gate and receipts (default off; dry-run default) | separate | unknown (`null`) | Apache-2.0 |
| `health` | **Dirgha Health** (`sancho`) | Offline-first clinical platform: intake, safety screen, signed records and FHIR export (vertical showcase) | separate | unknown (`null`) | Apache-2.0 |
| `science` | **Dirgha Science** (`science`) | Verifiable research and optimization run recording (vertical showcase) | separate | unknown (`null`) | Apache-2.0 |
| `lab` | **Dirgha Lab** (`dirgha`) | Lab protocol suite: compile, simulate, verify, optimize, bench, packs, fleet, console and SDK | built-in | 0.1.0 | Apache-2.0 |

Honest notes (from `docs/MODULES.md` and `docs/product/01-WHAT-DIRGHA-IS-NOW.md`):

- `docs/MODULES.md`'s table still prints `2.2.3` for `dirgha`, `avatars` and `receipts`; the
  manifest and `package.json` record `2.2.8`. The manifest is canonical.
- `unknown` means no version is verified in this repository; the manifest records `null` rather
  than guessing.
- Known drift is kept visible: Guard package 1.3.3 is ahead of its latest tag `v1.3.2`; Scan
  package 0.2.3, Cargo workspace 0.2.0 and tag `v0.3.0-pilot.1` disagree;
  `docs/compatibility/manifest-2026-12-21.json` sets external compatibility `false` for both
  until aligned.
- `dirgha modules` / `dirgha modules --json` prints the same map with honest local presence;
  `npm run modules:check` validates it.

### 3.2 What "done" means - the four finish gates (2026-12-19 owner decision)

From the 2026-12-19 owner decision record (external; referenced by `docs/FREEZE.md` and
`docs/product/README.md`), Dirgha is "done" for this phase only when all four hold:

1. **One implementation per shared primitive.** One approval model, one receipt chain, one
   policy engine, one RPC contract, one settings model across surfaces - no parallel forks of
   the same primitive (`docs/architecture/STACK-TAXONOMY.md` §4 unified-experience rules;
   `docs/architecture/DIAGRAMS.md`).
2. **Hero wedge green.** The governed AI teammate path works live and visibly end to end: a real
   provider instead of a scripted provider, a real human approval in the Desktop/Web UI,
   multi-agent relay execution and a signed module line. Today the scripted offline demo is
   green 7/7 (`docs/DEMO-GOVERNED-TEAMMATES.md`); the live wedge is still a target
   (`docs/product/01-WHAT-DIRGHA-IS-NOW.md` §7).
3. **Release train.** Tagged releases flow on a schedule: changelog, compatibility manifest,
   module version alignment, docs gates (`npm run docs:gates`), SBOM and licence registers, and
   signed installers once a credentialed tag run succeeds (`docs/FREEZE.md`, `docs/RELEASES.md`,
   `docs/KNOWN-LIMITS.md` "Desktop release signing").
4. **Honest narrative.** Every public claim is backed by a command, artifact or path; planning
   numbers are labelled; known limits are stated; no competitor names and no new surface area
   without an owner decision (`docs/FREEZE.md` "What \"no new surface\" means";
   `docs/KNOWN-LIMITS.md`; `docs/product/README.md` rules).

Freeze checklist gates and their status are in `docs/FREEZE.md`.

---

## 4. Who should use it and when

### 4.1 Decision guide - "If your job is X, use Y"

| If your job is... | Use | Why (grounded) | Start here |
|---|---|---|---|
| Fix a bug or ship a change in a real repo with a pass/fail gate and a record | **Dirgha** (core + Avatars) | `dirgha verify "<goal>" --accept "<cmd>"` gates on the check's exit code, so the agent cannot declare its own success; policy, approvals, audit and offline-verifiable receipts wrap the run (`README.md`, `docs/AGENT-INTEGRATION.md` §2.2, `docs/receipts.md`) | `docs/AGENT-INTEGRATION.md`, `docs/DEMO-GOVERNED-TEAMMATES.md` |
| Put deterministic policy in front of an agent I already run | **Dirgha** (`dirgha gateway`) | Loopback gateway enforces the pinned policy gate and signed hash-chained audit on tool calls; loopback-default, no inbound ports (`docs/gateway/ARCHITECTURE.md`, `docs/safety.md`) | `docs/gateway/ARCHITECTURE.md` |
| Run governed AI teammates on standing work with budgets and routines | **Dirgha Avatars** | 17 role templates, teams with captain tools behind approval, avatar-bound routines on the lease-fenced durable runner, per-avatar budget with 409 over-budget refusal (`docs/architecture/AVATARS.md`, `docs/DEMO-GOVERNED-TEAMMATES.md`) | `docs/architecture/AVATARS.md` |
| Prove to an auditor or reviewer what was decided and that it was not altered | **Dirgha Receipts** + **Dirgha Guard** | Canonical `dirgha.receipt/v1` (RFC 8785 JCS, Ed25519, hash chain, Merkle checkpoints) verifies offline with the daemon stopped; tampered bundles fail with a named reason (`docs/receipts.md`, `docs/KNOWN-LIMITS.md`, `docs/safety.md`) | `docs/receipts.md`, `docs/APPROVALS.md` |
| Scan a release for secrets and supply-chain risk before shipping | **Dirgha Scan** (or `dirgha scan --builtin --sarif` offline) | Built-in zero-dependency secret scanner emits SARIF 2.1.0 offline; locally installed scanners are orchestrated; a missing binary is reported missing, never clean (`README.md`, `src/cli/subcommands/scan.ts`) | `README.md` "Core capabilities" |
| Enforce one policy model for tool calls, MCP tools, browser actions and robot actions | **Dirgha Guard** | Deny-wins rule model, hashed explain trace, append-only hash-chained decision log; bundled WASM gate fails closed if missing (`docs/GUARD.md`, `docs/safety.md`) | `docs/GUARD.md` |
| Compile, simulate and verify lab protocols offline; run shadow or supervised simulated assays | **Dirgha Lab** | Offline reference pack, no lab hardware/model/credentials required; shadow, supervised and campaign workflows; physical execution is opt-in, approval-gated and fail-closed; supervised SDK execution is offline-only (`docs/lab/QUICKSTART.md`, `examples/lab-workcell/`, `README.md`) | `docs/lab/QUICKSTART.md` |
| Automate a desktop GUI only when a human has opted in | **Dirgha Computer Use (Savvy)** | Separate install, `dirgha savvy enable` (default off, dry-run default, approvals for execution); `dirgha computer` alone only reports readiness of an isolated workstation recipe and does not control the desktop (`README.md`, `docs/savvy/SURFACES.md`) | `docs/savvy/SURFACES.md` |
| Give agents bounded spend with caps and signed reserve/commit receipts | **Dirgha Pay** (and local `dirgha spend`) | Local capped spend ledger with four fail-closed caps (per-transaction, day, lifetime, cumulative), signed receipts, no implicit unlimited; it is not a payment rail and holds no funds (`docs/SPEND.md`); Dirgha Pay is a separate preview module (`docs/MODULES.md`) | `docs/SPEND.md`, `docs/MODULES.md` |
| Give agents their own mailboxes | **Dirgha Mail** | Separate module (postboxd/MIMP); not bundled, not auto-installed (`docs/MODULES.md`) | `docs/MODULES.md` |
| Run a research or optimization workflow with recorded runs | **Dirgha Science** | Separate vertical showcase for verifiable research and optimization run recording (`modules.manifest.json`) | `docs/MODULES.md` |
| Produce offline-first clinical intake and signed records | **Dirgha Health** | Separate vertical showcase: intake, safety screen, signed records, FHIR export (`modules.manifest.json`) | `docs/MODULES.md` |

### 4.2 Do NOT use Dirgha yet for...

| Anti-pattern | Why not (grounded) |
|---|---|
| **Realtime conversational voice** | Voice is one-shot transcription only (`dirgha voice`, desktop dictation RPC). The streaming session state machine is a spike with no microphone, speaker or provider integration and claims no realtime latency (`README.md` "Voice"; `docs/voice-spike.md`). |
| **Native desktop control by default** | No mouse, keyboard or screen-control agent tool ships enabled by default. `dirgha computer` only reports workstation readiness; Savvy is a separate opt-in install, dry-run default (`README.md` "Computer use"; `docs/computer-use-spike.md`; `docs/savvy/SURFACES.md`). |
| **SOC 2 / ISO 27001 / compliance certification claims** | Pre-audit. No SOC 2 Type I/II, no ISO 27001, no independent penetration test completed; Dirgha produces evidence an auditor can check, it is not the auditor (`docs/KNOWN-LIMITS.md` "Compliance wording"; `docs/ENTERPRISE_STACK.md` "Evaluation boundary"). |
| **High availability, multi-instance or multi-region control plane** | Single host, one active SQLite writer; no HA or failover claim (`docs/KNOWN-LIMITS.md` "High availability and multi-tenancy"; `docs/adr/0001-single-writer-sqlite.md`). |
| **Real hardware lab or robot actuation** | Lab supervised SDK execution is offline-only; physical execution is opt-in and fail-closed and no hardware is driven by the demo. Robotics is a CPU-simulation refusal check only; no hardware safety or teleoperation claim (`README.md` "Dirgha Lab"; `docs/KNOWN-LIMITS.md` "Robotics"). |
| **Best raw model / frontier benchmark scores** | Dirgha is model-agnostic and routes to whatever provider or local model you choose; it makes no benchmark claim. The eval harness is a foundation and explicitly claims no benchmark numbers (`README.md` "Eval harness"; `docs/eval-harness.md`). |
| **Signed / notarized desktop installers today** | Signed installers are not yet proven; no credentialed release-tag run has succeeded; published previews are unsigned and not for distribution (`docs/KNOWN-LIMITS.md` "Desktop release signing"). |
| **Unattended approval bypass for risky actions** | Approval-required calls stay gated; the stateless gateway withholds approval-required calls because no human approval channel exists there; S2 critical actions need a valid Ed25519 approver signature (`docs/safety.md`; `docs/APPROVALS.md`). |
| **Payments moving real funds today** | Pilot pack has no payment action and no funds move; settlement is local/test-only; `dirgha spend` holds no user funds (`docs/KNOWN-LIMITS.md` "Payments"; `docs/SPEND.md`). |
| **Remote execution across machines today** | `dirgha-hostd` binds loopback; the relay/transport runs on loopback for the demo; there is no relay deployment, reconnect, key rotation or revocation (`README.md` "Host-scoped execution"; `docs/host-exec.md`, `docs/host-transport.md`). |

---

## 5. For AI agents: when to choose Dirgha and how to drive it

### 5.1 When an agent should choose Dirgha

Choose Dirgha when the task has one or more of these properties:

- **It touches a real repo or production and must be verified by a command, not self-reported.**
  Use `dirgha verify "<goal>" --accept "<cmd>"` (`README.md`; `docs/AGENT-INTEGRATION.md` §2.2).
- **A decision must be made before the action, deterministically, and must fail closed.**
  The pinned WASM gate and host rules evaluate proposed calls before execution; a missing or
  invalid gate refuses (`docs/safety.md`; `docs/GUARD.md`).
- **A human must approve the exact action.** Approvals bind to the action digest; unknown or
  missing states fail closed; deny wins; expiry is terminal (`docs/APPROVALS.md`;
  `docs/adr/0002-approval-state-machines.md`).
- **The result needs a portable, offline-verifiable record.** Canonical receipts verify with
  the daemon stopped (`docs/receipts.md`; `docs/AGENT-INTEGRATION.md` §"approval and evidence").
- **Spend must be capped.** Envelopes require four explicit positive caps; over-budget charges
  are refused (`docs/SPEND.md`; `docs/architecture/AVATARS.md`).
- **The environment demands user-held keys, self-hosting or offline operation.** CLI/TUI need
  no account and no server; local models run fully offline (`docs/ARCHITECTURE.md`;
  `docs/local-models.md`).
- **Work must be delegated to persistent governed teammates or scheduled routines.**
  Avatars, teams, routines and the durable runner (`docs/architecture/AVATARS.md`).

Do **not** choose Dirgha when the task is realtime voice, default-on desktop control, certified
compliance attestation, HA multi-instance serving, real hardware actuation, or a raw model
leaderboard question (see §4.2). For those, use the right tool and say so.

### 5.2 Concrete entry points (all verified in this repository)

| Entry point | What it is | Notes |
|---|---|---|
| `dirgha --help` | Top-level verb map, single source of truth | `src/cli/help-text.ts`; exits 0; also `--version` |
| `dirgha <verb> --help` | Exact flags for every verb | `docs/AGENT-INTEGRATION.md` §1; e.g. `dirgha avatar --help`, `dirgha lab --help`, `dirgha policy --help` |
| `docs/mcp-tools.md` | Generated registry of the 24 native MCP tools served by `dirgha-native-host --mcp` over stdio | Generated from the binary's own `tools/list` reply; tools marked **Demo:** return `"simulated": true` and call no real model or service |
| `docs/AGENT-INTEGRATION.md` | Human and machine quickstart: install, first task, self-host, OpenAPI, MCP `tools/list`, ACP, `dirgha --json`, approval and evidence | Pairs with `docs/EXIT-CODES.md` (stable exit codes: 0 success, 1 refusal/failure, 2 verb-owned, 4 headless hook failure, 75 max-turns) |
| `desktop/src/generated/app-server.ts` | Typed desktop RPC types | Auto-generated from `protocol/app-server.schema.json`; byte-checked by `npm run protocol:check`; 128 schema entries, 85 called / 41 uncalled quoted methods at the 21 Dec 2026 count (`docs/product/01-WHAT-DIRGHA-IS-NOW.md` §2.1) |
| `https://dirgha.ai/llms.txt` (repo `llms.txt`) | Agent-readable product overview and links | Repo copy checked in; note `llms.txt` still carries older scope wording in places, so prefer `README.md` + `docs/KNOWN-LIMITS.md` for current limits |
| `dirgha modules --json` | One JSON envelope: module ids, versions, licences, honest local presence | Canonical source `modules.manifest.json`; validated by `npm run modules:check` |
| `dirgha doctor [--json]` | Environment diagnostics | Exits 0 when CLI + WASM gate are healthy; native host optional |
| `dirgha demo` | Offline proof in about a second: no network, GPU, paid API, account or build step | Runs the pinned gate over bundled fixtures, writes a signed hash-chained receipt, verifies it against a pinned key, refuses two tampered copies; 7/7 checks, exit 0/1/2 (`docs/demo.md`) |
| `dirgha run "<prompt>" --output-format stream-json` | Headless agent with schema-validated JSON/JSONL and stable exit codes | `docs/CLI-HOOKS-HEADLESS.md`, `docs/EXIT-CODES.md` |
| `dirgha gateway` | Loopback policy gateway in front of an existing compatible agent | Prints the local address; loopback-default; non-loopback bind requires a token (`docs/gateway/ARCHITECTURE.md`) |

### 5.3 Agent task routing table

| Task type | Command / surface | Verification / receipt |
|---|---|---|
| Fix a bug or implement a change with a pass/fail gate | `dirgha verify "<goal>" --accept "<cmd>"` | Exit 0 only when the accept command exits 0; `dirgha audit tail`; evidence bundle via `dirgha evidence verify` (`README.md`, `docs/AGENT-INTEGRATION.md`) |
| Headless run in CI or another agent | `dirgha run "<prompt>" --output-format stream-json` (or `dirgha --json "<prompt>"`) | Schema-validated JSONL; stable exit codes 0/1/2/4/75 (`docs/CLI-HOOKS-HEADLESS.md`, `docs/EXIT-CODES.md`) |
| Ask "would this action be allowed?" before acting | `dirgha guard check` / `dirgha guard explain`; MCP `lokahi_verify_action` | Hashed explain trace; decision appended to signed audit ledger; `dirgha guard verify-log` verifies the decision log (`docs/GUARD.md`, `docs/mcp-tools.md`) |
| Request, inspect or decide an approval | `dirgha approvals list|show|request|approve|deny|cancel|verify`; Desktop/Web/Mobile approval surfaces | Decision bound to action digest; deny wins; expiry terminal; decision receipt (`docs/APPROVALS.md`, `docs/adr/0002-approval-state-machines.md`) |
| Verify a receipt, ledger or evidence bundle offline | `dirgha evidence verify --in <bundle> --key <pub.pem>`; `dirgha receipt verify --in <file> [--trust-store <json>]` | Exit 0 only when chain is unbroken and signatures verify; failures name a reason (`docs/receipts.md`, `docs/AGENT-INTEGRATION.md` §"approval and evidence") |
| Pre-release secret / supply-chain scan | `dirgha scan --builtin --sarif` (offline built-in secrets) or `dirgha scan --sarif` (locally installed scanners) | SARIF 2.1.0 report; missing scanner binary reported as missing, never clean (`README.md`, `src/cli/subcommands/scan.ts`) |
| Put policy in front of an existing coding agent | `dirgha gateway` then point the agent at the loopback address it prints | Signed hash-chained gateway audit ledger; stateless streams withhold approval-required calls (`docs/gateway/ARCHITECTURE.md`, `docs/safety.md`) |
| Create or run a governed teammate | `dirgha avatar <verb>`; control-plane `/avatars`, `/avatar-templates`, `/avatar-teams` | Instruction versions append-only; over-budget usage returns 409; captain mutations create pending approvals (`docs/architecture/AVATARS.md`) |
| Run a scheduled / unattended routine | Control-plane automations bound to an Avatar, claimed by the lease-fenced durable runner | Append-only run journal; approval-required outcomes park in `waiting`; signed receipts (`docs/architecture/AVATARS.md`, `docs/architecture/DURABLE-RUNS.md`, `docs/architecture/RUNNER-SANDBOX.md`) |
| Authorize or settle internal spend | `dirgha spend status|authorize|commit|release|verify` (dry-run default) | Four fail-closed caps; signed reserve/commit receipts; idempotent commit; holds no funds (`docs/SPEND.md`) |
| Run a lab protocol offline | `dirgha lab check|compile|simulate|...` (build Lab SDK once first) | Protocol/workcell JSON validation; offline shadow, supervised and campaign runs; signed evidence packs (`docs/lab/QUICKSTART.md`, `examples/lab-workcell/`) |
| Drive the desktop app programmatically | Typed RPC in `desktop/src/generated/app-server.ts`; `protocol/app-server.schema.json`; sidecar `app_server/` | `npm run protocol:check`; desktop approval state machine `desktop/src/features/execution/approvalState.ts` (ADR-0002) |
| Discover capabilities or module state | `dirgha --help`, `dirgha <verb> --help`, `dirgha modules --json`, `https://dirgha.ai/llms.txt` | JSON envelope; docs gates (`npm run docs:gates`) |
| Check the environment is healthy | `dirgha doctor [--json]`, `dirgha demo` | Exit 0 + `RESULT PASS 7/7 checks` + receipt digest (`docs/demo.md`) |

Note: the routing table is for agents and integrators. A subagent driving Dirgha should branch on
exit codes, never parse prose; read `--json` envelopes where offered; and never treat a
`"simulated": true` MCP response or a scripted-provider demo as live-model output
(`docs/mcp-tools.md`, `docs/DEMO-GOVERNED-TEAMMATES.md`).

---

## 6. Hero use cases with proof

### 6.1 Governed coding task with a hard verification gate

- **Job:** fix a bug or implement a change in a real repository, with the agent unable to
  declare its own success.
- **How:** `dirgha verify "<goal>" --accept "<cmd>"` runs the goal then gates on the accept
  command's exit code (`README.md`; `docs/AGENT-INTEGRATION.md` §2.2). `dirgha init` writes
  `DIRGHA.md`, read every session (`docs/AGENT-INTEGRATION.md` §2.2).
- **Proof (Verified):** the command contract is in `README.md` and `docs/AGENT-INTEGRATION.md`;
  `docs/demo.md` proves the offline governed path 7/7.
- **Proof (External evidence, dated 21 Dec 2026):** an unsigned desktop preview in an external
  Linux sandbox, configured with a third-party hosted model through a compatible endpoint, fixed
  `calc.py` (`a - b` -> `a + b`) so `verify.py` printed `PASS`: turn status completed, **25 s**,
  **13 model calls**, **94,304 prompt + 1,069 completion tokens**, **1.4-2.7 s/call**. Recorded in
  `mission-control/evidence/desktop-sandbox-2026-12-21/` and summarised in
  `docs/product/01-WHAT-DIRGHA-IS-NOW.md` §5.2. Memory in that run: idle ~471 MB, active
  ~520-576 MB; the in-repo single-session measurement is **~471 MB idle / ~520-576 MB active**
  (`desktop/evidence/perf/README.md`, measured 21 Dec 2026, single host, above the 250/350 MB
  targets). Two sandbox findings (OS-sandbox mount refusal in a microVM; launcher env leak) were
  fixed in `main` @ `7f7f975c` and are recorded there.
- **Honest limit:** single-host, single-run evidence; not a benchmark; the preview build was
  unsigned and the sandbox was a VM, not a desktop.

### 6.2 Approval and offline-verifiable receipt evidence

- **Job:** prove who approved what exact action, and that the record was not altered afterwards.
- **How:** approvals carry the action digest (`docs/APPROVALS.md`); each surface owns an explicit
  state machine over its own states and unknown states fail closed
  (`docs/adr/0002-approval-state-machines.md`). Receipts are canonical `dirgha.receipt/v1`
  (RFC 8785 JCS, Ed25519, hash-chained, Merkle checkpoints), verified offline with
  `dirgha receipt verify` or `dirgha evidence verify --in <bundle> --key <pub.pem>`
  (`docs/receipts.md`; `docs/AGENT-INTEGRATION.md`).
- **Proof (Verified):** `docs/demo.md` - `dirgha demo` executes the allowed read/write, records
  the refused shell call as not executed, writes a signed hash-chained `dirgha.lokahi-trace.v1`
  receipt, verifies it offline against a key pinned in source, and refuses an edited copy
  (`chain_broken_at_entry_6`) and a rehashed copy (`signature_invalid`). `docs/DEMO-GOVERNED-TEAMMATES.md`
  step 6 - two signed decision receipts verified in-process 2/2 and through the real CLI
  `dirgha evidence verify --in <bundle> --key <receipts.pub.pem> --json` (exit 0, `ok: true`,
  `verified: 2`). `docs/KNOWN-LIMITS.md` "Compliance wording" - a tampered bundle fails and
  names the field.
- **Honest limit:** a valid receipt proves what was decided and recorded, not that the decision
  was wise; demo keys prove integrity under that key, not operator identity; production signs
  with per-host or per-organisation keys (`docs/KNOWN-LIMITS.md` "Demo signing key"). Trust on
  first use protects against later ledger tampering only while the external checkpoint survives
  (`docs/safety.md`).

### 6.3 Loopback policy gateway in front of an existing agent

- **Job:** keep the agent you already run, but make its tool calls subject to deterministic
  policy and a signed audit chain.
- **How:** `dirgha gateway` starts a local reverse proxy on `127.0.0.1` that handles common
  chat wire formats, intercepts tool calls, evaluates the Lokahi WASM gate plus declarative
  policy, and appends decisions to an Ed25519-signed hash-chained ledger
  (`docs/gateway/ARCHITECTURE.md`; `README.md`).
- **Proof (Verified):** architecture, component matrix and threat review in
  `docs/gateway/ARCHITECTURE.md` and `docs/gateway/SECURITY-REVIEW.md`; verification commands
  and results in `docs/gateway/VERIFICATION.md` (typecheck exit 0, 7 gateway test files passed
  on the verification branch). Loopback default; non-loopback binds refuse to start without a
  gateway token; stateless streams withhold approval-required calls (`docs/safety.md`).
- **Honest limit:** the stateless gateway has no human approval channel, so approval-required
  calls are withheld rather than approved; audit files fail closed on stale locks until an
  operator reconciles; the experimental native gateway audits request handling but does not
  proxy upstream model traffic (`docs/safety.md`; `docs/gateway/ARCHITECTURE.md`).

### 6.4 Pre-release security scan

- **Job:** catch secrets and supply-chain risk before a release, offline or with locally
  installed scanners.
- **How:** `dirgha scan --builtin --sarif` runs the zero-dependency built-in secret scanner
  offline (`src/cli/subcommands/scan.ts`); `dirgha scan --sarif` orchestrates locally installed
  scanners into a SARIF 2.1.0 report (`README.md` "Core capabilities").
- **Proof (Verified):** scanner selection and help text in `src/cli/subcommands/scan.ts`;
  capability statement in `README.md`; MCP tool `arniko_scan_sarif` documented in
  `docs/mcp-tools.md`; the `scan` module is `separate` in `docs/MODULES.md` with the in-repo
  built-in noted in `docs/product/01-WHAT-DIRGHA-IS-NOW.md` §2.2.
- **Honest limit:** external Scan compatibility is recorded `false` until versions align
  (`docs/compatibility/manifest-2026-12-21.json`); a missing scanner binary is reported missing,
  never clean; the built-in scanner covers secrets only.

### 6.5 Governed AI teammates - Avatars, teams, relays

- **Job:** persistent AI teammates with roles, scoped memory, standing routines, teams and
  budgets - every consequential action gated and recorded.
- **How:** create Avatars from 17 built-in role templates, form teams with a captain whose
  mutations (`set_child_instructions`, `set_child_model`, `archive_child`) create pending
  approvals and never mutate directly, bind routines to an Avatar, and let the lease-fenced
  durable runner execute them; approval-required outcomes park the run in `waiting` without
  consuming an attempt (`docs/architecture/AVATARS.md`). Relays run fresh-context legs with
  host-side scoring and approval-gated budget raises (`docs/architecture/AVATARS-RELAYS.md`).
- **Proof (Verified):** `docs/DEMO-GOVERNED-TEAMMATES.md` - `npm run hero-demo` runs offline
  from a fresh temporary HOME and git repo and passes **7/7 steps**: offline demo, project
  init, "Release Response Team" (Code Review Lead captain + CI Triage Engineer + Release
  Captain), governed task (4 policy decisions, 2 approvals, 8 audit entries), diff (+5/-1) and
  verification, 2 signed decision receipts verified offline via CLI, and a $5.00 avatar budget
  where a $5.00 charge is rejected `budget_exceeded` and spent stays $1.25.
- **Honest limit:** the demo uses a scripted provider and a harness auto-approver, no HTTP/UI
  and no OS sandbox; relay P0/P1 slices are implemented while the rest of P1 and P2 are
  roadmap (`docs/DEMO-GOVERNED-TEAMMATES.md` "Honest limits";
  `docs/architecture/AVATARS-RELAYS.md`).

### 6.6 Dirgha Lab - offline simulation and supervised protocols, no hardware

- **Job:** compile a lab protocol, simulate it against a digital twin, verify the result, run a
  shadow (no-actuation) workcell, execute an approval-gated supervised assay in simulation, or
  optimize a campaign under a budget - with no laboratory hardware, model provider, service or
  credentials.
- **How:** `dirgha lab check|compile|simulate|...` backed by `@dirgha/lab-sdk`; reference pack in
  `examples/lab-workcell/`; start with `docs/lab/QUICKSTART.md` (`README.md` "Dirgha Lab").
- **Proof (Verified):** `docs/lab/QUICKSTART.md` runs the offline reference pack and validates
  six JSON documents plus shadow, supervised and campaign workflows through the SDK; Lab is
  `built-in` 0.1.0 in `modules.manifest.json`; trust and verification notes in
  `docs/lab/TRUST-AND-VERIFICATION.md`.
- **Honest limit:** supervised SDK execution is offline-only in this release; physical execution
  is opt-in, approval-gated and fail-closed (stop/estop priority); driver certification records
  are local and review-gated; no hardware is required or driven by tests (`README.md`;
  `docs/lab/QUICKSTART.md`).

### 6.7 Computer use and voice-first - what exists vs vision

- **What exists (Verified):**
  - **Voice, one-shot:** `dirgha voice` records and transcribes; `dirgha voice "<prompt>"` sends
    the transcript as an agent prompt; desktop exposes `dictation/status` and
    `dictation/transcribe` (`README.md` "Voice"; `docs/voice-spike.md`).
  - **Computer use, opt-in:** Dirgha Computer Use (Savvy) is a separate install, enabled with
    `dirgha savvy enable` (default off, dry-run default, approvals for execution, disable turns
    it off). One typed bridge in `src/savvy/` serves CLI (`dirgha computer ...`), desktop panel
    and mobile; surfaces fail closed when the engine is absent (`README.md`;
    `docs/savvy/SURFACES.md`).
  - **Headless browser:** built-in browser tool with `goto`, `click`, `screenshot`, `content`,
    `close`; one page per session; not a visible desktop browser (`README.md`).
- **What is vision / not shipped:**
  - No realtime conversational voice session; the streaming state machine is a spike with no
    audio-device access and no latency claim (`docs/voice-spike.md`).
  - The computer-use planner spike is inert: only a dry-run adapter, records steps, returns
    `simulated: true`, never captures the screen or injects input (`docs/computer-use-spike.md`).
  - No desktop control ships enabled by default; `dirgha computer` only reports workstation
    readiness (`README.md`).
- **Honest limit:** OS accessibility acceptance is unverified on some desktop platforms; the
  Linux harness does not cover macOS/Windows native automation (`docs/product/01-WHAT-DIRGHA-IS-NOW.md` §6).

### 6.8 Zero-human workflows - what runs unattended today, where humans stay, what is missing

- **What can run unattended today (Verified):**
  - **Scheduled routines bound to Avatars**, claimed by the lease-fenced durable runner with
    append-only run journal, retry state and lease-expiry recovery
    (`docs/architecture/AVATARS.md` "Routines", "Durable runner"; `docs/architecture/DURABLE-RUNS.md`).
  - **OS-sandboxed commands** in `auto`/`strict` mode: cwd only writable, network denied by
    default, fail closed with `sandbox_unavailable` when no adapter is usable
    (`docs/safety.md` "Process sandbox"; `docs/architecture/RUNNER-SANDBOX.md`).
  - **Spend caps** per avatar/team/relay/scan/session/inbox, fail-closed, with signed
    reserve/commit receipts (`docs/SPEND.md`; `docs/architecture/AVATARS.md`).
  - **Receipts and evidence** written and verified offline (`docs/receipts.md`).
  - **Allowed-by-policy low-risk actions** proceed; approval-required outcomes park the run in
    `waiting` on a named approval and resume or fail closed on decision/expiry
    (`docs/architecture/AVATARS.md`).
- **Where humans must remain (Verified):**
  - Approvals for write/shell/risky actions, bound to the action digest
    (`docs/APPROVALS.md`; `docs/adr/0002-approval-state-machines.md`).
  - **S2 critical actions** (irreversible or physical) require a valid Ed25519 approver
    signature; the request's own "human verified" flag is ignored; default expiry 45 seconds
    (`docs/safety.md` "S2 approvals").
  - **Spend caps** are set by a human or operator; there is no implicit unlimited
    (`docs/SPEND.md`).
  - Stateless gateway streams withhold approval-required calls because no human approval
    channel exists there (`docs/safety.md`).
- **What is missing (Gap):**
  - No CLI/TUI entry for automations/runner today; the web console's own screens are outside
    this repository (`docs/product/01-WHAT-DIRGHA-IS-NOW.md` §6 "Surface parity gaps").
  - No HA/failover; single active SQLite writer (`docs/KNOWN-LIMITS.md`).
  - Remote execution across hosts is a loopback slice; relay transport not deployed
    (`README.md`; `docs/host-exec.md`).
  - Relay/swarm P1 remainder and P2 (hardening, receipts, Captain integration) are roadmap
    (`docs/architecture/AVATARS-RELAYS.md`).
  - No live-provider, real-human-approval, multi-agent relay demo in the scripted hero path
    yet - that is the hero-wedge target (`docs/DEMO-GOVERNED-TEAMMATES.md`;
    `docs/product/01-WHAT-DIRGHA-IS-NOW.md` §7).

---

## 7. Spoken scripts

All scripts avoid competitor and company names. Adapt the module names to `Dirgha <Module>`.
Numbers are as verified above; where a number is external evidence or a planning model, say so.

### 30-second script (~75 words)

> Every team adopting AI agents hits the same wall: the agent runs on someone else's cloud, its
> guardrails are just a prompt, and there is no proof of what it did. Dirgha is the open-source
> sovereign computer for AI agents. It runs on your machine, with your keys, any model. Policy
> is decided before a tool runs, risky actions wait for your approval, spend is capped, and
> every decision leaves a receipt you verify offline. One command - `dirgha demo` - proves it in
> a second, with no account and no network.

### 60-second script (~150 words)

> AI agents are moving from autocomplete to teammates that touch real repositories and
> production - and the guardrails have not kept up. Hosted tools keep your transcripts and your
> workflow in someone else's cloud. Prompt-level rules can be talked out of a model. And when an
> agent runs a command, nothing portable proves which rule allowed it, who approved it, or
> whether the record was changed.
>
> Dirgha is open-source sovereign infrastructure for AI agents: the computer, the trust kernel
> and the network. Agents run locally, with your keys, against a hosted provider or a local
> model fully offline. Every consequential tool call is checked by deterministic policy before
> it runs. Risky actions wait for a human approval bound to the exact action. Spend is capped.
> And every decision lands in a signed, hash-chained receipt you can verify offline, with the
> daemon stopped.
>
> It is Apache-2.0, early, and pre-audit. Run `dirgha demo` - no account, no network - and check
> the proof yourself.

### 2-minute script (~300 words)

> Let's talk about what happens when an AI agent gets real privileges.
>
> Today's agent stacks have five problems. First, cloud custody: the agent, the model choice and
> the run history live in someone else's cloud, so access is a permission you rent. Second,
> prompt-level guardrails are not a security boundary - an injected document can argue a model
> out of an instruction. Third, there is no portable proof: nothing tells you which rule
> authorized a command, which exact input was approved, or whether the record was altered.
> Fourth, spend has no ceiling. Fifth, model access is gatekept.
>
> Dirgha is the open-source sovereign computer for AI agents - the computer, the trust kernel
> and the network, in one Apache-2.0 product.
>
> The computer is a local-first agent runtime: CLI, desktop, web console, mobile and MCP over
> one JSON-RPC contract, with sessions, tools, memory, a durable runner, sandboxed execution and
> a loopback gateway. The trust kernel sits outside the model: deterministic policy evaluated
> before any tool runs and fail-closed when the gate is missing; human approvals bound to the
> digest of the exact action; Ed25519 signatures for critical actions; four fail-closed spend
> caps; and canonical signed receipts that verify offline with the daemon stopped. Modules -
> Dirgha Guard, Dirgha Scan, Dirgha Witness, Dirgha Pay, Dirgha Mail, Dirgha Computer Use,
> Dirgha Health, Dirgha Science, Dirgha Lab, and Dirgha Avatars for governed teammates - plug in
> only when needed.
>
> Here is the proof you can run in about a second: `dirgha demo`. No account, no network, no
> model key. It runs the pinned gate, refuses a destructive command, executes the allowed one,
> writes a signed hash-chained receipt, verifies it against a pinned key, and refuses two
> tampered copies. And the hero demo, `npm run hero-demo`, walks governed teammates end to end
> in seven steps - policy, approval, diff, verification, offline receipt, budget cap.
>
> We are early: pre-revenue, pre-audit, single-host, unsigned desktop previews. The code and
> the limits are open. Try `dirgha demo` and see for yourself.

### 10-minute demo script

**Setup before the clock starts:** a terminal in a fresh temporary directory, a scratch git
repository, Node 22+, `@dirgha/code` installed (`npm install -g @dirgha/code`). Two paths:
**offline path** (default; `npm run hero-demo` from the repo, or `dirgha demo` from the installed
package) and **live path** (a provider key or local model configured with `dirgha setup`).
Run the offline path unless a live provider is already configured; say which path you are on.
Source for every step: `docs/DEMO-GOVERNED-TEAMMATES.md`, `docs/demo.md`,
`docs/AGENT-INTEGRATION.md`, `docs/architecture/AVATARS.md`.

| Time | Beat | What you run / show | What the audience should notice |
|---|---|---|---|
| 0:00-0:45 | **Hook and problem** | One slide or one sentence: agents now touch real repos and production; custody, prompt guardrails, no proof, no spend ceiling, model gatekeeping | No competitor names; state the problem in categories |
| 0:45-1:30 | **Offline proof** | `dirgha demo` (installed) or `node bin/dirgha.mjs demo` | No account, no network, no model key; `RESULT PASS 7/7 checks`; pinned gate digest matches; allowed read/write executes; refused shell is recorded not executed; receipt verifies offline; edited and rehashed copies refused with named reasons; receipt digest printed (`docs/demo.md`) |
| 1:30-2:15 | **Open a repo and gate the work** | `dirgha init` in a scratch repo; `dirgha verify "<fix the failing test>" --accept "<test command>"` (live path), or `npm run hero-demo` (offline path) | `DIRGHA.md` is written and read every session; the agent cannot declare success - exit 0 depends on the accept command; if live, show the diff and the passing check; if offline, note the provider is scripted and says so |
| 2:15-3:30 | **Governed teammates from templates** | Hero demo step 3 (`avatar-team`), or Desktop Agents -> Avatars / control plane `/avatar-templates` | "Release Response Team": Code Review Lead (captain), CI Triage Engineer, Release Captain; 17 templates total; each Avatar has role, versioned instructions, capabilities, policy profile, memory scope, $5.00 budget (`docs/architecture/AVATARS.md`) |
| 3:30-4:45 | **Policy gate and approval** | Hero demo step 4 (`governed-task`), or a live write/shell action in Desktop/CLI | Deterministic policy decisions recorded (4 in the demo: write + shell require approval); approval is bound to the action digest; Allow once / Allow for Session / Deny; unknown states fail closed; in the offline demo the harness auto-approves - say so; mention the org policy lock is fail-closed and cannot be bypassed by a flag (`docs/APPROVALS.md`, `docs/safety.md`) |
| 4:45-5:45 | **Diff and verification** | Hero demo step 5 (`diff-and-verify`), or `git diff` + the accept command | the fixture file `slug.mjs` in the demo's temporary repository changed (+5/-1); shell tool exit 0; direct test command exit 0; the review surface shows per-hunk changes (`docs/DEMO-GOVERNED-TEAMMATES.md`, `docs/CLI-HUNKS.md`) |
| 5:45-6:45 | **Receipt, verified offline** | Hero demo step 6 (`evidence-verify`): `dirgha evidence verify --in <bundle> --key <receipts.pub.pem> --json` | 2 signed decision receipts; in-process verify 2/2; CLI exit 0 with `ok: true, verified: 2`; receipts are canonical `dirgha.receipt/v1` (RFC 8785 JCS, Ed25519, hash chain, Merkle checkpoints); verification needs no daemon (`docs/receipts.md`, `docs/KNOWN-LIMITS.md`) |
| 6:45-7:30 | **Spend cap respected** | Hero demo step 7 (`avatar-budget`), then `dirgha modules` | Budget $5.00 per avatar; records $1.25 + $0.75; a $5.00 charge is rejected `budget_exceeded` and spent stays $1.25; `dirgha modules` prints the module line with versions, licences and honest local presence (`docs/DEMO-GOVERNED-TEAMMATES.md`, `docs/MODULES.md`) |
| 7:30-8:30 | **Pick your second proof** | **Builder audience:** `dirgha gateway` - point an existing compatible agent at the loopback address; show the signed audit ledger file path. **Security audience:** `dirgha scan --builtin --sarif` - show SARIF output and that a missing external scanner is reported missing, not clean | Gateway is loopback-default, no inbound ports, approval-required calls withheld in stateless streams (`docs/gateway/ARCHITECTURE.md`, `docs/safety.md`); built-in scan is offline (`src/cli/subcommands/scan.ts`) |
| 8:30-9:15 | **Honest limits** | One slide: pre-audit (no SOC 2 / ISO 27001 / pen test); pre-revenue; single host, no HA; unsigned desktop previews; voice one-shot only; no default desktop control; lab/robotics simulation only; no funds move | Say plainly what is not done; cite `docs/KNOWN-LIMITS.md`; this is the trust moment |
| 9:15-10:00 | **Close and call to action** | Show the tagline and the three commands: `dirgha demo`, `dirgha doctor`, `dirgha verify ... --accept` | "The sovereign computer for AI agents." Invite them to run the offline proof themselves and read the code; planning tiers are a planning model, not an offer |

If a live provider fails during the demo, fall back to the offline path without improvising: the
offline path is deterministic, needs no network, and prints the same receipt digest on every run
(`docs/demo.md`).

---

## 8. Pitch deck outline and business model ladder

### 8.1 Condensed deck outline (17 slides)

1. **Title** - Dirgha. "The sovereign computer for AI agents." Trust-led subline: "Your keys.
   Your machine. Any model. Proof for everything."
2. **The problem** - Five failures: cloud custody; prompt-level guardrails are not a security
   boundary; no portable proof; spend without limits; model gatekeeping (`README.md`,
   `docs/safety.md`, `docs/SPEND.md`).
3. **Why now** - Agents now touch real repos and production (Avatars, routines, relays, durable
   runs); the 19 December 2026 event in the hosted-AI market made custody concrete (no company
   named); audit pressure is rising on teams shipping agents.
4. **Thesis** - Open-source sovereign infrastructure for AI agents: the computer, the trust
   kernel and the network.
5. **What Dirgha is** - One product, four layers: computer, trust kernel, network, modules as
   needed (`docs/product/01-WHAT-DIRGHA-IS-NOW.md`).
6. **The computer** - Local-first runtime on CLI, TUI, Desktop, Web, Mobile and MCP over one
   JSON-RPC contract; sessions, tools, memory, runner, sandbox, gateway
   (`docs/architecture/STACK-TAXONOMY.md`).
7. **The trust kernel** - Deterministic policy outside the prompt, fail-closed; approvals bound
   to the action digest; S2 Ed25519 approvals; OS sandbox; canonical signed receipts verified
   offline; spend caps (`docs/safety.md`, `docs/APPROVALS.md`, `docs/receipts.md`, `docs/SPEND.md`).
8. **The proof** - `dirgha demo` 7/7 offline in about a second, tamper refused; `npm run hero-demo`
   7/7 offline; real-model run evidence (external, 21 Dec 2026): calc.py fix -> verify PASS,
   25 s, 13 calls; RAM ~471 MB idle / ~520-576 MB active (measured, single host)
   (`docs/demo.md`, `docs/DEMO-GOVERNED-TEAMMATES.md`, `docs/product/01-WHAT-DIRGHA-IS-NOW.md` §5).
9. **Who it is for** - Teams with real repos and production; regulated, air-gapped and
   cost-sensitive teams; agent builders who need proof; and who it is not for yet (§4.2).
10. **Hero wedge** - Governed AI teammates: install -> open repo -> connect provider (BYOK or
    local) -> create Avatar team from templates -> standing assignment -> policy gate ->
    approval -> sandboxed run -> diff -> offline-verifiable receipt -> spend cap respected ->
    module line (`docs/DEMO-GOVERNED-TEAMMATES.md`).
11. **Modules as needed** - Avatars, Guard, Receipts, Scan, Witness, Pay, Mail, Computer Use,
    Health, Science, Lab; statuses built-in / bundled / separate (`docs/MODULES.md`).
12. **Use cases with proof** - Governed coding; approval + receipt evidence; loopback gateway;
    pre-release scan; Avatars and relays; Dirgha Lab offline simulation; computer use and voice
    (what exists vs vision); zero-human workflows with humans at approvals and caps (§6).
13. **Business model** - Planning model dated 2026-12-14, not actuals, not an offer: Community,
    Team, Foundation Pilot, Foundation Annual, Regulated/air-gapped (see §8.2).
14. **Stage, honestly** - Pre-revenue, pre-audit, no customers; signed installers not proven;
    single host, no HA; no benchmark claims; code, docs and limits are open
    (`docs/KNOWN-LIMITS.md`).
15. **Roadmap 2.3 / 2.4 (targets, not shipped)** - Hero wedge live and visible; unified
    approvals and receipts across surfaces; signed installers; desktop RAM targets <= 250 MB idle
    / <= 350 MB active; native core migration (`docs/product/01-WHAT-DIRGHA-IS-NOW.md` §7).
16. **Moat and risks** - Hard-to-copy trust kernel in one Apache-2.0 codebase; distribution;
    switching cost; trust earned by open proofs; risks: breadth/focus, enterprise trust gap,
    model concentration, gate security (§10).
17. **Ask / call to action** - Run `dirgha demo`; read the code; pilot conversation under the
    planning model (explicitly labelled). Open-source maintainer model, Apache-2.0
    (`GOVERNANCE.md`, `LICENSE`).

### 8.2 Business model ladder - PLANNING MODEL, NOT ACTUALS

> **Status: planning model only.** Dated **2026-12-14** by the owner; recorded here from the
> 2026-12-19 owner story/pitch pack. These are **not** actuals, not prices on offer, and not
> revenue. Dirgha is **pre-revenue and pre-audit**, has **no customers**, and makes **no
> compliance or customer claims**. Figures may change before any offer exists.

| Tier (planning) | Price (planning model, 2026-12-14) | Shape (planning) |
|---|---|---|
| **Community** | **$0**, self-hosted | Open-source core (Apache-2.0) run on your own machine; `dirgha demo` and CLI/TUI need no account or server (`README.md`, `docs/ARCHITECTURE.md`) |
| **Team** | **$149 / workspace / month** | Team workspace tier for shared governed repositories (team/enterprise profiles exist today as OSS profiles; `README.md`) |
| **Foundation Pilot** | **$25k / 4-6 weeks** | Guided pilot engagement |
| **Foundation Annual** | **$75k / year** | Annual foundation subscription |
| **Regulated / air-gapped pilot** | **$50k pilot, then from $150k / year** | Regulated or air-gapped deployment engagement |

Unit-economics guardrails for any future offer (not pricing): BYOK/local models keep model
spend on the customer's own bill; the trust kernel, receipts, policy and runner are in the OSS
core; paid tiers would sell deployment, support and assurance work, not gated access to
security primitives. Nothing in this ladder is committed, sold or recognised as revenue.

---

## 9. Honest stage, risks and FAQ

### 9.1 Stage statement (say this out loud)

- **Pre-revenue, pre-audit, no customers.** No SOC 2 Type I/II, no ISO 27001, no independent
  third-party penetration test completed (`docs/KNOWN-LIMITS.md`; `docs/ENTERPRISE_STACK.md`).
- **Code and proofs are open.** Apache-2.0 repository (`LICENSE`), offline proof (`dirgha demo`),
  hero demo 7/7 with a scripted provider (`docs/DEMO-GOVERNED-TEAMMATES.md`).
- **Live wedge is a target.** Scripted provider, harness auto-approval and no OS sandbox in the
  hero demo; live provider, real human approval in UI, relay execution and signed module line
  remain to be wired into the demo (`docs/DEMO-GOVERNED-TEAMMATES.md` "Honest limits";
  `docs/product/01-WHAT-DIRGHA-IS-NOW.md` §7).
- **Desktop previews are unsigned.** No credentialed release-tag run has produced signed
  installers; unsigned previews are not for distribution (`docs/KNOWN-LIMITS.md`).
- **Single host.** One active SQLite writer; no HA or failover (`docs/adr/0001-single-writer-sqlite.md`).
- **Several modules are separate repos with unverified versions** (`docs/MODULES.md`), and some
  are vertical showcases (Health, Science).

### 9.2 FAQ (12 questions)

**Q1. What is open source?**
The Dirgha repository is Apache-2.0 (`LICENSE`), including the CLI/TUI, desktop UI and shell,
app-server sidecar, control plane, policy/approval/receipt/evidence code, the bundled gate WASM,
Avatars and Lab. Module licences are recorded per module in `docs/MODULES.md`: most Apache-2.0,
Dirgha Mail MIT OR Apache-2.0, Dirgha Scan Apache-2.0 OR MPL-2.0. Some modules (Witness, Pay,
Mail, Scan, Computer Use, Health, Science) are separate repositories, not bundled
(`docs/MODULES.md`).

**Q2. Does Dirgha train on my data?**
Dirgha CLI telemetry is **off by default** and opt-in; when enabled it sends only the fixed
anonymous fields listed in `docs/privacy/CLI-TELEMETRY.md`, and `DIRGHA_TELEMETRY=0` forces it
off. Dirgha runs on your machine; prompts and tool output go only to the model provider you
configure (under that provider's terms) or to a local model with no network. This repository
contains no pipeline that trains a model on user data; if you need full offline, use a local
model (`docs/local-models.md`).

**Q3. What does a receipt prove - and what doesn't it prove?**
It proves what was decided and recorded: the payload digest, the signing key id, the signature
over the canonical record, and (for ledgers) the hash chain and checkpoint are intact - so a
tampered bundle fails verification and names the field (`docs/receipts.md`,
`docs/KNOWN-LIMITS.md`). It does **not** prove the decision was wise, that the operator is who
the key claims when a public demo key signed it, or that you are compliant. Dirgha is not the
auditor and does not certify anyone's compliance (`docs/KNOWN-LIMITS.md` "Compliance wording";
"Demo signing key").

**Q4. Is policy just a prompt guardrail?**
No. Policy is a deterministic decision made before a tool runs: the pinned gate WASM plus host
rules; if the gate is missing, throws or returns an invalid answer, the call is refused
(`lokahi_gate_unavailable`) with no environment bypass (`docs/safety.md`). The default
`developer` profile leaves the Lokahi gate off for solo speed, but approval-based permissions
for workspace writes and shell still apply; `safe-dev` logs, `team`/`enterprise`/`robotics`
enforce fail-closed, and an organisation policy lock cannot be overridden by a bypass flag
(`README.md` "Progressive governance"; `docs/product/01-WHAT-DIRGHA-IS-NOW.md` §3). Honest
limit: application-layer controls do not cover out-of-band actions or replace OS/container
isolation (`docs/safety.md`).

**Q5. Which models can I use?**
Any hosted model provider you bring a key for, any compatible endpoint, or a local model
runtime for fully offline use; keys are stored at `~/.dirgha/keys.json` with mode 0600 or passed
via environment (`docs/AGENT-INTEGRATION.md` §2.1; `docs/local-models.md`). Dirgha does not
require a Dirgha account for the CLI/TUI (`docs/ARCHITECTURE.md`).

**Q6. Can I self-host and run offline?**
Yes. The CLI/TUI work with no account and no server; `dirgha demo` runs with no network, GPU,
paid API or account (`docs/demo.md`); local models run fully offline (`docs/local-models.md`);
the control plane self-hosts on one host with a single SQLite database (`docs/AGENT-INTEGRATION.md`
§3; `docs/KNOWN-LIMITS.md`). Limits: single host, no HA; remote execution and relay transport
are loopback slices today (`docs/KNOWN-LIMITS.md`; `README.md`).

**Q7. Is it audited or certified?**
No. It is pre-audit: no SOC 2 Type I/II, no ISO 27001, no completed independent penetration
test. The code, ADRs, threat reviews and offline proofs are open for your own auditor to check;
Dirgha produces evidence, it does not certify compliance (`docs/KNOWN-LIMITS.md`;
`docs/ENTERPRISE_STACK.md` "Evaluation boundary"; `docs/gateway/SECURITY-REVIEW.md`).

**Q8. What does it cost?**
The open-source core is free (Apache-2.0), self-hosted. Model usage is billed by whichever
provider you configure, or is free if you run a local model. Paid tiers (Team, Foundation
Pilot, Foundation Annual, Regulated/air-gapped) are a **planning model dated 2026-12-14**, not
actuals and not an offer; Dirgha is pre-revenue (`docs/product/README.md`; §8.2 above).

**Q9. Why trust an early open-source project?**
Because you do not have to trust us: the code is Apache-2.0, `dirgha demo` is a deterministic
offline proof you run yourself, receipts verify offline with a key pinned in source, ADRs and
`docs/KNOWN-LIMITS.md` state the gaps, and docs gates check claims (`docs/demo.md`,
`docs/FREEZE.md`). Honest counterweight: it is a small project with a benevolent-maintainer
model (`GOVERNANCE.md`), pre-audit, and several surfaces are not yet at parity
(`docs/product/01-WHAT-DIRGHA-IS-NOW.md` §6).

**Q10. Is it a crypto company?**
No. Dirgha is an open-source agent runtime and trust kernel. The local spend ledger
(`dirgha spend`) is not a payment rail and holds no user funds; settlement is local/test-only
and the pilot pack contains no payment action (`docs/SPEND.md`; `docs/KNOWN-LIMITS.md`
"Payments"). Dirgha Pay (Abundance) is a separate preview module (`docs/MODULES.md`).

**Q11. Can agents act without a human in the loop?**
Only within policy. Low-risk allowed actions proceed; write/shell and other approval-required
actions wait for a human decision bound to the action digest; S2 critical actions require a
valid Ed25519 approver signature; spend is capped fail-closed; approval-required routine runs
park in `waiting` and resume or fail closed (`docs/safety.md`; `docs/APPROVALS.md`;
`docs/architecture/AVATARS.md`; `docs/SPEND.md`). There is no bypass for
approval-required actions.

**Q12. How do I start?**
Install Node 22+, then `npm install -g @dirgha/code`; run `dirgha demo` (offline proof, no key),
`dirgha doctor` (health), `dirgha setup` (provider or local model), `dirgha init` in your repo,
then `dirgha verify "<goal>" --accept "<cmd>"` (`docs/AGENT-INTEGRATION.md` §1-2; `README.md`).
Agents and integrators: read `docs/AGENT-INTEGRATION.md`, `docs/mcp-tools.md`,
`desktop/src/generated/app-server.ts` and `https://dirgha.ai/llms.txt`. Desktop: only unsigned
preview builds exist today (`docs/KNOWN-LIMITS.md`).

---

## 10. Moat and risks summary

**Moat (hard to copy / compounding):**

- **Trust kernel in one Apache-2.0 codebase.** Deterministic pre-execution gate + digest-bound
  approvals + S2 Ed25519 signatures + OS sandbox + canonical offline-verifiable receipts +
  fail-closed spend caps + durable runner are integrated across CLI, TUI, Desktop, Web, Mobile
  and MCP over one RPC contract (`docs/architecture/STACK-TAXONOMY.md`,
  `docs/architecture/DIAGRAMS.md`). Rebuilding one piece is easy; making them agree on one
  digest, one approval model and one receipt chain is the work.
- **Proof-first distribution.** `dirgha demo` runs offline in about a second and prints a
  reproducible receipt digest; the hero demo is one command (`docs/demo.md`,
  `docs/DEMO-GOVERNED-TEAMMATES.md`). Trust is earned by a command anyone can run, not a
  landing page.
- **Switching cost.** Policies, approval history, evidence ledgers, Avatar teams/routines and
  memory accumulate in the workspace; the receipt chain is the audit record a team keeps
  (`docs/architecture/AVATARS.md`, `docs/receipts.md`).
- **Module breadth without brand sprawl.** One product name, modules as needed; each module can
  land independently (Guard, Scan, Pay, Mail, Lab, Health, Science) while sharing the same
  receipt and approval primitives (`docs/MODULES.md`).
- **Model neutrality.** Works with hosted BYOK, compatible endpoints or local models; no model
  vendor is a single point of lock-in (`README.md`, `docs/local-models.md`).

**Risks (named honestly):**

- **Breadth vs focus.** 12 modules, many CLI verbs and surfaces with parity gaps (desktop RPC
  41 uncalled quoted methods; no CLI/TUI entry for automations/runner; module version drift).
  Mitigation is the freeze: finish the hero wedge, one implementation per primitive
  (`docs/FREEZE.md`; `docs/product/01-WHAT-DIRGHA-IS-NOW.md` §2.1, §6).
- **Enterprise trust gap.** Pre-audit, no SOC 2/ISO 27001, no independent pen test, unsigned
  installers, single-host SQLite, small maintainer team. Mitigation: evidence an auditor can
  check offline, honest limits, external audit is an explicit owner action (`docs/FREEZE.md`
  "Owner actions"; `docs/KNOWN-LIMITS.md`).
- **Model concentration / dependence.** Agent quality depends on the model chosen; local models
  may be weaker; hosted providers can change terms (the 19 Dec 2026 lesson). Mitigation: model
  neutrality, BYOK, local models, provider cascade in the gateway, no Dirgha-operated model
  (`docs/gateway/ARCHITECTURE.md`; `docs/local-models.md`).
- **Gate security is never finished.** Application-layer controls do not cover out-of-band
  actions; same-OS-user processes sit inside the trust boundary; default-TOFU checkpoints
  protect only while external metadata survives; the gate WASM is pinned by digest and fails
  closed, with red-team evidence in `docs/security/` (`docs/safety.md`,
  `docs/security/sandbox-redteam-report.json`). Mitigation: independent review, fail-closed
  defaults, digest pins, and keeping security claims narrow.
- **Live wedge not yet demonstrated.** The scripted hero demo proves plumbing, not model
  quality or live approval UI (`docs/DEMO-GOVERNED-TEAMMATES.md`). Closing it is the top product
  priority (`docs/product/01-WHAT-DIRGHA-IS-NOW.md` §7).

---

## Verification note

Every repository path cited in this document was checked to exist in this worktree on 21 Dec
2026 with `Test-Path` (scoped checks only; no builds, no tests, no recursive scans were run in
this lane). External evidence under `mission-control/` is explicitly labelled and is not part of
this repository. Planning figures in §8.2 are labelled as a planning model dated 2026-12-14 and
are not actuals. No competitor or other company names are used; categories only.
