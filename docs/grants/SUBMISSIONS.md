# Top-six submissions

**Status legend:** every entry in this file is `draft - not submitted`.
Submitting is an owner action: nothing here has been sent anywhere, and no
entry may be submitted without owner review.

Targets and program facts come from the 2026-12-19 grant research
(`RESEARCH/25-machine-mail-nostr-grants.md` §5). Program pages change; every
deadline, amount and eligibility line marked `[VERIFY]` must be re-checked on
the funder's page before submission. Typical awards are the funder's own
ranges, not our ask; our asks are owner placeholders.

Rules that apply to all six:

- Never submit a private repository where public commits are required.
- Never double-bill the same milestone to two funders; keep one ledger.
- Disclose all other funding in every application.
- Do not claim audit, certification, customers or production readiness; see
  [`EVIDENCE-PACK.md`](EVIDENCE-PACK.md) "What we cannot claim yet".

## 1. OpenSats Nostr Fund (General Fund)

- **Funder / program:** OpenSats, Nostr Fund / General Fund.
- **Link:** opensats.org/apply
- **Deadline:** Q1 window 2027-01-01 to 2027-02-28, decisions within a
  quarter. [VERIFY: opensats.org/apply, checked 2026-12-19]
- **Typical award:** USD-denominated, paid in BTC; typically $25k–100k over 3–12 months. [VERIFY: OpenSats FAQ] `[OWNER: our ask]`
- **Candidate project:** Dirgha Mail (Nostr/Cashu machine mail) with the
  Dirgha kernel. `[OWNER: confirm which module and repo this application covers]`
- **Fit:** High. Open-source public-good messaging infrastructure on Nostr,
  with relay, key-transparency and mesh work that reviewers can inspect.
- **Requirements checklist:**
  - [ ] Public repository with public FOSS commits (not the private mail repo)
  - [ ] Exactly two-minute human video
  - [ ] Two references with contact emails
  - [ ] 90-day reporting plan
  - [ ] BTC payment acceptance
  - [ ] Applicant not in an OFAC-excluded jurisdiction
  - [ ] `[OWNER: budget and milestone plan]`
- **Draft short answer:**

  > Dirgha Mail gives agents, robots, phones and machines their own mail: a
  > local daemon speaking SMTP/IMAP/JMAP/MCP on loopback, moving sealed Nostr
  > envelopes over relays or an offline mesh, with `did:key` identity and a
  > Merkle key-transparency log. We are asking `[OWNER: amount]` for
  > `[OWNER: period]` to close the wire-format and relay-interoperability
  > gaps, add real group-messaging support, and harden verification UX.
  > Deliverables are public commits with tests and an interop script, plus
  > 90-day reports. The code is Apache-2.0/MIT at
  > `[OWNER: public repository URL]`. `[OWNER: one line on why you]`

Status: draft - not submitted

## 2. NLnet Restack

- **Funder / program:** NLnet Foundation, Restack.
- **Link:** nlnet.nl/restack
- **Deadline:** 2027-01-03 12:00 CET hard deadline; later windows in odd
  months (the research notes 2027-05-03 as the next cycle).
  [VERIFY: nlnet.nl/restack]
- **Typical award:** €5k–50k first grant, scale-up possible. [VERIFY: nlnet.nl/restack] `[OWNER: our ask]`
- **Candidate project:** open mail/messaging infrastructure (SMTP/IMAP/JMAP
  bridge to a Nostr relay, mesh transport, audit). **Frame it as mail and
  messaging infrastructure, never as AI agents**; the research notes that
  AI-related proposals are excluded unless they clear the funder's threshold
  (>1M users). [VERIFY: nlnet.nl/restack eligibility]
- **Fit:** High if the European dimension is solved: a Horizon Europe
  eligible team receiving at least 60% of the budget. `[OWNER: EU partner or contractor]`
  Exceptional-quality cases are documented instead.
- **Requirements checklist:**
  - [ ] European dimension documented (partner or contractor letter)
  - [ ] Non-AI infrastructure framing
  - [ ] Public repository and milestones
  - [ ] Budget in EUR, including a security-audit line
  - [ ] Standardisation and packaging deliverables named
  - [ ] `[OWNER: budget]`
- **Draft short answer:**

  > Dirgha Mail is an open, self-hostable mail daemon for machines: standard
  > mail interfaces on the local host bridged to a Nostr relay and offline
  > mesh transports, with self-certifying `did:key` identity and a
  > key-transparency log. We are asking `[OWNER: amount]` to
  > `[OWNER: period]` of work on interoperability, a public conformance test
  > suite, standards documentation and an external security review. All
  > deliverables will be public under Apache-2.0/MIT at
  > `[OWNER: public repository URL]`. `[OWNER: EU partner and 60% split]`

Status: draft - not submitted

## 3. Spiral

- **Funder / program:** Spiral (Bitcoin and open-source AI grants).
- **Link:** spiral.xyz/grants · grants@spiral.xyz
- **Deadline:** Rolling. [VERIFY: spiral.xyz/grants]
- **Typical award:** $100k over 12 months plus travel. [VERIFY: spiral.xyz/grants] `[OWNER: our ask]`
- **Candidate project:** Dirgha Mail and Dirgha Pay (postage, Cashu/Lightning
  rails, escrow) plus hardware-attested identity.
- **Fit:** High. Open-source Bitcoin and AI infrastructure with a working
  prototype and a clear public-good angle.
- **Requirements checklist:**
  - [ ] Detailed 12-month proposal with milestones
  - [ ] Prototype the reviewer can run
  - [ ] Under-one-minute human video
  - [ ] References (bonus)
  - [ ] Budget and deliverables
  - [ ] `[OWNER: recipient entity]`
