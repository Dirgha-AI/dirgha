# Coordinated vulnerability disclosure — Dirgha

<!-- evidence: scripts/__tests__/release-truth.test.mjs -->

> **Private reporting route.** Do **not** report a vulnerability through a
> public GitHub issue. Report privately as described in §1. This page
> copies the route, targets and bounds from the repository's existing
> security policy (`SECURITY.md`); where the policy is silent, the gap is
> stated rather than filled.

## 1. Report privately

- **Address:** `hello@dirgha.ai` with the subject line containing
  `SECURITY`. (`SECURITY.md` §1; `README.md` "Contact and security
  reports".)
- Keep the subject and contents of the report out of public threads,
  forks, or chat rooms until a fix and an advisory (if any) are published.
- Include: affected version (see §2), platform, steps to reproduce,
  observed vs expected behaviour, and the impact you believe applies.
  Redact secrets from logs before sending.
- There is no published bug-bounty or paid-programme route in this tree.
  Do not treat a report as a bounty engagement unless one is published.
- If you do not receive an acknowledgement inside the target in §3, resend
  the report once. Do not escalate publicly to force a response.

## 2. Supported versions

| Version line | Status (per this repository) |
|---|---|
| Current release (see `CHANGELOG.md`: `2.2.10`, 2026-12-30) <!-- claim: version=2.2.10 --> | **Supported.** Security fixes ship here. Release artefacts are the npm package, cross-platform native-host binaries and the WASM gate, each with SHA-256 checksums, SBOMs and keyless signatures (`.github/workflows/publish.yml`). |
| Older `2.1.x` releases (see `CHANGELOG.md`) | **No separate support window is published in this tree.** The repository documents fixes on the current release and does not promise backports to older releases. If you cannot upgrade, say so in the report and state the exact version you are on; maintainers will confirm whether your build is affected. |
| Source builds (`npm ci && npm run build` from a checkout instead of the npm release) | Supported **only** at a tagged release commit. Builds from untagged commits are not covered by the release verification (checksum / SBOM / signature pipeline) and should be treated as unsupported for security purposes. (`README.md` "Install".) |
| Anything outside this repository (forks, unofficial mirrors) | Not covered by this policy. |

> **Known gap.** This repository does not publish a version support
> window (for example "N-1 months" or an LTS policy). That window should
> be published by the maintainers; until then, treat only the current
> release as supported and confirm older-version support in the report
> itself.

## 3. Response targets

Per `SECURITY.md` §1, the response targets are acknowledgement within 48 hours and a remediation status update within 14 days.

| Step | Target |
|---|---|
| Acknowledgement | within 48 hours of receipt |
| Remediation status update | within 14 days |
| Patch, CVE, and CSAF publication | **No fixed deadline is guaranteed.** Timing depends on severity, reproducibility, and maintainer capacity. |

What these targets cover: acknowledgement of receipt and a status update
on remediation. They do not promise a fix date, a public advisory on a
schedule, or compensation. If a report is ruled out of scope or a
duplicate, the acknowledgement should say so.

## 4. How a report is handled (observed behaviour, not a promise)

1. The report is read privately, the affected build is confirmed against
   the cited version, and any advisory in `SECURITY.md` §4 that already
   records the issue is checked (the register lists open items with
   reachability analysis; scanners will keep reporting those items until
   follow-up work lands).
2. Scope is judged from exploitability and reachability in the shipped
   build — the register's own standard — not from the theoretical reach
   of a dependency present in a lockfile.
3. A fix ships in a later release; the register and release notes record
   the outcome. The version support rule in §2 applies to the patched
   build.
4. Credit and publication follow the researcher's preference where the
   report turns out to be a genuine vulnerability in scope. If you are
   unsure whether something is in scope, report it privately and ask.

This section summarises the handling the repository's own artefacts
describe. It is not a contractual SLA and creates no entitlement to a
bounty, a public advisory, or a fix timeline.

## 5. Safe-harbour wording for good-faith security research

The following wording is the intended safe-harbour statement for
researchers acting in good faith. It is provided so reviewers can state
expectations in contract language. It is a maintainer-intended statement
of practice, not legal advice, and does not bind any regulator or
third party.

> **Good-faith research safe harbour.** The maintainers of this project
> will not pursue legal action (including under anti-type statutes,
> computer-misuse law, or terms-of-service prohibitions) against a
> researcher who, acting in good faith to identify a vulnerability in
> the current release of this software, agrees to the following:
>
> 1. **Scope.** Test only against the current release of this repository
>    and, where the researcher is an operator, their own deployment of
>    it. Do not target other parties' deployments, credentials, or data.
> 2. **Necessity and minimality.** Test only to the extent necessary to
>    confirm the vulnerability. Stop when the impact is confirmed.
> 3. **Privacy and integrity.** Do not access, retain, modify, delete, or
>    exfiltrate data, accounts, or systems beyond what is necessary to
>    confirm the issue. Do not access data belonging to any other party.
> 4. **No disruption.** Do not degrade availability, send non-targeted
>    traffic, use destructive or denial-of-service techniques, or
>    automate at a volume that burdens the service.
> 5. **Disclosure.** Report the vulnerability privately via §1 without
>    delay after confirmation, avoid public disclosure until a fix is
>    available or the maintainers agree to publication, and cooperate in
>    good faith on the response targets in §3. If a researcher breaches
>    a condition above, this safe harbour does not cover that conduct.
> 6. **Good faith.** No social engineering, phishing, physical intrusion,
>    or use of pretext beyond the technical test itself.

A researcher who unintentionally touches data in the course of a test
should stop, avoid further use, and report the accidental contact along
with the findings. That honesty is treated as good faith, not as a
breach, provided the other conditions are met.

## 6. Reporting a scanner finding instead

Open advisories are tracked with reachability and deferral rationale in
`SECURITY.md` §4, re-verified against lockfiles at each release. If you
believe a reachability assessment there is wrong — for example, that a
claim of nil reachability is too generous — report it through §1 rather
than filing a public issue, so the evidence can be re-checked before it
is re-labelled. (`SECURITY.md` §4, closing note.)
