# Governance

Dirgha is a small open-source project today, and this document describes the
model that is actually in place rather than one we hope to grow into.

## Current model

- **Maintainer.** Salik Shah is the maintainer and final decision-maker for the
  repository (a benevolent-maintainer model).
- **Proposals.** Contributors propose changes through GitHub issues and pull
  requests.
- **Day-to-day changes.** Small, reversible changes use lazy consensus: if no
  maintainer or contributor raises an objection on the issue or pull request,
  the change can merge once review and CI pass.
- **Architecture, security and licensing.** The maintainer makes the final
  decision on architecture changes, security-sensitive changes and licensing
  questions. Those decisions are not settled by a simple vote.

## How decisions are recorded

- **Issues and pull requests.** Most decisions live in the issue or pull request
  where they were made, with the reasoning in the discussion and the result in
  the merged change.
- **ADRs.** Larger architectural decisions are recorded as short Architecture
  Decision Records under [`docs/adr/`](docs/adr/) or
  [`docs/architecture/`](docs/architecture/).
- **Releases.** Release notes and the changelog record user-visible changes.

## Maintainers and code ownership

New maintainers are invited by an existing maintainer after a sustained record
of trusted contributions (code, review, docs, triage or security work), good
judgement on the project's rules and reliable follow-through. There are no
fixed quotas or committee titles.

Code ownership lives in [`CODEOWNERS`](CODEOWNERS). Ownership means a reviewer
is expected to look at changes in that area; it does not override the
maintainer's final decision on architecture, security or licensing.

## Release authority

The maintainer owns release authority: versioning, tagging, publishing to npm,
signing release artifacts and updating the changelog. The release process is
documented in [`CONTRIBUTING.md`](CONTRIBUTING.md).

## Security decisions

Security reports and security decisions stay private until coordinated
disclosure. Do not open a public issue for a vulnerability; follow
[`SECURITY.md`](SECURITY.md). Disclosure timing depends on severity,
reproducibility and fix availability, and is coordinated with the reporter.

## Licensing and contributions

- The project is licensed under the [Apache License 2.0](LICENSE).
- There is **no CLA**. Contributions are accepted under Apache-2.0.
- Every commit must be signed off with `git commit -s` to certify the
  [Developer Certificate of Origin](https://developercertificate.org/).

## Path to more shared governance

As the contributor count grows, the maintainer intends to move incrementally
toward shared governance: first adding maintainer review areas and documented
review rotations, then delegating release and triage duties to trusted
maintainers, and eventually adopting an explicit multi-maintainer decision
process for architecture and security if the contributor base justifies it.
Any change to this model will be made in a public pull request against this
file.