- **Draft short answer:**

  > We are building sovereign mail and payments for autonomous machines:
  > machine-readable inboxes with `did:key` identity and key transparency,
  > paid inbox and postage rails over Cashu/Lightning, and dual-signature
  > escrow so an agent never holds a whole balance. We are asking
  > `[OWNER: amount]` over `[OWNER: months]` to `[OWNER: scope]`. The
  > prototype is at `[OWNER: public URL]`; milestones and budgets are in the
  > attached proposal. `[OWNER: why Bitcoin rails matter here]`

Status: draft - not submitted

## 4. OTF Internet Freedom Fund

- **Funder / program:** Open Technology Fund, Internet Freedom Fund
  (concept note, then full proposal).
- **Link:** opentech.fund
- **Deadline:** Rolling concept note; two-stage review.
  [VERIFY: opentech.fund]
- **Typical award:** $10k–900k up to 24 months [VERIFY: opentech.fund];
  the ideal range is $50k–200k over 6–12 months [VERIFY: opentech.fund].
  `[OWNER: our ask]`
- **Candidate project:** censorship-resistant mesh mail (Nostr relay plus
  LoRa/LAN sidecars, metadata-private queue tags) with named at-risk users
  and an implementing partner.
- **Fit:** Medium-high if the proposal names real at-risk beneficiaries and
  partners; generic ICT4D framing scores low.
- **Requirements checklist:**
  - [ ] Named at-risk user group
  - [ ] Implementing partner or pilot plan
  - [ ] Shutdown-resilience and metadata-privacy story
  - [ ] Budget and 12-month plan
  - [ ] `[OWNER: partner]`
- **Draft short answer:**

  > Internet shutdowns and platform censorship cut communities off from
  > communication exactly when it matters most. Dirgha Mail is an offline-
  > capable, self-certifying mail system for machines and people: messages
  > move over Nostr relays when the network exists, and over local mesh
  > transports when it does not, with metadata-minimising envelopes and a
  > verifiable record. We are asking `[OWNER: amount]` over
  > `[OWNER: months]` to work with `[OWNER: partner]` and serve
  > `[OWNER: at-risk group]`. `[OWNER: pilot geography]`

Status: draft - not submitted

## 5. OpenSSF Alpha-Omega

- **Funder / program:** OpenSSF, Alpha-Omega.
- **Link:** alpha-omega.dev
- **Deadline:** Q1 window 2027-01-01 to 2027-01-31; then quarterly (the
  research notes a Q2 window in April). [VERIFY: alpha-omega.dev]
- **Typical award:** typically $50k–100k. [VERIFY: alpha-omega.dev]
  `[OWNER: our ask]`
- **Candidate project:** independent crypto/daemon audit plus CI, fuzz and
  SBOM hardening for the mail daemon and the policy gate.
- **Fit:** Medium. Security work on an open daemon is a direct fit once the
  project has public adoption; the application needs a threat model and a
  measurable security plan.
- **Requirements checklist:**
  - [ ] Public repository
  - [ ] Threat model (see `docs/security/OVERVIEW.md`, `SECURITY.md`)
  - [ ] Measurable security deliverables (audit scope, fuzz targets, SBOM)
  - [ ] Adoption or dependency evidence
  - [ ] Audit RFP and vendor quotes
  - [ ] `[OWNER: adoption evidence]`
- **Draft short answer:**

  > Dirgha is an open agent runtime with a deterministic policy gate and
  > offline-verifiable receipts. We are asking `[OWNER: amount]` for an
  > independent audit of the mail daemon's crypto and message parsing, plus
  > fuzzing, SBOM and CI hardening. The threat model and current limitations
  > are public at `[OWNER: URL]`, and every deliverable maps to a measurable
  > artifact: audit report, fix log, fuzz corpus and green CI matrix.
  > `[OWNER: adoption evidence]`

Status: draft - not submitted

## 6. FOSS United Grants (India)

- **Funder / program:** FOSS United, grants (India).
- **Link:** fossunited.org
- **Deadline:** Rolling. [VERIFY: fossunited.org grants page]
- **Typical award:** up to ₹6 lakh. [VERIFY: fossunited.org grants page]
  `[OWNER: our ask]`
- **Candidate project:** Dirgha maintainer time in India on the mail and
  kernel modules. `[OWNER: confirm scope]`
- **Fit:** High and low-friction: an Indian FOSS project asking for a small
  first grant while larger funders review.
- **Requirements checklist:**
  - [ ] Simple project plan
  - [ ] Budget in INR
  - [ ] Public repository
  - [ ] `[OWNER: bank/entity details]`
- **Draft short answer:**

  > Dirgha is an open-source agent runtime and trust kernel built in India,
  > with deterministic policy enforcement, sandboxed execution and offline-
  > verifiable receipts, plus a machine-mail module on Nostr. We are asking
  > for `[OWNER: amount]` to fund `[OWNER: months]` of maintainer time on
  > `[OWNER: scope]`. Deliverables are public commits, tests and documentation
  > at `[OWNER: repository URL]`, reported in a short final note.
  > `[OWNER: why this matters in India]`

Status: draft - not submitted

## Shared preparation before any submission

- [ ] Owner approves which repository/module each application covers.
- [ ] Owner records the two-minute and under-one-minute human videos.
- [ ] Owner collects two references with emails.
- [ ] Owner confirms ask amounts and budgets (USD, EUR and INR as needed).
- [ ] Claim-to-evidence map reviewed against
      [`EVIDENCE-PACK.md`](EVIDENCE-PACK.md).
- [ ] One funding ledger so no milestone is billed twice.
- [ ] Deadline [VERIFY] items re-checked on funder pages.
