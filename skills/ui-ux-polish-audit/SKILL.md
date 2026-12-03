---
name: ui-ux-polish-audit
description: First-run and visual QA checklist covering time-to-first-value, empty states, contrast, responsive viewports, and dead controls
version: 1.0.0
platforms: [cli, daemon, gateway, acp]
triggers:
  keywords: [ui polish, ux audit, first-run, onboarding, visual qa, responsive]
---

# UI/UX polish audit

Use this checklist before a user-facing surface is called finished: a CLI first
run, a desktop shell, a web console, a TUI, or a settings screen. The audit is
evidence-based. Record what was opened, at which viewport, and what was seen.
"Looks good" is not a result.

## 1. Time to first value

Measure the path from launching the product to the first useful outcome. Target
under 60 seconds for a local tool, and never hide the value behind an account
wall when the work can happen locally.

- Launch works from a clean environment with no prior config.
- The first screen states what the product does in one sentence.
- A working example is visible or one command away.
- No mandatory wizard before the first useful result.
- Credentials are requested only when a feature actually needs them, and the
  prompt explains why.
- Failure on first run produces a recovery step, not a stack trace alone.

Record the measured seconds and the exact steps. If the path requires reading
documentation, count that time too.

## 2. Empty states and onboarding

Every empty surface needs a job. An empty state should say what belongs here,
why it is empty, and the single best next action.

- No blank panes with no explanation.
- One primary action per empty state, not a menu of five.
- Sample content or a safe example is offered where it helps understanding.
- Progress is visible for anything longer than a moment.
- Success is confirmed in place, not only in a log file.
- Copy explains the concept in user terms, not internal names.

## 3. Visual quality

Check the rendered surface, not only the source.

- **Contrast:** body text meets 4.5:1; large text meets 3:1. Verify with a
  contrast tool against the actual background, including hover and disabled
  states.
- **Focus:** every interactive element has a visible focus indicator that does
  not rely on colour alone.
- **Hit targets:** pointer targets are at least 24 by 24 pixels with adequate
  spacing.
- **Hierarchy:** one clear primary action per view; secondary actions are
  visibly secondary.
- **Spacing and alignment:** a consistent scale is used; nothing touches the
  viewport edge without padding.
- **Typography:** line length stays readable; no clipped, overlapping, or
  truncated labels at the supported sizes.
- **Motion:** transitions respect reduced-motion preferences and never block
  input.
- **Themes:** light and dark modes both pass contrast; images and charts remain
  legible in both.

## 4. Responsive viewport sanity

Test at the narrowest supported width, a mid width, and a wide width. For web
surfaces that usually means 320, 768, and 1440 pixels. For desktop windows,
resize to the minimum allowed size and to a maximised size.

- No horizontal scroll unless the content is genuinely tabular.
- Navigation remains reachable at the narrow width.
- Dialogs fit the viewport and scroll internally when needed.
- Long strings wrap or truncate with an accessible full value.
- Layout does not shift after fonts or images load.
- Touch and keyboard paths both work at every width.

Record a screenshot or terminal capture per width, plus the command used.

## 5. Dead controls and production honesty

Every visible control must do something real in the mode being shipped.

- No button without a handler, no menu item that leads nowhere.
- No mock data, placeholder response, or stub endpoint reachable in production.
- Demo or simulation output is labelled as such and cannot be mistaken for a
  real result.
- Disabled controls explain why they are disabled.
- Loading states terminate; no spinner without a timeout or error path.
- Error messages name the failed action and the recovery step.
- Destructive actions confirm and can be undone where feasible.
- Keyboard shortcuts shown in the UI are implemented and documented.
- Feature flags and environment gates are verified in the production build,
  not only in development.

## 6. Audit report

Return a short table with one row per check: area, what was tested, evidence
(command, screenshot, or capture), and pass or fail. List every failure with
the file or screen and a concrete fix. Do not average failures into a score, and
do not mark an area as passing because it was not tested.
