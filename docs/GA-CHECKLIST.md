# Mobile GA Checklist (Android)

<!-- evidence: mobile/src/a11y/labels.test.ts -->

Release checklist for the Android general-availability build of the Dirgha
mobile shell. Every gate below is either automated in `mobile/src` or a manual
device pass with a recorded result. Nothing ships on "looks fine": a gate is
green only with evidence attached.

No crash backend is bundled. The observability layer is transport-agnostic:
the app injects a sink at build time, and without one the adapter reports
itself unavailable instead of pretending telemetry flows
(`UnavailableCrashSink`). See `mobile/src/observability/`.

## 1. Release gates (automated)

| Gate | Threshold | Source of truth |
|---|---|---|
| Crash-free sessions | **>= 99.5%** | `evaluateReliabilityGate` over session records |
| ANR rate | **< 0.5%** (exactly 0.5 fails) | same |
| Session evidence | >= 100 sessions | same, `minSessions` |
| Push delivery -> ack latency | **p95 <= 10 s** | `evaluatePushSlo` over delivery records |
| Push samples | >= 20 | same |
| Rollout decision | `advance` / `hold` / `halt` | `RolloutController.evaluate` |

Gates fail closed: zero sessions is a failure, not a pass. A crash-free rate of
exactly 99.5% passes; an ANR rate of exactly 0.5% fails.

Run the automated suite:

```bash
cd mobile
npm test          # node --test src/observability/*.test.ts src/a11y/*.test.ts
npm run typecheck # tsc -p tsconfig.json --noEmit
```

The suite plants a regression on purpose (one extra crashed session, two slow
pushes) and asserts the gate flips to failing, so a broken threshold cannot
pass quietly.

## 2. Staged rollout

Stages (Google Play): `internal` -> `closed-testing` -> `production-5` ->
`production-20` -> `production-50` -> `production-100` (percent of production
users). The controller enforces the ladder; it never skips a stage.

Advance only when **all** of the following hold for the current stage:

- [ ] Crash-free and ANR gates pass with enough sessions.
- [ ] Push approval p95 is within budget (when push evidence exists).
- [ ] The stage observation window has elapsed (recommend 24-48 h; set
      `minStageDurationMs` explicitly).
- [ ] No open blocker from the store/privacy or accessibility sections.

Halt immediately (`RolloutController` latches `halt`) when:

- [ ] Crash-free < 99.5% or ANR >= 0.5% on sufficient evidence.

A halt is sticky: a later lucky sample cannot resume the rollout. Halt the Play
release to 0%, fix or roll back, then `reset()` and start the ladder again. A
push SLO breach holds rather than halts; a data drought holds.

## 3. Observability contract

- [ ] Sink injected by the app; default is `UnavailableCrashSink` and the
      status reads `disabled` with a reason (`sink-unavailable`,
      `consent-unknown`, `consent-denied`).
- [ ] Nothing is captured unless consent is `granted`.
- [ ] Event budget per session is bounded (`maxEvents`, default 100); stack
      frames bounded (default 12); breadcrumbs bounded (default 50) with
      per-entry data capped.
- [ ] Redaction runs before anything leaves the device: e-mail addresses,
      phone numbers, bearer/API tokens, JWTs, home-directory paths and
      credential-named keys. No prompts, responses, file contents or key
      values are captured.
- [ ] No user, device or session identifiers are attached to events.
- [ ] A throwing or rejecting sink never crashes the app (covered by tests).
- [ ] Funnel counters accept only the fixed stage list and opaque session
      ids; snapshots expose counts and ratios only.

## 4. Store listing, privacy and data safety

- [ ] Data safety form matches what the app actually sends: crash
      diagnostics and performance data only, no location, contacts, messages,
      health, financial info, or personal identifiers; encrypted in transit;
      deletion path documented.
- [ ] Privacy policy URL live and linked from the listing and in-app.
- [ ] Permissions are the minimum: network access, push notifications
      (requested in context, with an in-app inbox fallback when denied).
      No background location, contacts, microphone or storage unless a shipped
      feature needs it and the form declares it.
- [ ] Account/data deletion route described (in-app and web).
- [ ] Content rating questionnaire completed; ads declaration set; target
      audience declared (not child-directed).
- [ ] Target SDK meets the current Play requirement; app bundle (`.aab`)
      signed with the release key; Play App Signing enabled.
- [ ] Version code bumped once per upload; version name matches the release.
- [ ] Listing assets: title, short/full description, icon, feature graphic,
      phone screenshots, tablet screenshots if tablets are claimed.
- [ ] App links / deep-link association verified on a real device.
- [ ] No secrets in the bundle (`server.url` is not used in production; the
      console is bundled locally).
- [ ] Privacy manifest / backup rules exclude tokens and cached transcripts.
- [ ] Pre-launch report reviewed (crashes, ANRs, accessibility, security).

## 5. Accessibility pass (TalkBack / Switch Access)

Automated (unit-tested in `mobile/src/a11y/labels.test.ts`):

- [ ] Every interactive control has a non-empty accessible name.
- [ ] Roles come from the known set; unknown roles are errors.
- [ ] Duplicate labels on one screen are flagged (ambiguous for TalkBack).
- [ ] Touch targets >= 48dp (Android); hints never repeat the label.
- [ ] Status surfaces are live regions; decorative images carry no label.

Manual on a device:

- [ ] TalkBack: focus order follows reading order; no focus traps; every
      control announces name, role and state; checked/disabled changes are
      announced.
- [ ] TalkBack: the approval sheet is a dialog with a title, the decision
      result is announced, and the error path is announced (not just coloured).
- [ ] TalkBack: no gesture-only action; every gesture has a visible control.
- [ ] Switch Access: scan groups reach every control; the order is stable;
      two-step confirm is operable.
- [ ] Font scale 200% and display size large: no clipped labels or buttons.
- [ ] Colour is never the only signal; contrast meets WCAG AA.
- [ ] Reduced motion honoured; no flashing content.
- [ ] Keyboard (external) reaches all controls; focus ring visible.

## 6. Device pass before 100%

- [ ] Fresh install, upgrade over the previous version, and uninstall/reinstall.
- [ ] Cold start with no network shows the offline shell, not a blank screen.
- [ ] Push permission granted, denied and later granted from settings.
- [ ] Approval round-trip: push -> tap -> sheet -> biometric (or honest
      unavailable) -> decide -> ack; double tap does not double-decide.
- [ ] Process death and restore; rotation; dark theme; RTL locale.
- [ ] Deep links from a cold start and from a running app; unknown links
      rejected.
- [ ] Low-memory and low-battery behaviour; no ANR on a mid-range device.
- [ ] Logcat: no tokens, prompts or personal data in release logs.

## 7. Evidence log

Record for each upload: version code, stage, dates, sessions/crashes/ANRs,
push p95, a11y pass owner, and the decision (`advance` / `hold` / `halt`) with
reasons. Keep it with the release ticket.

## Honest limits

- Crash/ANR numbers here are computed from session fixtures and device data;
  the repository does not ship a crash backend or collect anything by itself.
- iOS distribution is out of scope for this checklist.
