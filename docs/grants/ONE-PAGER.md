# Dirgha — the sovereign computer for AI agents

One-pager for grant and investor conversations. **Status: draft for owner
review; not submitted anywhere.** Every statement below is either verifiable
from this repository or marked as a placeholder for the owner. The evidence
index is in [`EVIDENCE-PACK.md`](EVIDENCE-PACK.md).

## Problem

The most consequential AI software is concentrating into a few hands: the
model, the cloud, the interface and the record of what an agent did all live
with one vendor.

- **Cloud custody.** Code, data, transcripts and audit records sit in someone
  else's cloud.
- **Prompt-level safety.** Guardrails inside the context window can be talked
  around, while the shell and file access are real.
- **No portable proof.** Teams, auditors and regulators cannot verify who
  approved what, under which policy.
- **Gatekeeping.** One model policy can block a category of work overnight.
- **Unbounded spend.** Agents can act and pay without hard caps.

## Product

Dirgha is **one product with modules**, not a portfolio of brands. One
install gives you:

- **The computer** — CLI, desktop, web console and mobile surfaces, plus
  governed teammates (**Dirgha Avatars**) with roles, memory, teams and
  budgets.
- **The trust kernel** — identity (`did:key`), deterministic policy outside
  the prompt (**Dirgha Guard**), sandboxed execution, human approvals,
  canonical offline-verifiable receipts with witness checkpoints
  (**Dirgha Receipts / Witness**), and spend envelopes with caps
  (**Dirgha Spend / Pay**).
- **The network** — sovereign mail (**Dirgha Mail**) and payment rails for
  agents, robots, phones and machines.
- **Vertical proofs** that the same kernel works where mistakes are
  expensive: Dirgha Scan, Computer Use, Health, Science and Lab.

The core is open source (Apache-2.0), local-first, model-agnostic (frontier,
open-weight or offline) and usable without a vendor account.

## Wedge

**Governed AI teammates that can safely touch real repositories and
production**, working end to end in 10 minutes:

install → open a repo → create an Avatar team → policy decision → human
approval → sandboxed run → diff → offline-verified receipt → budget respected
→ signed mail from the team.

The wedge is the demo we can run end to end; the same kernel then serves the
other modules. `[OWNER: link the recorded demo once the hero-wedge sprint lands]`

## Evidence

Pointers, not claims:

- [`EVIDENCE-PACK.md`](EVIDENCE-PACK.md) indexes what can be verified today
  and what cannot be claimed yet.
- `dirgha demo` (offline): the deterministic gate refuses one action, a real
  allowed tool call runs, a signed receipt verifies offline, and tampered
  copies fail. See [`docs/demo.md`](../demo.md).
- [`docs/pilot-acceptance.md`](../pilot-acceptance.md) and `demo/pilot-pack/`:
  a pilot acceptance checklist and the evidence bundle the customer keeps.
- [`docs/KNOWN-LIMITS.md`](../KNOWN-LIMITS.md): the honest scope statement.
- Reproduce: `npm test`, `npm run test:conformance`, `npm run test:pack`.

**Stage:** pre-audit and pre-revenue. No customers, revenue, audits or
certifications are claimed.

## Team

Dirgha is built by **Salik Shah** (founder).
`[OWNER: legal entity, location, team size, advisors and contractors to list]`
`[OWNER: references for grant applications]`

## Ask

We are raising to finish convergence on one product (one identity, one
receipt format, one approval center, one spend ledger, one policy engine, one
sandbox adapter), ship the 10-minute hero path, start one independent audit,
and sign design partners.
`[OWNER: raise amount, instrument, valuation and use-of-funds split]`

Non-dilutive grant funding is pursued in parallel for public-good work: audit
and hardening, mail/Nostr interoperability, and documentation.
`[OWNER: which budget goes to which grant]`

Contact: `[OWNER: email]` · dirgha.ai · github.com/Dirgha-AI
