# Keyboard and target-size evidence

Round 4 measures the real desktop `App` in Chromium with deterministic local
runtime fixtures, production React code, CSS and fonts. No component gallery,
live provider or simulated keyboard result is substituted for the application.
This is bounded browser evidence, not a WCAG conformance certificate.

The raw report is [report.json](../evidence/keyboard/round4/report.json). Its
eight PNGs are in `screenshots/` beside it. The report's `status` is authoritative;
a passing checked-in report has no failed assertions, actual keyboard outcomes,
target or protocol measurements, evidence-integrity checks, browser errors,
page errors, interrupted scenarios or minimum-evidence gates. The report retains
raw target rectangles, effective clipping, hit ownership, focus paint, native
key delivery and assertions rather than exposing only summary counts.
When a native key opens a Dialog, activation waits for its visible modal to
contain actual DOM focus; focus observation therefore cannot race, or try to
escape, the real focus trap. Native key input is never replaced by programmatic
activation or focus manipulation outside those explicit measurement probes.

## Reproduce

Use the locked `desktop/package-lock.json` dependencies and `/usr/bin/chromium`.
Run from the repository root with a writable temporary directory:

```sh
TMPDIR=/data/tmp npm --prefix desktop run build:web
TMPDIR=/data/tmp npm --prefix desktop run test:ux:round4:keyboard
TMPDIR=/data/tmp npm --prefix desktop run evidence:ux:round4:keyboard
```

The last command writes `docs/evidence/keyboard/round4/report.json` and replaces
its neighboring `screenshots/` directory only from that execution. It does not
copy screenshots or report fragments from other runs. Keep failed exploratory
reports outside the published evidence directory:

```sh
TMPDIR=/data/tmp node desktop/scripts/round4-keyboard-evidence.mjs \
  --run --output /data/tmp/round4.json
TMPDIR=/data/tmp node desktop/scripts/round4-keyboard-evidence.mjs \
  --run --states '^ordinary-desktop$' --output /data/tmp/round4-ordinary.json
```

Noncanonical reports use a report-specific sibling, so `/data/tmp/round4.json`
writes `/data/tmp/round4.screenshots/`, not the canonical `screenshots/` folder
or another report's images. Each capture still records relative paths and hashes
resolved beside its own report. Preserve the complete pair before any later
replay; do not reuse a shared image directory across runs.

`--states <regular-expression>` is diagnostic only: a subset deliberately fails
the five-scenario minimum-evidence gate. `--run` is mandatory for capture;
invalid CLI arguments and incomplete harness requests fail closed. Run
`--help` for usage. Verify the committed report and screenshots without building,
launching a browser, changing sources or writing report artifacts:

```sh
node desktop/scripts/round4-keyboard-evidence.mjs \
  --report-only --input docs/evidence/keyboard/round4/report.json
```

This verifies the source files, exact tracked patch against the recorded capture
commit, both production and fixture bundle manifests, screenshots and evidence
relationships. It does not build, launch Chromium or write artifacts. Materialize
the captured, git-ignored `desktop/dist/` beside the exact committed source: its
hashes and sizes are recorded, but its bytes must be copied from the capture into
a detached verification checkout. Missing or changed local build bytes fail;
do not substitute a rebuild or another commit's bundle. Playwright loads only in
capture mode. Canonical reports retain their `screenshots/` directory when the
same committed source is relocated into a detached checkout; the absolute
checkout prefix is not part of screenshot identity. After commit, newly added
source files remain covered by their recorded byte digests; the verifier does
not include them in the captured patch.
The source invocation excludes the entire evidence output on both sides of its
Git comparison, so a report committed after the capture cannot become an
unbound application source at read-only verification. Subsequent source or
artifact edits outside that report-and-screenshot directory fail the check.
A failed report, altered evidence, or an unsupported report format exits nonzero.
It does not alter the committed report's original capture claims.

Build `desktop/dist/web-build.json` with the **ordinary web build**, not
`build:tauri`. The runner separately builds `desktop/keyboard-evidence.html` into
a temporary directory, serves the resulting real-App fixture over loopback and
removes its browser, server and build-directory resources when finished. It
checks document and fixture readiness, specifically recorded scenario/screenshot
bindings, and the digest of every served fixture resource. Other hostnames are
blocked. Error-console output, uncaught page errors, local asset failures,
missing source/build identity, nonunique screenshots, changed sources,
unconsumed focus comparisons and incomplete evidence fail the report.

## Actual keyboard protocol

The runner uses native Chromium CDP input, not synthetic JavaScript
`KeyboardEvent` dispatch, OS input spoofing or direct programmatic clicks.
`Tab`, `Shift+Tab`, arrows, `Home`, `End`, `Enter`, `Space` and `Escape` have raw
CDP `keyDown`/`keyUp` dispatches plus the delivered trusted browser events.
`rawKeyDown` is used for non-text keys; text-producing activation uses `keyDown`.
Modifiers and virtual key codes are included in the raw record. A CDP return,
a trusted event alone, or a screenshot alone does not prove the application
response.

Each meaningful operation binds its real target before and after the key to the
expected role, focus identity, expansion, disclosure, selection or dialog state.
A visible in-viewport `:focus-visible` indicator is compared with the actual
unfocused paint of the element or its associated ancestor. After native input,
the browser's real scroll owners must remain stationary across animation
frames before focus geometry, targets or screenshots are recorded; this waits
for the Inspector's intentional smooth selected-tab reveal instead of sampling
a moving tab strip. The temporary focus
comparison restores focus before the next real key; it cannot create a focus
ring on the production body. All focus comparisons must have one valid consumer.

