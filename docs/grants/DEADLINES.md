# Deadlines calendar

**Status: draft for owner review; nothing has been submitted.** Dates are
copied from the 2026-12-19 grant research and are marked `[VERIFY]` because
funder calendars change. Re-check every `[VERIFY]` line on the funder's page
before planning around it. This is a calendar of intentions, not a record of
submissions.

## Assume-verify legend

- `[VERIFY]` — the date, amount or window came from research and must be
  confirmed on the funder's page before it is trusted.
- `OWNER` marker (bracketed) — only the owner can decide or supply this.
- A program with no dated deadline is **rolling**: submit when the dossier is
  ready, not when a calendar says so.

## Calendar

| Program | Next deadline | Type | Confidence | Owner action |
|---|---|---|---|---|
| OpenSats Nostr Fund | 2027-01-01 to 2027-02-28 | Window | [VERIFY: opensats.org/apply] | Approve public repo, record two-minute video, collect two references; submit early in the window |
| NLnet Restack | 2027-01-03 12:00 CET | Hard deadline | [VERIFY: nlnet.nl/restack] | Decide EU partner/contractor; frame as mail infrastructure; budget in EUR |
| OpenSSF Alpha-Omega | 2027-01-01 to 2027-01-31 | Window | [VERIFY: alpha-omega.dev] | Threat model, audit scope and vendor quotes; submit mid-January |
| Spiral | Rolling | Rolling | [VERIFY: spiral.xyz/grants] | 12-month proposal, prototype link, under-one-minute video |
| OTF Internet Freedom Fund | Rolling (concept note) | Rolling, two-stage | [VERIFY: opentech.fund] | Name at-risk beneficiaries and an implementing partner before writing |
| FOSS United Grants (India) | Rolling | Rolling | [VERIFY: fossunited.org] | Small INR budget and plan; lowest-friction first submission |

## Preparation calendar (now → 2026-12-31)

From the grant research deadline checklist:

- Owner decision: which repository/module each application covers, and
  whether the mail repository can be made public. `[OWNER: decision]`
- Public-release branch, `LICENSE`/`NOTICE`/provenance record.
- Honest `SECURITY.md` and claim-to-evidence map
  (see [`EVIDENCE-PACK.md`](EVIDENCE-PACK.md)).
- Test log on the target commit, Linux and Windows where applicable.
- Two-minute and under-one-minute human videos.
- Two reference letters with contact emails.
- Budgets in USD, EUR and INR as needed.
- One-page and detailed proposals.
- EU partner or contractor letter (NLnet Restack).
- Threat model, audit RFP scope and three vendor quotes.

## Submission order (recommended, not decided)

1. FOSS United (rolling, smallest dossier) `[OWNER: approve]`
2. OpenSats (window opens 2027-01-01) `[VERIFY]`
3. OpenSSF Alpha-Omega (window opens 2027-01-01) `[VERIFY]`
4. NLnet Restack (hard deadline 2027-01-03 12:00 CET) `[VERIFY]`
5. Spiral (rolling) `[VERIFY]`
6. OTF Internet Freedom Fund (rolling concept note) `[VERIFY]`

The order is a proposal from this draft; the owner decides. `[OWNER: final order]`

## Owner actions

- [ ] Re-verify every `[VERIFY]` line on the funder's page.
- [ ] Decide entity and country (India entity vs EU partner) before NLnet.
- [ ] Confirm the ask amount per program and the use-of-funds split.
- [ ] Approve public release of any repository used in a public-commits
      application.
- [ ] Record videos and collect two references.
- [ ] Review each draft in [`SUBMISSIONS.md`](SUBMISSIONS.md), then submit
      personally (or approve an agent to submit).
- [ ] Keep one funding ledger; update it on every submission and decision.

## Never

- Submit a private repository where public commits are required.
- Bill the same milestone to two funders.
- Lead a mail-infrastructure application with AI-agent framing where the
  funder excludes AI.
- Claim audit, certification, customers or production readiness.
- Pitch tokens or speculative assets to a funder that excludes them.