Nonmodal full-walk endpoints are recorded as browser/body boundaries, not made
into a synthetic JavaScript focus trap. Every ordinary shell control is visited
in native forward and reverse order. Actual dialog containment, wrap and opener
restoration are measured separately. The focused Settings heading is recorded
when it is the real initial fallback; the following modal ring reaches all its
sequentially reachable controls.

## Measured matrix

| Scenario | Real-App fixture and viewport | Measured behavior and screenshots |
| --- | --- | --- |
| `first-run` | `onboarding`, light, 1440×900 | No-provider shell, full forward/reverse Tab traversal with native document boundaries, focus paint and target geometry; `first-run-light-1440x900`. |
| `provider-recovery` | `onboarding`, light, 1440×900 | Configure the empty-provider Agent section through the keyboard; full Settings and nested custom-provider editor traversal; no-Save draft rejection; Escape closes each dialog individually and restores openers; Agent and editor screenshots. |
| `ordinary-desktop` | `artifacts`, light, 1440×900 | Measured 900→1400→900 px Session-list growth with the footer pinned to the allocated bottom; full shell Tab traversal, project disclosure via Enter without accidental Session activation, focus and targets; shell and expanded-project screenshots. |
| `inspector-tabs` | `artifacts`, light, 1440×900 | Keyboard-open Inspector; roving arrows, Home/End and Space selection; Settings targets, containment and Escape restoration; Artifacts and Settings screenshots. |
| `session-overflow` | `round4-overflow`, light, 1280×900 | Expand/collapse the real Session tree, inspect collapsed/expanded targets, roving Home/End/arrows, Enter selects keyboard-08 without arrow-only selection, opening preserves tree focus, and Settings restores focus; `session-overflow-1280x900`. |

Eight target-scope records cover onboarding, Agent Settings, nested provider
editor, ordinary shell, selected-artifacts shell, ordinary Settings and the
collapsed and expanded Session tree. `ordinary-desktop.tallWindowLayout` also
records the actual session list, scroll viewport and footer rectangles before,
during and after the real tall-window resize. Both the list and its scroll
viewport must consume the additional 500 CSS px and restore to their original
size; the cap that stranded that space below a short list fails this check. It
adds no target scope, key event or screenshot. Minimum target counts protect
against an
empty or disconnected subset. Screenshot binding checks require each expected
ID, fixture, document scene and viewport exactly once. The actual checked-in
report's `summary` contains final totals; do not reuse exploratory totals.

Runtime inputs come from `desktop/src/screenshot/Round4KeyboardFixture.tsx` and
the checked-in screenshot runtime. The overflow input is eight deterministic
Sessions through the production tree, not a replacement control. No credential
is filled, saved, transmitted, verified or probed. Canceling the unchanged
provider draft restores the still-unconnected state; it is not a successful
connection demonstration.

## Target geometry and effective visibility

The 24×24 CSS-pixel minimum is recorded in `normativeProcedure`; fractional DOM
geometry is retained rather than rounded into a pass. At DPR 1, one CSS pixel
equals one device pixel in this execution.

- **Direct pass**: both measured target dimensions are at least 24 CSS pixels.
  A real, nonempty, visible hit area must remain after effective ancestor
  clipping, viewport boundaries, fixed-containing-block handling and occlusion
  checks. Merely having a large inaccessible box elsewhere does not pass.
- **Spacing exception**: for an undersized target, the centered 24-pixel-diameter
  circle misses every other co-visible peer's actual target or its own required
  circle. The minimum clearance to **every** peer is retained. A distant peer,
  rounded corner, overlap, clipped rectangle or offscreen rectangle cannot hide
  a collision.
- **Inline**: only an actual surrounding text range qualifies, not a control row
  or bare whitespace.
- **Equivalent candidate**: same-name controls remain review candidates, not
  automatically proven equivalent operations or geometry passes.
- **User-agent exception**: not inferred merely from native appearance and not
  claimed by this run. Essential presentation is not claimed either.

`targetMatters` records targets and co-visible peers, actual effective hit boxes,
clipping/occlusion/hit ownership, exclusions, spacing peers and protocol errors.
`summary.targetControls` sums all measured target scopes. Direct-size counts and
exception classifications are reported independently. Missing geometry and
unresolved measurement problems fail rather than being discarded.

## Reproducibility and scope limits

The report includes the branch, commit and merge base, digest of the exact
tracked source patch, hashes of untracked evidence sources, harness and fixture
hashes, the ordinary production build manifest and independently built fixture
bundle manifest. Browser resource bodies are compared with those build bytes.
The published evidence directory is excluded from the source patch so adding
its output does not recursively change the source digest. These hashes are
provenance, not a cryptographic signature.

The recorded browser is Chromium 154.0.8037.57 on Linux at DPR 1, in light theme.
The production web App is measured, not a native Linux desktop shell, Windows,
macOS, other browsers, mobile browsers, IME or native select popup. These results
do not establish assistive-technology behavior, touch or pointer compliance,
painted-pixel contrast, other color themes or whole-desktop WCAG conformance.
Check the report's `limitations` for the exact observations and keep separate
contrast/axe and platform evidence separate from this keyboard/geometry result.

The offline harness tests cover actual browser-input rejection, target-spacing
negative controls, fixed-layer clipping, missing/foreign screenshots, exact
scenario bindings, invalid arguments and report/source integrity. The optional
live harness test requires explicit opt-in and is not an offline substitute for
the full five-scene report.
