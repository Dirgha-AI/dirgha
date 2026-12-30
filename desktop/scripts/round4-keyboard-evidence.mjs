#!/usr/bin/env node
/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Round4 production-desktop keyboard and target-size evidence.
 * Uses the real <App>, its deterministic in-memory screenshot fixtures and
 * the installed Linux Chromium. Requires `npm run build:web --prefix desktop`.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import {
  inspectBrowserTargets,
  inspectNativeTabStops,
  measureBrowserTargets,
  FOCUSABLE_SELECTOR,
  ROUND4_TARGET_AUDITOR_FORMAT,
  targetProtocol,
} from "./round4-keyboard-metrics.mjs";
// Reuses the deterministic App fixtures and explicit readiness/no-dev-fallback
// contract of the Round3 production-App browser harness, without running its
// unrelated contrast/sweep scripts or mutating another lane's source cache.

const scripts = path.dirname(fileURLToPath(import.meta.url));
export const desktop = path.resolve(scripts, "..");
export const repository = path.resolve(desktop, "..");
const require = createRequire(path.join(desktop, "package.json"));

/** Every noncanonical report gets its own durable screenshot sibling. */
export function screenshotDirectoryFor(output) {
  assert.equal(typeof output, "string", "A report output path is required");
  assert.ok(output.length > 0, "A report output path cannot be empty");
  const resolved = path.resolve(output);
  const portableOutput = resolved.split(path.sep).join("/");
  // The canonical path survives relocation into a detached exact-tip checkout.
  // Its repository-relative suffix, not the checkout-specific prefix, chooses
  // the committed screenshots/ directory; all other reports stay isolated.
  if (portableOutput.endsWith("/docs/evidence/keyboard/round4/report.json"))
    return path.join(path.dirname(resolved), "screenshots");
  return `${resolved.replace(/\.json$/i, "")}.screenshots`;
}

// Report integrity and parser tests must not load or require a browser runtime.
// The capture entrypoint loads Playwright only after selecting a real run.
function browserAssertions() {
  return require("@playwright/test").expect;
}

export async function trackedSourcePatchDigest(
  captureCommit,
  sourcePaths,
  { cwd = repository, execute = promisify(execFileCallback) } = {},
) {
  assert.match(captureCommit, /^[a-f0-9]{40}$/);
  const outputExclusion = ":(exclude)docs/evidence/keyboard/round4";
  const { stdout: status } = await execute(
    "git",
    ["diff", "--name-status", "-z", captureCommit, "--", ".", outputExclusion],
    { cwd },
  );
  assert.ok(Array.isArray(sourcePaths), "Recorded source paths must be a list");
  const digestedNewFiles = new Set(sourcePaths);
  assert.equal(digestedNewFiles.size, sourcePaths.length, "Recorded source paths must be unique");
  const records = status.split("\0");
  assert.equal(records.pop(), "", "Source diff status must end with NUL");
  assert.equal(records.length % 2, 0, "Source diff status/path pairs are incomplete");
  const trackedPaths = [];
  for (let index = 0; index < records.length; index += 2) {
    const statusName = records[index];
    const name = records[index + 1];
    assert.match(statusName, /^[AMD]$/, `Unsupported source provenance status: ${statusName}`);
    assert.ok(name, "Source diff has an empty path");
    if (statusName === "M" || statusName === "D") {
      trackedPaths.push(name);
    } else if (statusName === "A") {
      // An added source file was absent from the capture's `git diff HEAD`.
      // Once committed, its exact bytes are covered by artifacts.sources.
      assert.ok(
        digestedNewFiles.has(name),
        `Committed source addition lacks a recorded source digest: ${name}`,
      );
    } else {
      throw new Error(`Unsupported source provenance change ${statusName}: ${name}`);
    }
  }
  const { stdout: patch } = await execute(
    "git",
    // Enumerating the validated tracked paths avoids re-including additions
    // through a broad parent pathspec; each was confirmed against the capture.
    ["diff", "--binary", captureCommit, "--", ...trackedPaths, outputExclusion],
    { cwd },
  );
  return createHash("sha256").update(patch).digest("hex");
}

export async function sourceVersion(url = new URL(".", import.meta.url)) {
  const cwd = path.resolve(fileURLToPath(url), "../..");
  const exec = promisify(execFileCallback);
  const { stdout } = await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd,
  });
  const branch = stdout.trim();
  const commit = (
    await exec("git", ["rev-parse", "HEAD"], { cwd })
  ).stdout.trim();
  const base = (
    await exec("git", ["merge-base", "HEAD", "origin/main"], { cwd })
  ).stdout.trim();
  const status = await exec(
    "git",
    [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--",
      ".",
      ":(exclude)docs/evidence/keyboard/round4",
    ],
    {
      cwd,
    },
  );
  assert.match(base, /^[a-f0-9]{40}$/);
  const changes = await exec(
    "git",
    [
      "diff",
      "--binary",
      "HEAD",
      "--",
      ".",
      ":(exclude)docs/evidence/keyboard/round4",
    ],
    { cwd },
  );
  return {
    branch,
    commit,
    base,
    localSourcesDirty: status.stdout.trim().length > 0,
    // HEAD plus the exact tracked patch binds uncommitted source. New untracked
    // source bytes have explicit digests below; verification reconstructs the
    // same capture patch after commit rather than using the new empty HEAD diff.
    trackedChangesSha256: createHash("sha256")
      .update(changes.stdout)
      .digest("hex"),
    excludedFinalArtifactDirectory: "docs/evidence/keyboard/round4",
  };
}

export async function browserVersion(execute) {
  const run =
    execute ??
    (() => promisify(execFileCallback)("/usr/bin/chromium", ["--version"]));
  const text = (await run()).stdout.trim();
  const match = /^(Chromium) ([\d.]+)(?: built on .+)?$/.exec(text);
  assert.ok(
    match,
    `Could not determine Chromium version from ${JSON.stringify(text)}`,
  );
  return {
    product: match[1],
    version: match[2],
    rawVersion: text,
    executable: "/usr/bin/chromium",
  };
}

/** Explicit DOM, HTTP and fixture-count gates. Neither /ok nor HTML implies readiness. */
export function checkFixtureReadiness(
  response,
  requestPath,
  fixture,
  html = null,
) {
  const contentType = response.contentType?.replace(/;.*$/, "");
  if (new URL(requestPath, "http://localhost").pathname === "/ok") {
    if (response.status !== 200 || html !== "ok")
      throw new Error(`/ok: HTTP ${response.status} or body mismatch`);
    if (contentType !== "text/plain")
      throw new Error(`/ok Content-Type ${contentType} is not text/plain`);
    return "ready";
  }
  if (response.status !== 200)
    throw new Error(
      `Did not serve keyboard-evidence.html: HTTP ${response.status} at ${requestPath}`,
    );
  if (contentType !== "text/html")
    throw new Error(
      `keyboard-evidence.html Content-Type ${contentType} is not text/html`,
    );
  if (html === null || html === undefined)
    throw new Error("Response text/plain /ok cannot attest App HTML");
  if (!fixture || fixture.document !== true)
    throw new Error(
      "App/fixture element missing; HTTP/HTML is not App readiness",
    );
  if (
    typeof fixture.projects !== "number" ||
    !Number.isInteger(fixture.projects)
  )
    throw new Error("Fixture projects must be a number");
  if (typeof fixture.threads !== "number" || !Number.isInteger(fixture.threads))
    throw new Error("Fixture threads must be a number");
  return "ready";
}

export function projectionErrors(observations, bounds) {
  const ignore = new Set([
    "Target minimum was not represented.",
    "Missing a nonempty explicit list of rendered controls.",
  ]);
  const errors = [...(observations.errors ?? [])].filter(
    (error) => !ignore.has(error),
  );
  if (observations.error) errors.push(observations.error);
  if (!Array.isArray(observations.targets) || observations.targets.length === 0)
    errors.push("Missing a nonempty explicit list of rendered controls.");
  if (!Array.isArray(observations.disabledAndHidden))
    errors.push("Missing an explicit disabled-and-hidden list.");
  if (
    !observations.viewport ||
    !Number.isFinite(observations.viewport.devicePixelRatio) ||
    observations.viewport.devicePixelRatio <= 0
  )
    errors.push("Missing a nonzero numeric viewport devicePixelRatio.");
  if (observations.targets?.length < bounds.minTargets)
    errors.push("Target minimum was not represented.");
  if (observations.targets?.length > bounds.maxTargets)
    errors.push("Target maximum was exceeded.");
  const indices = new Set();
  for (const control of observations.targets ?? []) {
    if (!Number.isInteger(control.index) || indices.has(control.index))
      errors.push("A target lacks a unique stable index.");
    indices.add(control.index);
    if (
      !control.rect ||
      !["left", "top", "width", "height", "right", "bottom"].every((name) =>
        Number.isFinite(control.rect[name]),
      ) ||
      control.rect.width <= 0 ||
      control.rect.height <= 0
    )
      errors.push(`Target ${control.index} lacks finite positive geometry.`);
    if (
      !control.viewportVisibleRect ||
      !["left", "top", "width", "height"].every((name) =>
        Number.isFinite(control.viewportVisibleRect[name]),
      ) ||
      control.viewportVisibleRect.width < 0 ||
      control.viewportVisibleRect.height < 0
    )
      errors.push(
        `Target ${control.index} lacks raw viewport-clipped geometry.`,
      );
    if (typeof control.label !== "string" || typeof control.role !== "string")
      errors.push(`Target ${control.index} lacks raw metadata.`);
  }
  return [...new Set(errors)];
}

function targetSummary(protocol) {
  return {
    ...protocol.summaries,
    minimumCssPx: 24,
    direct24PassRatio: protocol.summaries.discovered
      ? protocol.summaries.directPass / protocol.summaries.discovered
      : 0,
  };
}

export function settleScrollPositions() {
  const read = () =>
    [...document.querySelectorAll("*")].map((element) => ({
      element,
      left: element.scrollLeft,
      top: element.scrollTop,
    }));
  return new Promise((resolve, reject) => {
    const started = performance.now();
    let previous = null;
    let stableFrames = 0;
    const frame = () => {
      const current = read();
      const unchanged =
        previous !== null &&
        previous.length === current.length &&
        previous.every(
          (entry, index) =>
            entry.element === current[index].element &&
            entry.left === current[index].left &&
            entry.top === current[index].top,
        );
      stableFrames = unchanged ? stableFrames + 1 : 0;
      if (stableFrames >= 4) {
        resolve({ scrollOwners: current.length, stableFrames });
        return;
      }
      if (performance.now() - started > 3000) {
        reject(
          new Error(
            "Scroll geometry did not settle within three seconds; measurement will not sample a moving viewport",
          ),
        );
        return;
      }
      previous = current;
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
}

export async function auditTargets(
  page,
  label,
  root,
  bounds,
  observations = null,
) {
  const scrollSettling = page ? await page.evaluate(settleScrollPositions) : null;
  const raw =
    observations ??
    (await page.evaluate(inspectBrowserTargets, {
      selector: root,
      ...bounds,
      minimum: 24,
    }));
  const errors = projectionErrors(raw, bounds);
  if (page) {
    const measured = await page.evaluate(measureBrowserTargets, raw);
    if (measured.error) errors.push(measured.error);
    else {
      raw.initialTargets = raw.targets;
      raw.targets = measured.targets;
      raw.scrollSettling = scrollSettling;
      raw.scrollBaselineRestored = measured.scrollBaselineRestored;
      raw.scrollStyleRestored = measured.scrollStyleRestored;
      if (measured.scrollBaselineRestored !== true)
        errors.push("Target measurement did not restore every scroll baseline");
      if (measured.scrollStyleRestored !== true)
        errors.push("Target measurement did not restore every inline scroll behavior");
    }
  }
  for (const target of raw.targets ?? []) {
    if (target.physicalMatch !== true)
      errors.push(
        `Target ${target.index} failed physical measurement: ${target.physicalReasons?.join(", ") ?? "measurement unavailable"}`,
      );
    for (const [token, geometry] of Object.entries(target.peerGeometry ?? {}))
      if (
        !geometry ||
        !["left", "top", "width", "height"].every((field) =>
          Number.isFinite(geometry[field]),
        )
      )
        errors.push(
          `Target ${target.index} is missing finite peer geometry for ${token}`,
        );
  }
  const measurementErrors = errors.filter((error) =>
    /physical measurement|peer geometry|missing finite/i.test(error),
  );
  let protocol;
  try {
    protocol = targetProtocol(raw.targets ?? [], 24);
  } catch (error) {
    errors.push(
      `Invalid target geometry: ${error instanceof Error ? error.message : String(error)}`,
    );
    protocol = {
      summaries: {
        discovered: raw.targets?.length ?? 0,
        measured: 0,
        directPass: 0,
        spacing: 0,
        failures: raw.targets?.length ?? 0,
      },
      targets: raw.targets ?? [],
      outOfProtocol: raw.targets ?? [],
    };
  }
  return {
    fixture: label,
    scope: root,
    status: errors.length || protocol.outOfProtocol.length ? "fail" : "pass",
    bounds,
    observations: raw.targets,
    protocolErrors: errors,
    measurementErrors,
    summary: {
      ...targetSummary(protocol),
      physicalFailures: measurementErrors.length,
    },
    targets: protocol.targets,
    outOfProtocol: protocol.outOfProtocol,
  };
}

export function focusPaint(element) {
  const style = getComputedStyle(element);
  const shadow = style.boxShadow;
  const numeric =
    shadow
      .replace(/\([^)]*\)/g, "")
      .match(/-?\d*\.?\d+/g)
      ?.map(Number) ?? [];
  const alpha = (color) =>
    color === "transparent"
      ? 0
      : /rgba?\([^)]*,\s*([\d.]+)\)/.exec(color)
        ? Number(/rgba?\([^)]*,\s*([\d.]+)\)/.exec(color)[1])
        : 1;
  return {
    outline: style.outlineStyle,
    outlineWidth: Number.parseFloat(style.outlineWidth) || 0,
    outlineColor: style.outlineColor,
    boxShadow: shadow,
    visibleOutline:
      style.outlineStyle !== "none" &&
      Number.parseFloat(style.outlineWidth) > 0 &&
      alpha(style.outlineColor) > 0,
    visibleShadow:
      shadow !== "none" &&
      !/^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)/.test(shadow) &&
      numeric.slice(0, 4).some((value) => Math.abs(value) > 0),
  };
}

export async function compareFocusPaint() {
  // Two animation frames let a newly focused element start its real CSS
  // transition. Await only outline/shadow transitions on that element and its
  // ancestors -- never a timeout and never arbitrary app-wide animations.
  // The same wait is required after the temporary unfocused comparison.
  const settleIndicatorTransitions = async (elements) => {
    let awaited = 0;
    for (let round = 0; round < 4; round += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const transitions = elements.flatMap((element) =>
        element.isConnected
          ? element
              .getAnimations()
              .filter(
                (animation) =>
                  typeof animation.transitionProperty === "string" &&
                  [
                    "box-shadow",
                    "outline",
                    "outline-color",
                    "outline-width",
                  ].includes(animation.transitionProperty),
              )
          : [],
      );
      if (transitions.length === 0) return awaited;
      awaited += transitions.length;
      await Promise.all(
        transitions.map((transition) =>
          transition.finished.catch(() => undefined),
        ),
      );
    }
    return awaited;
  };
  const readPaint = (element) => {
    const style = getComputedStyle(element);
    const bounds = element.getBoundingClientRect();
    const outlineWidth = Number.parseFloat(style.outlineWidth);
    const shadow = style.boxShadow;
    const numeric =
      shadow === "none" ? [] : (shadow.match(/-?\d*\.?\d+px/g) ?? []);
    const numericValues = numeric.map((value) => Number.parseFloat(value));
    return {
      outline: `${style.outlineWidth} ${style.outlineStyle} ${style.outlineColor}`,
      shadow,
      visibleOutline:
        Number.isFinite(outlineWidth) &&
        outlineWidth > 0 &&
        style.outlineStyle !== "none" &&
        !/^transparent$/.test(style.outlineColor) &&
        !/^rgba\(.*,\s*(?:0|0%)\s*\)$/.test(style.outlineColor) &&
        !/\/\s*(?:0|0%)\s*\)$/.test(style.outlineColor),
      visibleShadow:
        shadow !== "none" &&
        !/^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)/.test(shadow) &&
        numericValues.slice(0, 4).some((value) => Math.abs(value) > 0),
    };
  };
  const target = document.activeElement;
  if (!(target instanceof HTMLElement) || target === document.body)
    return {
      passes: false,
      reason: "No interactively focused HTMLElement to compare",
      kind: "none",
    };
  const focusedRect = target.getBoundingClientRect();
  const focused = {
    focusVisible: target.matches(":focus-visible"),
    hasRects: focusedRect.width > 0 && focusedRect.height > 0,
    inViewport:
      focusedRect.width > 0 &&
      focusedRect.height > 0 &&
      focusedRect.left >= 0 &&
      focusedRect.top >= 0 &&
      focusedRect.right <= document.documentElement.clientWidth &&
      focusedRect.bottom <= document.documentElement.clientHeight,
  };
  const ancestors = [];
  for (let node = target.parentElement; node; node = node.parentElement)
    ancestors.push(node);
  const focusedTransitionCount = await settleIndicatorTransitions([
    target,
    ...ancestors,
  ]);
  const beforeTarget = readPaint(target);
  const beforeAncestors = ancestors.map(readPaint);
  const changed = (a, b) => Object.keys(a).some((key) => a[key] !== b[key]);
  const container =
    target.closest('[role="dialog"], [role="alertdialog"]') ?? document.body;
  const temporary = document.createElement("button");
  temporary.type = "button";
  temporary.tabIndex = -1;
  temporary.setAttribute("aria-hidden", "true");
  temporary.style.cssText =
    "position:fixed;left:0;top:0;opacity:0;pointer-events:none";
  container.appendChild(temporary);
  temporary.focus({ preventScroll: true });
  const unfocusedTransitionCount = await settleIndicatorTransitions([
    target,
    ...ancestors,
  ]);
  const baselineTarget = readPaint(target);
  const baselineAncestors = ancestors.map(readPaint);
  const associatedIndex = ancestors.findIndex(
    (_node, index) =>
      (beforeAncestors[index].visibleOutline ||
        beforeAncestors[index].visibleShadow) &&
      changed(beforeAncestors[index], baselineAncestors[index]),
  );
  target.focus({ preventScroll: true });
  // Prevent temporary measurement styling from creating an unrelated shadow
  // or text reading. The neutral element is removed before the next real key.
  temporary.remove();
  const directChanged = changed(beforeTarget, baselineTarget);
  const associatedChanged = associatedIndex >= 0;
  const directPaint =
    directChanged &&
    (beforeTarget.visibleOutline || beforeTarget.visibleShadow);
  const associatedPaint =
    associatedChanged &&
    (beforeAncestors[associatedIndex]?.visibleOutline ||
      beforeAncestors[associatedIndex]?.visibleShadow);
  return {
    paintSettling: {
      focusedTransitionCount,
      unfocusedTransitionCount,
      method:
        "actual outline/box-shadow transition finished promises after animation frames",
    },
    passes:
      document.activeElement === target &&
      focused.focusVisible &&
      focused.hasRects &&
      focused.inViewport &&
      (directPaint || associatedPaint),
    kind: associatedPaint ? "associated" : directPaint ? "direct" : "none",
    target: focused,
    directIndicator: {
      paint: beforeTarget,
      unfocused: baselineTarget,
      changesWhenFocused: directChanged,
      passes: directPaint,
    },
    associatedIndicator:
      associatedIndex < 0
        ? null
        : {
            depth: associatedIndex + 1,
            paint: beforeAncestors[associatedIndex],
            unfocused: baselineAncestors[associatedIndex],
            changesWhenFocused: associatedChanged,
            passes: associatedPaint,
          },
    restored: document.activeElement === target,
  };
}

async function focusEvidence(page, scenario) {
  const observed = await page.evaluate(compareFocusPaint);
  observed.setup =
    "Measurement only: temporary inert-target focus reads unfocused styles, then restores document.activeElement before the next real key. No UI capability is activated.";
  if (scenario.pendingFocusEvidence) {
    scenario.instrumentationErrors ??= [];
    scenario.instrumentationErrors.push({
      combination: "focus-comparison",
      error:
        "A prior focus comparison was not consumed before another comparison",
    });
  }
  scenario.focusStyleComparisons.push(observed);
  scenario.focusEvidenceBindings.push({
    index: scenario.focusStyleComparisons.length - 1,
    consumedBy: null,
  });
  scenario.focusTotals ??= { direct: 0, associated: 0, none: 0 };
  scenario.focusTotals[observed.kind] += 1;
  scenario.pendingFocusEvidence = observed;
  return observed;
}

export function focusDescription(target = document.activeElement) {
  if (!target || !(target instanceof Element))
    return { tag: null, label: null };
  const rect = target.getBoundingClientRect();
  const style = getComputedStyle(target);
  const outlineWidth = Number.parseFloat(style.outlineWidth);
  const round = (value) => Math.round((value + Number.EPSILON) * 1e6) / 1e6;
  let associatedIndicator = null;
  for (
    let ancestor = target.parentElement;
    ancestor && !associatedIndicator;
    ancestor = ancestor.parentElement
  ) {
    if (!ancestor.matches(":focus-within")) continue;
    const ancestorStyle = getComputedStyle(ancestor);
    const width = Number.parseFloat(ancestorStyle.outlineWidth);
    if (
      (ancestorStyle.outlineStyle === "none" || width <= 0) &&
      ancestorStyle.boxShadow === "none"
    )
      continue;
    const bounds = ancestor.getBoundingClientRect();
    if (bounds.width < rect.width || bounds.height < rect.height) continue;
    associatedIndicator = {
      source: "ancestor :focus-within",
      tag: ancestor.tagName.toLowerCase(),
      outline: ancestorStyle.outlineStyle,
      outlineWidth: Number.isFinite(width) ? width : null,
      boxShadow: ancestorStyle.boxShadow,
      rect: {
        left: round(bounds.left),
        top: round(bounds.top),
        width: round(bounds.width),
        height: round(bounds.height),
      },
    };
  }
  const ownIndicator =
    (style.outlineStyle !== "none" && outlineWidth > 0) ||
    style.boxShadow !== "none";
  return {
    token: target.getAttribute("data-round4-focus") || null,
    tag: target.tagName.toLowerCase(),
    id: target.id || null,
    role: target.getAttribute("role") || null,
    label: (target.getAttribute("aria-label") || target.textContent || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 160),
    threadId:
      target.closest("[data-thread-id]")?.getAttribute("data-thread-id") ||
      null,
    ariaSelected: target.getAttribute("aria-selected"),
    ariaExpanded: target.getAttribute("aria-expanded"),
    focusVisible: target.matches(":focus-visible"),
    focusStyle: {
      outline: style.outlineStyle,
      outlineWidth: Number.isFinite(outlineWidth) ? outlineWidth : null,
      boxShadow: style.boxShadow,
    },
    hasComputedIndicator: ownIndicator || associatedIndicator !== null,
    associatedIndicator,
    rect: {
      left: round(rect.left),
      top: round(rect.top),
      width: round(rect.width),
      height: round(rect.height),
    },
    inViewport:
      rect.left >= 0 &&
      rect.top >= 0 &&
      rect.right <= document.documentElement.clientWidth &&
      rect.bottom <= document.documentElement.clientHeight,
    dialogs: [
      ...document.querySelectorAll("[role=dialog], [role=alertdialog]"),
    ].map((dialog) => ({
      label: dialog.getAttribute("aria-label"),
      labelledBy: dialog.getAttribute("aria-labelledby"),
      inert: dialog.inert,
    })),
  };
}

export function installFocusTokens(selector) {
  const key = "data-round4-focus";
  for (const token of document.querySelectorAll(`[${key}]`))
    token.removeAttribute(key);
  const targets = [...document.querySelectorAll(selector)].filter(
    (element) =>
      !element.disabled &&
      element.tabIndex >= 0 &&
      element.getAttribute("aria-disabled") !== "true" &&
      !element.closest("[hidden], [aria-hidden=true], [inert]") &&
      element.getClientRects().length > 0 &&
      (!element.closest("details:not([open])") ||
        (element.tagName === "SUMMARY" &&
          element.parentElement === element.closest("details:not([open])"))) &&
      getComputedStyle(element).display !== "none" &&
      getComputedStyle(element).visibility === "visible",
  );
  targets.forEach((element, index) =>
    element.setAttribute(key, `focus-${index}`),
  );
  return targets.map((element, index) => ({
    token: `focus-${index}`,
    tag: element.tagName.toLowerCase(),
    label: (element.getAttribute("aria-label") || element.textContent || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 160),
  }));
}

export function installBrowserKeyInstrumentation() {
  // This is installed before application code, once per document. Capture at
  // document, not both window and document: one physical event, one record.
  globalThis.__round4Keys = [];
  document.addEventListener("keydown", record, true);
  document.addEventListener("keyup", record, true);
  function record(event) {
    if (!(event instanceof KeyboardEvent) || !event.isTrusted) return;
    const target = event.target instanceof Element ? event.target : null;
    globalThis.__round4Keys.push({
      type: event.type,
      key: event.key,
      code: event.code,
      trusted: event.isTrusted,
      shiftKey: event.shiftKey,
      repeat: event.repeat,
      timeStamp: event.timeStamp,
      target: target
        ? {
            tag: target.tagName.toLowerCase(),
            id: target.id || null,
            token: target.getAttribute("data-round4-focus"),
          }
        : null,
    });
  }
}

export function neutralFocus() {
  // Explicitly bounded setup at the document origin. No target receives
  // programmatic focus, and no focus observation is treated as a key event.
  const body = document.body;
  const priorTabIndex = body.getAttribute("tabindex");
  body.tabIndex = -1;
  body.focus();
  if (priorTabIndex === null) body.removeAttribute("tabindex");
  else body.setAttribute("tabindex", priorTabIndex);
  return {
    neutral: document.activeElement === body,
    modal:
      document.activeElement
        ?.closest?.('[role="dialog"][aria-modal="true"]')
        ?.getAttribute("aria-labelledby") ?? null,
  };
}

async function resetSequentialFocus(page, scenario) {
  await settle(page);
  const origin = await page.evaluate(neutralFocus);
  const valid = origin.neutral || Boolean(origin.modal);
  scenario.notes.push({
    programmaticSetup:
      "Neutral document body focus only; a modal may immediately contain it. No control was focused by the harness.",
    origin,
  });
  scenario.instrumentationErrors ??= [];
  if (!valid)
    scenario.instrumentationErrors.push({
      combination: "setup",
      error:
        "Could not establish neutral document focus or contain it in the active modal",
      origin,
    });
  await page.evaluate(() => {
    globalThis.__round4Keys = [];
  });
}

export function clearFocusTokens() {
  for (const element of document.querySelectorAll("[data-round4-focus]"))
    element.removeAttribute("data-round4-focus");
}

class Reporter {
  constructor(browser, version, fixtureArguments) {
    this.data = {
      protocol: ROUND4_TARGET_AUDITOR_FORMAT,
      schema: "dirgha.round4.keyboard-target-size-evidence.v1",
      status: "running",
      startedAt: new Date().toISOString(),
      source: version,
      artifacts: { sources: {}, screenshots: [] },
      run: {
        mode: "production-web-dist",
        fixtureRenderer: "desktop/src/screenshot/Round4KeyboardFixture.tsx",
        fixtureEntry: "desktop/src/screenshot/round4KeyboardEvidence.tsx",
        fixtureReadinessReference:
          "desktop/scripts/round3-browser-evidence.mjs (real production App + screenshot/fixtures, explicit source and runtime checks)",
        fixtureArguments,
        browser,
        host: { platform: process.platform, architecture: process.arch },
        serverAddress: null,
        sourceIsCheckedOutWorkingCopy: true,
      },
      normativeProcedure: {
        minimumCssPx: 24,
        source:
          "https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html",
        direct: "CSS-pixel width and CSS-pixel height are both at least 24.",
        spacing:
          "For an undersized target, center a 24 CSS px diameter circle on its bounding box. That circle must not intersect any peer target or the 24 CSS px circle of an undersized peer. The measured clearance is distance to the nearest actual target edge, or to an undersized peer's 12 CSS px circle edge, whichever is less; it must be at least 12 CSS px. Each target is checked against every active peer. Missing peer dimensions or an enclosing peer fails closed; no pixel-snapping tolerance silently promotes a measured offset below 12.",
        inline:
          "Only an actual text sentence range with text before and after is marked inline. Whitespace or a row of links is not enough.",
        equivalent:
          "Same-name siblings are candidates only, never an automatically proven equivalent operation; they remain failures in this machine protocol.",
        userAgent:
          "No user-agent-size exception is claimed by this run; appearance:auto alone would not be proof.",
        essential:
          "No essential-presentation exception is claimed by this run.",
        excluded:
          "Explicit disabled, hidden, inert, aria-hidden and sequentially unreachable items are listed with a machine-readable reason. Pointer-active roving tabs and treeitems remain targets even when tabindex=-1; those lists are not claimed keyboard passes.",
      },
      scenarios: [],
      targetMatters: [],
      fixtureRequests: [],
      consoleErrors: [],
      pageErrors: [],
      limitations: [
        `Linux ${browser.product} ${browser.version} with the production web <App> and deterministic in-memory fixtures only; no native Linux desktop shell/Electron, Windows, macOS, Firefox, WebKit, mobile browser, native select popup, or IME behavior is measured.`,
        "Only light theme is measured. Dark/sand contrast and all color-theme checks belong to other evidence. A keyboard/size result does not imply color/contrast conformance.",
        "First-run/provider UI is exercised, but no credentials are filled, saved, transmitted, or verified; no provider or external service is contacted. Browser traffic is limited to loopback.",
        "Target geometry is measured for the explicitly recorded active visible DOM scopes, not all possible application states. Hidden/inert/sequentially unreachable elements are enumerated rather than counted as passes.",
        "Computed focus indicators and live focus containment are evidence, not screenshots alone. This is not an AT, user testing, visual-layout sign-off, manual-contrast finding, or whole-desktop WCAG conformance claim. Manual review remains for equivalent operations, inline semantics, dark themes, and platforms outside this run.",
      ],
    };
  }
  scenario(name, setup) {
    const scenario = (this.current = {
      name,
      setup,
      status: "pass",
      assertions: [],
      keyboardEvents: [],
      cdpDispatches: [],
      deliveredKeyEvents: [],
      focusStyleComparisons: [],
      focusEvidenceBindings: [],
      expectedTargetCounts: {},
      notes: [],
    });
    this.data.scenarios.push(scenario);
    console.log(`\nSCENARIO ${name}: ${setup}`);
    return scenario;
  }
  check(scenario, condition, name, detail) {
    scenario.assertions.push({
      name,
      status: condition ? "pass" : "fail",
      ...(detail === undefined ? {} : { observed: detail }),
    });
    if (!condition) scenario.status = "fail";
    console.log(`${condition ? "PASS" : "FAIL"} ${scenario.name}: ${name}`);
    return condition;
  }
  bindFocusAssertion(scenario, focusedStyle, assertionIndex) {
    const comparisonIndex =
      scenario.focusStyleComparisons.indexOf(focusedStyle);
    const binding = scenario.focusEvidenceBindings.find(
      ({ index }) => index === comparisonIndex,
    );
    scenario.focusEvidenceBindings ??= [];
    if (
      comparisonIndex < 0 ||
      !binding ||
      binding.consumedBy ||
      scenario.pendingFocusEvidence !== focusedStyle
    ) {
      scenario.instrumentationErrors ??= [];
      scenario.instrumentationErrors.push({
        combination: "focus-assertion",
        error:
          "Focus comparison could not be consumed exactly once by its assertion",
        comparisonIndex,
        assertionIndex,
      });
    } else {
      binding.consumedBy = `focus-assertion-${assertionIndex}`;
      focusedStyle.consumer = binding.consumedBy;
    }
    scenario.pendingFocusEvidence = null;
  }
  key(scenario, key, before, after, match = null) {
    const focusedStyle = scenario.pendingFocusEvidence;
    const comparisonIndex =
      scenario.focusStyleComparisons.indexOf(focusedStyle);
    const binding = scenario.focusEvidenceBindings.at(-1);
    const canBind =
      binding &&
      comparisonIndex === scenario.focusStyleComparisons.length - 1 &&
      !binding.consumedBy;
    const eventIndex = scenario.keyboardEvents.length;
    if (focusedStyle && canBind)
      binding.consumedBy = `keyboard-event-${eventIndex}`;
    if (focusedStyle) {
      focusedStyle.consumer = canBind ? binding.consumedBy : null;
      if (!canBind) {
        scenario.instrumentationErrors ??= [];
        scenario.instrumentationErrors.push({
          combination: key,
          error:
            "Focus comparison could not be consumed exactly once by its keyboard event",
          eventIndex,
          comparisonIndex,
        });
      }
    }
    scenario.pendingFocusEvidence = null;
    const event = {
      key,
      before,
      after,
      focusEvaluation: focusedStyle ?? {
        passes: false,
        reason: "No focus comparison was performed for this key",
      },
      ...(comparisonIndex >= 0
        ? { focusEvidenceBinding: comparisonIndex }
        : {}),
      ...(match === null ? {} : { match }),
    };
    scenario.keyboardEvents.push(event);
    return event;
  }
  async targets(page, scenario, label, root, bounds) {
    scenario.expectedTargetCounts[label] = bounds;
    const audit = await auditTargets(page, label, root, bounds);
    this.data.targetMatters.push(audit);
    this.check(
      scenario,
      audit.status === "pass",
      `24 CSS px target protocol for ${label}`,
      {
        ...audit.summary,
        protocolErrors: audit.protocolErrors,
        outOfProtocol: audit.outOfProtocol.map(
          ({
            index,
            label,
            rect,
            exception,
            spacing,
            spacingBlockingPeer,
          }) => ({
            index,
            label,
            rect,
            exception,
            spacing,
            spacingBlockingPeer,
          }),
        ),
      },
    );
    console.log(`TARGETS ${label}: ${JSON.stringify(audit.summary)}`);
    return audit;
  }
}

async function staticServer(root) {
  const port = Number(process.env.ROUND4_PORT ?? 0);
  assert(Number.isInteger(port) && port >= 0 && port < 65536);
  const mime = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".json": "application/json",
    ".woff2": "font/woff2",
  };
  const server = createServer(async (request, response) => {
    let pathname;
    try {
      pathname = decodeURIComponent(
        new URL(request.url, "http://127.0.0.1").pathname,
      );
    } catch {
      response
        .writeHead(400, {
          "Content-Type": "text/plain",
          "Cache-Control": "no-store",
        })
        .end("bad URL");
      return;
    }
    if (pathname === "/ok") {
      response
        .writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Length": "2",
        })
        .end("ok");
      return;
    }
    const requested =
      pathname === "/" || pathname === "/index.html"
        ? "/keyboard-evidence.html"
        : pathname;
    const target = path.resolve(root, "." + requested);
    if (!target.startsWith(root + path.sep)) {
      response
        .writeHead(403, {
          "Content-Type": "text/plain",
          "Cache-Control": "no-store",
        })
        .end("forbidden");
      return;
    }
    try {
      const info = await stat(target);
      if (!info.isFile()) throw new Error("not file");
      response.writeHead(200, {
        "Content-Type": `${mime[path.extname(target)] || "application/octet-stream"}; charset=utf-8`,
        "Cache-Control": "no-store",
        "Content-Length": info.size,
      });
      response.end(await readFile(target));
    } catch {
      response
        .writeHead(404, {
          "Content-Type": "text/plain",
          "Cache-Control": "no-store",
        })
        .end(
          "missing production bundle; rebuild with npm run build:web --prefix desktop",
        );
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(
    address && typeof address !== "string" && address.address === "127.0.0.1",
  );
  return { server, url: `http://127.0.0.1:${address.port}` };
}

async function digest(file) {
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

async function settle(page) {
  await page.evaluate(() => document.fonts.ready);
  // Inspector's selected-tab reveal is intentionally smooth. Wait for the
  // browser's real scroll motion before recording focus or target geometry;
  // the helper checks the actual DOM all-scroll-owner positions rather than
  // assuming an arbitrary timeout has finished the animation.
  await page.evaluate(settleScrollPositions);
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      ),
  );
}

// Playwright's browser keyboard implementation uses the same CDP transport,
// but keeping the dispatch here makes the physical browser event boundary
// explicit and independently auditable in the raw artifact.
const KEY_DEFINITIONS = {
  Tab: { code: "Tab", virtual: 9 },
  Enter: { code: "Enter", virtual: 13, text: "\r" },
  Space: { code: "Space", virtual: 32, key: " ", text: " " },
  Escape: { code: "Escape", virtual: 27 },
  ArrowRight: { code: "ArrowRight", virtual: 39 },
  ArrowLeft: { code: "ArrowLeft", virtual: 37 },
  ArrowDown: { code: "ArrowDown", virtual: 40 },
  ArrowUp: { code: "ArrowUp", virtual: 38 },
  Home: { code: "Home", virtual: 36 },
  End: { code: "End", virtual: 35 },
};

export async function dispatchKey(page, scenario, combination) {
  const [modifier, name] =
    combination === "Shift+Tab" ? ["Shift", "Tab"] : [null, combination];
  if (modifier && name !== "Tab")
    throw new Error(`Unsupported real-key modifier ${combination}`);
  const definition = KEY_DEFINITIONS[name];
  if (!definition) throw new Error(`No browser-key mapping for ${combination}`);
  const modifiers = modifier ? 8 : 0;
  const common = {
    modifiers,
    key: definition.key ?? name,
    code: definition.code,
    windowsVirtualKeyCode: definition.virtual,
    nativeVirtualKeyCode: definition.virtual,
    ...(definition.text
      ? { text: definition.text, unmodifiedText: definition.text }
      : {}),
  };
  await page.evaluate(() => {
    globalThis.__round4Keys = [];
  });
  const transport = await page.context().newCDPSession(page);
  const cdp = [];
  try {
    for (const type of [definition.text ? "keyDown" : "rawKeyDown", "keyUp"]) {
      await transport.send("Input.dispatchKeyEvent", { type, ...common });
      cdp.push({ method: "Input.dispatchKeyEvent", type, ...common });
    }
  } finally {
    await transport.detach();
  }
  // Capture phase observes the actual browser input at every target, rather
  // than merely returning the active element or asserting a screenshot. Wait
  // for both trusted events so a slow native traversal cannot yield an empty
  // log or consume the following key's events.
  await browserAssertions()
    .poll(() => page.evaluate(() => globalThis.__round4Keys?.length ?? 0), {
      timeout: 2000,
    })
    .toBe(2)
    .catch(() => undefined);
  const delivered = await page.evaluate(() => {
    const events = globalThis.__round4Keys ?? [];
    globalThis.__round4Keys = [];
    return events;
  });
  // Settle the observed endpoint before recovery or a first-key probe.
  await settle(page);
  scenario.cdpDispatches ??= [];
  scenario.cdpDispatches.push({ combination, cdp });
  scenario.deliveredKeyEvents ??= [];
  scenario.deliveredKeyEvents.push({ combination, events: delivered });
  scenario.instrumentationErrors ??= [];
  const deliveryPass =
    delivered.length === 2 &&
    delivered[0]?.type === "keydown" &&
    delivered[1]?.type === "keyup" &&
    delivered.every(
      (event) =>
        event.trusted &&
        event.key === (definition.key ?? name) &&
        event.shiftKey === Boolean(modifier),
    );
  scenario.keyInputVerification ??= [];
  scenario.keyInputVerification.push({
    combination,
    cdp,
    delivered,
    deliveryPass,
  });
  if (!deliveryPass)
    scenario.instrumentationErrors.push({ combination, delivered });
}

async function active(page) {
  return page.evaluate(focusDescription);
}

function settingsOpener(page) {
  return page.getByRole("button", { name: "Settings", exact: true });
}

async function visibleDialogWithFocus(page, name) {
  const dialog = page.getByRole("dialog", { name, exact: true });
  if (!(await dialog.isVisible())) return false;
  return dialog.evaluate(
    (element) =>
      element.getAttribute("aria-modal") === "true" &&
      element.contains(document.activeElement),
  );
}

async function expectActive(report, scenario, page, predicate, statement) {
  await browserAssertions()
    .poll(
      async () => {
        const seen = await active(page);
        return seen.inViewport && (await predicate(seen));
      },
      { timeout: 6000 },
    )
    .toBe(true)
    .catch(() => undefined);
  const seen = await active(page);
  const focus = await focusEvidence(page, scenario, false);
  seen.focusIndicatorPass = focus.passes;
  seen.indicatorKind = focus.kind;
  report.check(
    scenario,
    (await predicate(seen)) && focus.passes,
    statement,
    seen,
  );
  report.bindFocusAssertion(scenario, focus, scenario.assertions.length - 1);
  return seen;
}

async function traverse(
  page,
  report,
  scenario,
  root,
  { trap = false, max = 180, timeoutMs = 180000 } = {},
) {
  const expected = await page.evaluate(inspectNativeTabStops, {
    selector: FOCUSABLE_SELECTOR,
    root,
  });
  report.check(
    scenario,
    expected.length > 0 && expected.length <= max,
    "Traversal has an explicit nonempty sequential-order candidate list",
    { scope: root, candidates: expected.length, expected, max },
  );
  if (!expected.length) return { focus: expected, trap };
  const length = expected.length;
  const indicatorFailures = [];
  const observe = (observation) => {
    if (!(
      observation.focusVisible &&
      observation.focusIndicatorPass === true &&
      observation.hasComputedIndicator &&
      observation.inViewport
    ))
      indicatorFailures.push(observation);
  };
  const first = await active(page);
  let index = expected.findIndex(({ token }) => token === first.token);
  const initialToken = index >= 0 ? first.token : null;
  // Non-modal walks begin at the explicitly recorded neutral document origin.
  // Modal entry starts at the product's own initial focus, including a title
  // fallback with tabindex=-1. Only actual Tab/Shift+Tab events move onward.
  if (trap && index < 0) {
    await browserAssertions()
      .poll(
        async () => {
          const seen = await active(page);
          return seen.token === expected[0].token || seen.role === "dialog";
        },
        { timeout: 6000 },
      )
      .toBe(true)
      .catch(() => undefined);
    const current = await active(page);
    index = expected.findIndex(({ token }) => token === current.token);
  }
  const cycle = async (direction) => {
    const key = direction === "forward" ? "Tab" : "Shift+Tab";
    const delta = direction === "forward" ? 1 : -1;
    const beginning = await active(page);
    const visits = expected.some(({ token }) => token === beginning.token)
      ? [beginning]
      : [];
    let pass = true;
    // A document walk stops at its native endpoints; only a Dialog traps and
    // wraps. Count the initial control once, and never promote body/browser
    // chrome focus into a claimed application focus stop.
    // Include both native document endpoints in a non-modal walk. Only a
    // Dialog is allowed to wrap directly between its first and last stop.
    const count = trap ? length : length - visits.length;
    const deadline = Date.now() + timeoutMs;
    for (let stop = 0; stop < count; stop += 1) {
      if (Date.now() >= deadline) {
        scenario.instrumentationErrors ??= [];
        scenario.instrumentationErrors.push({
          combination: key,
          error: `Traversal exceeded ${timeoutMs} ms`,
          scope: root,
          direction,
        });
        pass = false;
        break;
      }
      const before = await active(page);
      await dispatchKey(page, scenario, key);
      await settle(page);
      const currentIndex = expected.findIndex(
        ({ token }) => token === before.token,
      );
      let nextIndex;
      if (currentIndex < 0) {
        if (trap && direction === "reverse") break;
        // A Dialog title fallback tabs forward to its first control. A native
        // Shift+Tab from outside the document returns to the last stop.
        nextIndex = direction === "forward" ? 0 : length - 1;
      } else if (
        !trap &&
        ((direction === "forward" && currentIndex === length - 1) ||
          (direction === "reverse" && currentIndex === 0))
      ) {
        nextIndex = null; // native document/browser-chrome boundary, not a ring
      } else {
        nextIndex = (currentIndex + delta + length) % length;
      }
      const intended =
        nextIndex === null
          ? {
              token: null,
              tag: "body or browser chrome",
              label: "Native document focus endpoint",
            }
          : expected[nextIndex];
      const nativeBoundary = nextIndex === null;
      await browserAssertions()
        .poll(async () => (await active(page)).token, { timeout: 2000 })
        .toBe(intended.token)
        .catch(() => undefined);
      const after = await active(page);
      const focus = await focusEvidence(page, scenario);
      after.focusIndicatorPass = focus.passes;
      after.indicatorKind = focus.kind;
      const matched =
        after.token === intended.token &&
        (nativeBoundary ||
          (focus.passes && after.focusVisible && after.inViewport));
      pass &&= matched;
      if (!nativeBoundary) observe(after);
      if (
        !nativeBoundary &&
        after.token !== null &&
        !visits.some(({ token }) => token === after.token)
      )
        visits.push(after);
      report.key(scenario, key, before, after, {
        expected: intended,
        pass: matched,
        direction: trap ? `${direction}-trap` : direction,
        nativeCycle: true,
        nativeBoundary,
      });
      if (!matched) break;
      if (
        !trap &&
        after.token ===
          expected[direction === "forward" ? length - 1 : 0].token
      )
        break;
    }
    return { pass, visits };
  };
  const forward = await cycle("forward");
  report.check(
    scenario,
    forward.pass && forward.visits.length === length,
    trap
      ? `The complete ${length}-stop forward Dialog ring is reachable and contained`
      : "Complete forward DOM sequential focus order has no skip, trap, or early repeat",
    { visited: forward.visits.length, expected: length },
  );
  if (trap) {
    const firstToken = expected[0].token;
    const lastToken = expected[length - 1].token;
    if (
      (await active(page)).token !== lastToken &&
      (await active(page)).token === firstToken
    ) {
      await press(
        page,
        report,
        scenario,
        "Shift+Tab",
        (seen) => seen.token === lastToken,
        "The completed full ring reaches the last Dialog control before explicit wrap probes",
      );
    }
    await browserAssertions().poll(async () => (await active(page)).token).toBe(lastToken);
    await press(
      page,
      report,
      scenario,
      "Tab",
      (seen) => seen.token === firstToken,
      "Explicit trusted Tab wraps last-to-first inside the Dialog",
    );
    await press(
      page,
      report,
      scenario,
      "Shift+Tab",
      (seen) => seen.token === lastToken,
      "Explicit trusted Shift+Tab wraps first-to-last inside the Dialog",
    );
  }
  const nativeEndpoint = async (key, statement, expectedTokens = null) => {
    const allowed = new Set(
      (Array.isArray(expectedTokens) ? expectedTokens : [expectedTokens]).map(
        (token) => (token === null ? "body" : token),
      ),
    );
    const before = await active(page);
    await page.evaluate(() => {
      const current = document.activeElement;
      if (current instanceof HTMLElement && current !== document.body) {
        current.focus({ preventScroll: true });
      }
    });
    await dispatchKey(page, scenario, key);
    await settle(page);
    const arrival = (seen) =>
      allowed.has(seen.tag === "body" ? "body" : seen.token);
    await browserAssertions()
      .poll(async () => arrival(await active(page)), { timeout: 6000 })
      .toBe(true)
      .catch(() => undefined);
    const after = await active(page);
    const nonInteractiveBoundary = after.tag === "body" && after.token === null;
    let atBoundary = arrival(after);
    if (atBoundary && !nonInteractiveBoundary) {
      const focus = await focusEvidence(page, scenario);
      after.focusIndicatorPass = focus.passes;
      after.indicatorKind = focus.kind;
      atBoundary &&= focus.passes && after.focusVisible && after.inViewport;
    }
    report.key(scenario, key, before, after, {
      action: statement,
      pass: atBoundary,
      expected: [...allowed],
      nonInteractiveBoundary,
      nativeBoundary: nonInteractiveBoundary,
    });
    report.check(scenario, atBoundary, statement, {
      before: before.token,
      after: after.token,
      focusIndicatorPass: after.focusIndicatorPass ?? null,
    });
    return after;
  };
  if (!trap) {
    const boundaryEnd = await nativeEndpoint(
      "Tab",
      "Tab from the last shell control reaches the native document endpoint",
      [null, expected[0].token],
    );
    if (boundaryEnd.token === expected[0].token) {
      // Headless Chromium can wrap directly to the first stop when there is no
      // browser chrome to enter. That is not a keyboard trap: descend to the
      // native document endpoint and continue the reverse boundary probe.
      await nativeEndpoint(
        "Shift+Tab",
        "Shift+Tab from the wrapped first shell control reaches the native document endpoint",
      );
    }
    await nativeEndpoint(
      "Shift+Tab",
      "Shift+Tab from the native document endpoint re-enters the observed last shell control",
      expected.at(-1).token,
    );
  }

  const reverse = await cycle("reverse");
  report.check(
    scenario,
    reverse.pass && reverse.visits.length === length,
    trap
      ? "The full reverse ring is keyboard reachable, ordered and contained"
      : "Complete reverse DOM sequential focus order has no skip, trap, or early repeat",
    { visited: reverse.visits.length, expected: length },
  );
  report.check(
    scenario,
    indicatorFailures.length === 0,
    "Every measured keyboard focus stop is in the viewport and has focus-specific direct or associated paint",
    indicatorFailures,
  );
  if (!trap) {
    // Depending on the browser's retained sequential-navigation origin, the
    // reverse departure may cross Chrome's noninteractive boundary or go
    // directly to the last control. Record either native result explicitly;
    // never install a product focus ring to make the two paths look alike.
    const reverseDeparture = await nativeEndpoint(
      "Shift+Tab",
      "Shift+Tab from the first shell control reaches the native endpoint or the browser's last shell control",
      [expected.at(-1).token, null],
    );
    if (reverseDeparture.tag === "body")
      await nativeEndpoint(
        "Shift+Tab",
        "Shift+Tab from the noninteractive browser endpoint re-enters the observed last shell control",
        expected.at(-1).token,
      );
    await nativeEndpoint(
      "Tab",
      "Tab from that last shell control reaches the observed native document endpoint",
    );
    await nativeEndpoint(
      "Tab",
      "Tab from the native document endpoint re-enters the observed first shell control",
      expected[0].token,
    );
  }
  scenario.notes.push({
    root,
    traversal: {
      expected,
      initialToken,
      naturalForwardStops: forward.visits.length,
      naturalReverseStops: reverse.visits.length,
    },
  });
  // A caller may still need to verify the actual final DOM identity after
  // the complete native-boundary sequence. The next ordered-control search
  // installs fresh tokens and removes this measurement-only set first.
  return { focus: expected, trap, firstToken: expected[0].token };
}

async function tabToControl(page, locator, report, scenario, statement) {
  const token = `action-${scenario.keyboardEvents.length}-${scenario.assertions.length}`;
  await page.evaluate(installFocusTokens, FOCUSABLE_SELECTOR);
  await locator
    .first()
    .evaluate(
      (element, value) => element.setAttribute("data-round4-focus", value),
      token,
    );
  await resetSequentialFocus(page, scenario);
  let reached = false;
  const deadline = Date.now() + 60000;
  for (let index = 0; index < 180 && Date.now() < deadline; index += 1) {
    const before = await active(page);
    await dispatchKey(page, scenario, "Tab");
    await settle(page);
    let reachedControl = await locator
      .first()
      .evaluate((element) => document.activeElement === element);
    // Focus navigation is synchronous after the real key and two animation
    // frames. A two-second poll for every non-target made long but valid DOM
    // sequences exceed the overall search budget before reaching their target.
    const after = await active(page);
    reachedControl = await locator
      .first()
      .evaluate((element) => document.activeElement === element);
    const focus = await focusEvidence(page, scenario);
    after.focusIndicatorPass = focus.passes;
    after.indicatorKind = focus.kind;
    const progressed = reachedControl || after.token !== before.token;
    const validFocus =
      after.focusVisible &&
      after.hasComputedIndicator &&
      after.inViewport &&
      focus.passes;
    report.key(scenario, "Tab", before, after, {
      action: `reach ${statement}`,
      pass: progressed && validFocus,
      continuedSearch: !reachedControl,
      reachedControl,
    });
    reached = reachedControl;
    if (reached || !progressed) break;
  }
  if (!reached && Date.now() >= deadline) {
    scenario.instrumentationErrors ??= [];
    scenario.instrumentationErrors.push({
      combination: "Tab",
      error: "Control search exceeded 60000 ms",
      action: statement,
    });
  }
  report.check(
    scenario,
    reached,
    `${statement} is reachable from a fresh keyboard Tab sequence`,
    { token },
  );
  if (!reached)
    throw new Error(`Cannot reach ${statement} using real Tab events`);
}

export function assertActionKey(key, action) {
  const namedKey = action.match(
    /^(?:Explicit trusted )?(Shift\+Tab|Tab|Space|Escape|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End)\b/,
  )?.[1];
  if (namedKey && namedKey !== key)
    throw new Error(
      `Keyboard assertion ${action} must dispatch ${namedKey}, not ${key}`,
    );
}

async function press(page, report, scenario, key, predicate, action) {
  assertActionKey(key, action);
  const before = await active(page);
  await dispatchKey(page, scenario, key);
  await browserAssertions()
    .poll(
      async () => {
        const seen = await active(page);
        return (
          seen.tag !== null &&
          seen.focusVisible &&
          seen.inViewport &&
          seen.hasComputedIndicator &&
          (await predicate(seen, before))
        );
      },
      { timeout: 6000 },
    )
    .toBe(true)
    .catch(() => undefined);
  const after = await active(page);
  const focus = await focusEvidence(page, scenario);
  after.focusIndicatorPass = focus.passes;
  after.indicatorKind = focus.kind;
  const passed =
    (await predicate(after, before)) &&
    after.focusVisible &&
    after.inViewport &&
    focus.passes;
  report.key(scenario, key, before, after, { action, pass: passed });
  report.check(scenario, passed, action, after);
  return after;
}

async function keyboardActivate(
  page,
  locator,
  key,
  report,
  scenario,
  name,
  opened = null,
) {
  await tabToControl(page, locator, report, scenario, name);
  const before = await active(page);
  await dispatchKey(page, scenario, key);
  const openedPass = opened
    ? await browserAssertions()
        .poll(opened, { timeout: 6000 })
        .toBe(true)
        .then(() => true)
        .catch(() => false)
    : true;
  await settle(page);
  const after = await active(page);
  const focus = await focusEvidence(page, scenario);
  after.focusIndicatorPass = focus.passes;
  after.indicatorKind = focus.kind;
  const activationPass = openedPass && focus.passes;
  report.key(scenario, key, before, after, {
    action: `${name}: trusted native ${key} input`,
    pass: activationPass,
    measuredEffectVerifiedByActualResult: opened !== null,
  });
  if (opened !== null)
    report.check(
      scenario,
      activationPass,
      `${name}: ${key} produces the actual expanded/open result with visible focus`,
      after,
    );
  return before.token;
}

async function ready(page, url, requirement) {
  const requested = new URL(url);
  const scene = requested.searchParams.get("screen");
  const width = Number(requested.searchParams.get("width")) || 1440;
  const height = Number(requested.searchParams.get("height")) || 900;
  requested.searchParams.set("width", String(width));
  requested.searchParams.set("height", String(height));
  url = requested.href;
  process.env.ROUND4_SURFACE = `${scene}-${width}`;
  await page.setViewportSize({ width, height });
  const response = await page.goto(url, { waitUntil: "domcontentloaded" });
  assert.equal(
    response?.status(),
    200,
    "Must serve the production keyboard-evidence.html bundle",
  );
  assert.ok(
    ["onboarding", "artifacts", "round4-overflow"].includes(
      new URL(url).searchParams.get("screen"),
    ),
    `Unexpected real fixture scene in ${url}`,
  );
  await page.locator("main").waitFor({ state: "visible", timeout: 10000 });
  await page
    .getByRole("navigation", { name: "Session history", exact: true })
    .waitFor({ state: "visible", timeout: 10000 });
  if (requirement.scene === "onboarding")
    await page
      .getByRole("heading", { name: /Connect a model or Ollama to begin/ })
      .waitFor({ state: "visible" });
  if (requirement.scene === "artifacts")
    await page
      .getByRole("heading", {
        name: "Add desktop screenshot evidence",
        exact: true,
      })
      .waitFor({ state: "visible" });
  if (requirement.scene === "round4-overflow")
    await page
      .locator('[role="treeitem"][data-thread-id]')
      .first()
      .waitFor({ state: "visible" });
  const projects = page.locator('[id^="project-sessions-"]');
  const threads = page.locator('[role="treeitem"][data-thread-id]');
  const childlessRoots = page.locator(
    '#project-sessions-project-dirgha > [role="treeitem"]:not([aria-expanded])',
  );
  await browserAssertions().poll(() => projects.count()).toBe(requirement.projects);
  if (requirement.scene === "round4-overflow") {
    await browserAssertions().poll(() => threads.count()).toBeGreaterThanOrEqual(2);
    await browserAssertions().poll(() => threads.count()).toBeLessThanOrEqual(8);
  } else await browserAssertions().poll(() => threads.count()).toBe(requirement.threads);
  const readiness = {
    document: true,
    projects: await projects.count(),
    threads: await threads.count(),
  };
  checkFixtureReadiness(
    {
      status: response?.status(),
      contentType: response?.headers()["content-type"],
    },
    new URL(url).pathname,
    readiness,
    "production App fixture",
  );
  await settle(page);
  await scenarioUrl(page);
}

async function scenarioUrl(page) {
  assert.equal(
    await page.locator("main").evaluate((main) => main.inert),
    false,
    "The main fixture must not be left inert after initialization",
  );
}

async function capture(page, report, scenario, label) {
  if (report.current !== scenario)
    throw new Error(`Screenshot ${label} is not bound to the executing scenario`);
  const binding = report.data.run.scenarioScreenshotBindings?.find(
    (entry) => entry.scenario === scenario.name,
  );
  const fixture = await page.evaluate(() => {
    const url = new URL(location.href);
    return {
      scene: url.searchParams.get("screen"),
      documentScene: document.documentElement.dataset.round4Fixture,
    };
  });
  assert(binding && fixture.scene === binding.scene, `${label}: unexpected fixture scene`);
  assert.equal(fixture.documentScene, fixture.scene, `${label}: actual document scene identity`);
  assert(binding.screenshots.includes(label), `${label}: foreign screenshot for ${scenario.name}`);
  const file = path.join(process.env.ROUND4_SCREENSHOT_ROOT, `${label}.png`);
  await settle(page);
  const geometry = await page.evaluate(() => ({
    viewport: { width: innerWidth, height: innerHeight },
    documentWidth: document.documentElement.scrollWidth,
    theme: document.documentElement.dataset.theme,
  }));
  report.check(
    scenario,
    geometry.documentWidth <= geometry.viewport.width,
    `${label}: no document horizontal overflow`,
    geometry,
  );
  await page.screenshot({ path: file, animations: "disabled" });
  report.data.artifacts.screenshots.push({
    id: label,
    scenario: scenario.name,
    file: path.relative(path.dirname(report.data.outputPath), file),
    sha256: await digest(file),
    geometry,
    purpose:
      "supporting visual record; keyboard conclusions use real focus events and computed geometry",
    fixture: fixture.scene,
    documentScene: fixture.documentScene,
    url: page.url(),
  });
}

async function firstRun(page, report) {
  const scenario = report.scenario(
    "first-run",
    "onboarding light 1440x900; initial no-provider shell, complete forward/reverse Tab and target geometry",
  );
  await ready(
    page,
    process.env.ROUND4_FIXTURE_URL.replace("SCENE", "onboarding").replace(
      "width=1440&height=900",
      `width=${process.env.ROUND4_VIEWPORT_WIDTH}&height=${process.env.ROUND4_VIEWPORT_HEIGHT}`,
    ),
    { projects: 0, threads: 0, scene: "onboarding" },
  );
  report.data.fixtureRequests.push({
    fixture: "onboarding",
    projects: 0,
    threads: 0,
    manifestCount: 0,
    mode: "real deterministic no-provider fixture runtime",
  });
  await resetSequentialFocus(page, scenario);
  await page
    .getByRole("button", { name: "Configure model / Ollama", exact: true })
    .waitFor({ state: "visible" });
  await report.targets(page, scenario, "onboarding", "document", {
    minTargets: 8,
    maxTargets: 120,
  });
  await resetSequentialFocus(page, scenario);
  await traverse(page, report, scenario, "document");
  await capture(
    page,
    report,
    scenario,
    `first-run-light-${process.env.ROUND4_VIEWPORT_WIDTH}x${process.env.ROUND4_VIEWPORT_HEIGHT}`,
  );
}

async function provider(page, report) {
  const scenario = report.scenario(
    "provider-recovery",
    "real no-provider Agent config, actual nested custom-provider Dialog, Escape restoration and no-save recovery",
  );
  await ready(
    page,
    process.env.ROUND4_FIXTURE_URL.replace("SCENE", "onboarding").replace(
      "width=1440&height=900",
      `width=${process.env.ROUND4_VIEWPORT_WIDTH}&height=${process.env.ROUND4_VIEWPORT_HEIGHT}`,
    ),
    { projects: 0, threads: 0, scene: "onboarding" },
  );
  const configure = page.getByRole("button", {
    name: "Configure model / Ollama",
    exact: true,
  });
  const configureToken = await keyboardActivate(
    page,
    configure,
    "Enter",
    report,
    scenario,
    "first-run Configure model",
    () => visibleDialogWithFocus(page, "Settings"),
  );
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.waitFor({ state: "visible" });
  await page
    .getByRole("heading", { name: "AI providers", exact: true })
    .waitFor({ state: "visible" });
  await page
    .getByText("No provider connected", { exact: true })
    .waitFor({ state: "visible" });
  await expectActive(
    report,
    scenario,
    page,
    (seen) => seen.id === "settings-dialog-title",
    "Settings opens on its actual focused title fallback",
  );
  report.check(
    scenario,
    (await settings
      .getByRole("navigation", { name: "Settings sections", exact: true })
      .getByRole("button", { name: "Agent config", exact: true })
      .getAttribute("data-active")) === "true",
    "First-run opens the real Agent config section, not General",
  );
  await report.targets(
    page,
    scenario,
    "settings-agent-config-targeted",
    '[role="dialog"][aria-modal="true"]',
    { minTargets: 20, maxTargets: 160 },
  );
  await traverse(
    page,
    report,
    scenario,
    '[aria-labelledby="settings-dialog-title"]',
    { trap: true },
  );
  await capture(
    page,
    report,
    scenario,
    `provider-recovery-settings-agent-${process.env.ROUND4_VIEWPORT_WIDTH}x${process.env.ROUND4_VIEWPORT_HEIGHT}`,
  );
  const addCustom = settings.getByRole("button", {
    name: "Add a custom provider",
    exact: true,
  });
  await keyboardActivate(
    page,
    addCustom,
    "Space",
    report,
    scenario,
    "Add custom provider",
    () => visibleDialogWithFocus(page, "Connect a provider"),
  );
  const editor = page.getByRole("dialog", {
    name: "Connect a provider",
    exact: true,
  });
  await editor.waitFor({ state: "visible" });
  await editor
    .getByLabel("Display name", { exact: true })
    .waitFor({ state: "visible" });
  report.check(
    scenario,
    (await page.getByRole("dialog").count()) === 2,
    "The actual provider editor is a nested modal over Settings",
  );
  await report.targets(
    page,
    scenario,
    "nested-provider-editor",
    '[aria-labelledby="connection-editor-title"]',
    { minTargets: 10, maxTargets: 100 },
  );
  const save = editor.getByRole("button", {
    name: "Save and check",
    exact: true,
  });
  report.check(
    scenario,
    await save.isDisabled(),
    "The empty endpoint/provider draft cannot be saved or trigger a credential probe",
  );
  await traverse(
    page,
    report,
    scenario,
    '[aria-labelledby="connection-editor-title"]',
    { trap: true },
  );
  await capture(
    page,
    report,
    scenario,
    `provider-recovery-settings-editor-${process.env.ROUND4_VIEWPORT_WIDTH}x${process.env.ROUND4_VIEWPORT_HEIGHT}`,
  );
  await press(
    page,
    report,
    scenario,
    "Escape",
    (seen) =>
      !seen.dialogs.some((dialog) => dialog.labelledBy === "connection-editor-title") &&
      seen.dialogs.some((dialog) => dialog.labelledBy === "settings-dialog-title"),
    "Escape dismisses only the nested provider editor",
  );
  await editor.waitFor({ state: "detached" });
  await settings.waitFor({ state: "visible" });
  await expectActive(
    report,
    scenario,
    page,
    () => addCustom.evaluate((element) => document.activeElement === element),
    "Escape closes only the nested editor and restores Add a custom provider",
  );
  await page
    .getByText("No provider connected", { exact: true })
    .waitFor({ state: "visible" });
  scenario.notes.push(
    "No credential input, Save, provider test, catalog discovery, or external provider request was exercised. Recovery means cancelling an unmodified draft back to the still-valid empty-provider state, not a simulated successful connection.",
  );
  await press(
    page,
    report,
    scenario,
    "Escape",
    (seen) => seen.dialogs.length === 0,
    "Escape dismisses the provider Settings dialog",
  );
  await settings.waitFor({ state: "detached" });
  await expectActive(
    report,
    scenario,
    page,
    () => configure.evaluate((element) => document.activeElement === element),
    "Closing Settings restores the actual first-run Configure model opener",
  );
}

async function desktopKeyboard(page, report) {
  const scenario = report.scenario(
    "ordinary-desktop",
    "artifacts light 1440x900; real shell forward/reverse Tab and target geometry",
  );
  await ready(
    page,
    process.env.ROUND4_FIXTURE_URL.replace("SCENE", "artifacts").replace(
      "width=1440&height=900",
      `width=${process.env.ROUND4_VIEWPORT_WIDTH}&height=${process.env.ROUND4_VIEWPORT_HEIGHT}`,
    ),
    { projects: 1, threads: 1, scene: "artifacts" },
  );
  report.data.fixtureRequests.push({
    fixture: "artifacts",
    projects: 1,
    threads: 1,
    manifestCount: 0,
    mode: "deterministic production screenshot fixture",
  });
  await page.locator("#review-toggle").waitFor({ state: "visible" });
  await resetSequentialFocus(page, scenario);
  await report.targets(page, scenario, "desktop-artifacts", "document", {
    minTargets: 40,
    maxTargets: 160,
  });
  await resetSequentialFocus(page, scenario);
  await measureSidebarResize(page, report, scenario);
  const traversal = await traverse(page, report, scenario, "document");
  await capture(
    page,
    report,
    scenario,
    `ordinary-desktop-shell-${process.env.ROUND4_VIEWPORT_WIDTH}x${process.env.ROUND4_VIEWPORT_HEIGHT}`,
  );
  await expectActive(
    report,
    scenario,
    page,
    (seen) => seen.token === traversal.firstToken,
    "Both full DOM walks and native boundary probes end on the actual first shell control with focus-specific paint",
  );
  const project = page.locator(
    'button[aria-controls="project-sessions-project-dirgha"]',
  );
  await browserAssertions()(project).toHaveAttribute("aria-expanded", "true");
  report.check(
    scenario,
    (await page
      .locator('#project-sessions-project-dirgha [role="treeitem"]')
      .count()) > 0,
    "The ready project exposes the real deepest Session row",
  );
  await keyboardActivate(
    page,
    project,
    "Enter",
    report,
    scenario,
    "Enter then collapses the selected project disclosure",
    async () => (await project.getAttribute("aria-expanded")) === "false",
  );
  await browserAssertions()(project).toHaveAttribute("aria-expanded", "false");
  report.check(
    scenario,
    (await page
      .locator('#project-sessions-project-dirgha [role="treeitem"]')
      .count()) === 0,
    "Expanded project hides its Session row without changing disclosure focus",
  );
  await keyboardActivate(
    page,
    project,
    "Enter",
    report,
    scenario,
    "Enter expands the selected project disclosure",
    async () => (await project.getAttribute("aria-expanded")) === "true",
  );
  await browserAssertions()(project).toHaveAttribute("aria-expanded", "true");
  report.check(
    scenario,
    (await page
      .locator('#project-sessions-project-dirgha [role="treeitem"]')
      .count()) > 0,
    "The second Enter exposes the expanded project’s Session row without an extra activation",
  );
  await capture(
    page,
    report,
    scenario,
    `ordinary-desktop-collapsed-${process.env.ROUND4_VIEWPORT_WIDTH}x${process.env.ROUND4_VIEWPORT_HEIGHT}`,
  );
}

async function inspectorTabs(page, report) {
  const scenario = report.scenario(
    "inspector-tabs",
    "real Inspector roving tabs; keyboard selection, Artifacts targets and ordinary Settings modal containment/Escape",
  );
  await ready(
    page,
    process.env.ROUND4_FIXTURE_URL.replace("SCENE", "artifacts").replace(
      "width=1440&height=900",
      `width=${process.env.ROUND4_VIEWPORT_WIDTH}&height=${process.env.ROUND4_VIEWPORT_HEIGHT}`,
    ),
    { projects: 1, threads: 1, scene: "artifacts" },
  );
  const review = page.locator("#review-toggle");
  await review.waitFor({ state: "visible" });
  await keyboardActivate(
    page,
    review,
    "Enter",
    report,
    scenario,
    "Open the real review panel",
    async () => await page.locator("#inspector-tab-changes").isVisible(),
  );
  const changes = page.locator("#inspector-tab-changes");
  await changes.waitFor({ state: "visible" });
  await browserAssertions().poll(() => changes.getAttribute("aria-selected")).toBe("true");
  report.check(
    scenario,
    (await page
      .getByRole("tablist", { name: "Inspector views", exact: true })
      .getByRole("tab")
      .count()) === 11,
    "The Inspector exposes its eleven real tabs with one selected roving stop",
  );
  await expectActive(
    report,
    scenario,
    page,
    (seen) => seen.id === "review-toggle",
    "Opening the Inspector preserves its actual keyboard opener focus",
  );
  await tabToControl(
    page,
    changes,
    report,
    scenario,
    "the roving selected Inspector tab",
  );
  await press(
    page,
    report,
    scenario,
    "ArrowRight",
    (seen) => seen.id === "inspector-tab-files" && seen.ariaSelected === "true",
    "ArrowRight moves to files and selects it",
  );
  await press(
    page,
    report,
    scenario,
    "ArrowLeft",
    (seen) =>
      seen.id === "inspector-tab-changes" && seen.ariaSelected === "true",
    "ArrowLeft returns the selected focus to changes",
  );
  await press(
    page,
    report,
    scenario,
    "End",
    (seen) => seen.id === "inspector-tab-git" && seen.ariaSelected === "true",
    "End selects the last inspector tab, git",
  );
  await press(
    page,
    report,
    scenario,
    "Home",
    (seen) =>
      seen.id === "inspector-tab-changes" && seen.ariaSelected === "true",
    "Home selects the first inspector tab, changes",
  );
  await press(
    page,
    report,
    scenario,
    "ArrowRight",
    (seen) => seen.id === "inspector-tab-files" && seen.ariaSelected === "true",
    "ArrowRight moves changes to files",
  );
  await press(
    page,
    report,
    scenario,
    "ArrowRight",
    (seen) =>
      seen.id === "inspector-tab-verify" && seen.ariaSelected === "true",
    "ArrowRight moves files to verify",
  );
  await press(
    page,
    report,
    scenario,
    "ArrowRight",
    (seen) =>
      seen.id === "inspector-tab-artifacts" && seen.ariaSelected === "true",
    "ArrowRight selects Artifacts using its roving Arrow operation",
  );
  await press(
    page,
    report,
    scenario,
    "Space",
    (seen) =>
      seen.id === "inspector-tab-artifacts" && seen.ariaSelected === "true",
    "Space activates the focused Artifacts tab after Arrow navigation",
    undefined,
    async () =>
      page
        .locator('[role="tabpanel"][aria-labelledby="inspector-tab-artifacts"]')
        .isVisible(),
  );
  await expectActive(
    report,
    scenario,
    page,
    (seen) =>
      seen.id === "inspector-tab-artifacts" && seen.ariaSelected === "true",
    "Space selects the real Artifacts tab",
  );
  await page
    .locator('[role="tabpanel"][aria-labelledby="inspector-tab-artifacts"]')
    .waitFor({ state: "visible" });
  await report.targets(
    page,
    scenario,
    "desktop-artifacts-selected",
    "document",
    { minTargets: 40, maxTargets: 160 },
  );
  await capture(
    page,
    report,
    scenario,
    `inspector-tabs-desktop-keyboard-${process.env.ROUND4_VIEWPORT_WIDTH}x${process.env.ROUND4_VIEWPORT_HEIGHT}`,
  );
  await keyboardActivate(
    page,
    settingsOpener(page),
    "Enter",
    report,
    scenario,
    "Settings from ordinary desktop",
    () => visibleDialogWithFocus(page, "Settings"),
  );
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.waitFor({ state: "visible" });
  await settings
    .getByRole("navigation", { name: "Settings sections", exact: true })
    .getByRole("button", { name: "General", exact: true })
    .waitFor({ state: "visible" });
  await report.targets(
    page,
    scenario,
    "settings-general",
    '[role="dialog"][aria-modal="true"]',
    { minTargets: 15, maxTargets: 200 },
  );
  await traverse(
    page,
    report,
    scenario,
    '[aria-labelledby="settings-dialog-title"]',
    { trap: true },
  );
  await capture(
    page,
    report,
    scenario,
    `inspector-tabs-settings-general-${process.env.ROUND4_VIEWPORT_WIDTH}x${process.env.ROUND4_VIEWPORT_HEIGHT}`,
  );
  await press(
    page,
    report,
    scenario,
    "Escape",
    async () => {
      const closed = (await settings.count()) === 0;
      const activeFocus = await active(page);
      return closed && activeFocus.dialogs.length === 0;
    },
    "Escape dismisses the ordinary desktop Settings modal",
  );
  await settings.waitFor({ state: "detached" });
  await expectActive(
    report,
    scenario,
    page,
    (seen) =>
      settingsOpener(page).evaluate(
        (element) => document.activeElement === element,
      ),
    "Settings Escape returns its real desktop opener",
  );
}

async function overflow(page, report) {
  const scenario = report.scenario(
    "session-overflow",
    "Session disclosure, roving tree and native dialog keyboard reachability at 1280x900",
  );
  process.env.ROUND4_VISIBLE_SESSION_COUNT = "4";
  const overflowUrl = new URL(
    process.env.ROUND4_FIXTURE_URL.replace("SCENE", "round4-overflow"),
  );
  overflowUrl.searchParams.set("width", "1280");
  overflowUrl.searchParams.set("height", "900");
  await ready(page, overflowUrl.href, {
    projects: 1,
    threads: 6, // four-row preview visibly exposes at least three rows
    scene: "round4-overflow",
  });
  report.data.fixtureRequests.push({
    fixture: "round4-overflow",
    projects: 1,
    threads:
      "actual deterministic component/selected-root preview, bounded 2..8",
    expandedThreads: 8,
    manifestCount: 0,
    mode: "real App with deterministic session fixture input",
  });
  const treeRows = page.locator('[role="treeitem"][data-thread-id]');
  const childlessRoots = page.locator(
    '#project-sessions-project-dirgha > [role="treeitem"]:not([aria-expanded])',
  );
  const collapsedRootCount = await childlessRoots.count();
  const remaining = 8 - collapsedRootCount;
  report.check(
    scenario,
    collapsedRootCount < 8 && remaining > 0,
    "The selected-preview-aware Session tree starts collapsed with a real disclosure",
    { collapsedRootCount, selectedRowCount: await treeRows.count(), remaining },
  );
  const disclosure = page.getByRole("button", {
    name: `Show ${remaining} more Sessions`,
    exact: true,
  });
  await report.targets(
    page,
    scenario,
    "session-overflow-collapsed",
    '[aria-label="Session history"]',
    { minTargets: 7, maxTargets: 60 },
  );
  await keyboardActivate(
    page,
    disclosure,
    "Space",
    report,
    scenario,
    "Show more Sessions overflow",
    () =>
      page
        .getByRole("button", { name: "Show less", exact: true })
        .count()
        .then((count) => count === 1),
  );
  const tree = page.getByRole("tree", {
    name: "Sessions by lineage",
    exact: true,
  });
  await browserAssertions()(tree.getByRole("treeitem")).toHaveCount(8);
  report.check(
    scenario,
    (await page
      .getByRole("button", { name: "Show less", exact: true })
      .count()) === 1,
    "Space expands the selected-aware Session preview into all eight Sessions",
  );
  const treeBox = await tree.boundingBox();
  report.check(
    scenario,
    treeBox !== null && treeBox.height > 0,
    "Expanded Session tree remains visibly laid out inside the real sidebar",
  );
  await report.targets(
    page,
    scenario,
    "session-overflow-expanded",
    '[aria-label="Session history"]',
    { minTargets: 20, maxTargets: 60 },
  );
  await resetSequentialFocus(page, scenario);
  const treeRow = tree.locator('[role="treeitem"][tabindex="0"]');
  await browserAssertions()(treeRow).toHaveCount(1);
  const orderedThreadIds = await tree
    .locator('[role="treeitem"]')
    .evaluateAll((rows) =>
      rows.map((row) => row.getAttribute("data-thread-id")),
    );
  assert.equal(orderedThreadIds.length, 8);
  assert.ok(orderedThreadIds.every(Boolean));
  assert.ok(
    orderedThreadIds.includes("keyboard-08"),
    "The newly exposed Session remains in the observed tree order",
  );
  const firstThreadId = orderedThreadIds[0];
  const secondThreadId = orderedThreadIds[1];
  const lastThreadId = orderedThreadIds.at(-1);
  report.check(
    scenario,
    true,
    "Expanded tree Home/End/Arrow expectations bind to the actual ordered DOM row identities",
    { orderedThreadIds },
  );
  await tabToControl(
    page,
    treeRow,
    report,
    scenario,
    "the one roving Session tree stop",
  );
  const rovingTreeRow = await active(page);
  report.check(
    scenario,
    rovingTreeRow.role === "treeitem",
    "Tab reaches the real roving tree row, not only its descendant buttons",
    rovingTreeRow,
  );
  await press(
    page,
    report,
    scenario,
    "End",
    (seen) =>
      seen.threadId === lastThreadId &&
      seen.role === "treeitem",
    "End reaches the actual last expanded Session row without selecting it",
  );
  await press(
    page,
    report,
    scenario,
    "Home",
    (seen, previous) =>
      seen.threadId === firstThreadId &&
      previous.threadId === lastThreadId &&
      seen.role === "treeitem",
    "Home reaches the actual first Session tree item",
  );
  await press(
    page,
    report,
    scenario,
    "ArrowDown",
    (seen, previous) =>
      seen.threadId === secondThreadId &&
      previous.threadId === firstThreadId &&
      seen.role === "treeitem",
    "ArrowDown reaches the actual second expanded Session row",
  );
  await press(
    page,
    report,
    scenario,
    "ArrowUp",
    (seen, previous) =>
      seen.threadId === firstThreadId &&
      previous.threadId === secondThreadId &&
      seen.role === "treeitem",
    "ArrowUp reverses that actual ArrowDown operation",
  );
  await press(
    page,
    report,
    scenario,
    "End",
    (seen) =>
      seen.threadId === lastThreadId &&
      seen.role === "treeitem",
    "End returns to the actual last expanded Session row",
  );
  await press(
    page,
    report,
    scenario,
    "Home",
    (seen) => seen.threadId === firstThreadId && seen.role === "treeitem",
    "Home reaches the actual keyboard-08 row for real Enter activation",
  );
  const session8 = page.locator(
    '[role="treeitem"][data-thread-id="keyboard-08"]',
  );
  report.check(
    scenario,
    (await session8
      .getByRole("button", {
        name: /Open Session Keyboard Session 08/,
        exact: true,
      })
      .count()) === 1,
      "The real Open Session target is present on the row activated by Enter",
  );
  await capture(
    page,
    report,
    scenario,
    `session-overflow-${process.env.ROUND4_VIEWPORT_WIDTH}x${process.env.ROUND4_VIEWPORT_HEIGHT}`,
  );
  await press(
    page,
    report,
    scenario,
    "Enter",
    (seen) => seen.threadId === firstThreadId && seen.ariaSelected === "true",
    "Enter selects the real focused keyboard-08 row exposed by overflow expansion",
  );
  await browserAssertions().poll(() => session8.getAttribute("aria-selected")).toBe("true");
  await page.getByRole("heading", { name: "Keyboard Session 08", exact: true }).waitFor({ state: "visible" });
  await expectActive(
    report,
    scenario,
    page,
    (seen) => seen.threadId === firstThreadId && seen.role === "treeitem",
    "Opening a Session preserves its actual keyboard tree focus",
  );
  await keyboardActivate(
    page,
    settingsOpener(page),
    "Enter",
    report,
    scenario,
    "overflow-selection",
    () => visibleDialogWithFocus(page, "Settings"),
  );
  await page
    .getByRole("dialog", { name: "Settings", exact: true })
    .waitFor({ state: "visible" });
  await press(
    page,
    report,
    scenario,
    "Escape",
    (seen) => seen.dialogs.length === 0,
    "Escape dismisses Settings after overflow Selection",
  );
  await expectActive(
    report,
    scenario,
    page,
    (seen) =>
      settingsOpener(page).evaluate(
        (element) => document.activeElement === element,
      ),
    "Overflow recovery closes Settings to its real opener",
  );
  await keyboardActivate(
    page,
    page.getByRole("button", { name: "Show less", exact: true }),
    "Space",
    report,
    scenario,
    "Show less Session overflow",
    () =>
      page
        .getByRole("button", { name: "Show less", exact: true })
        .count()
        .then((count) => count === 0),
  );
  await browserAssertions()(tree.getByRole("treeitem")).toHaveCount(collapsedRootCount);
}

export function validateEvidenceReport(data, expectedScenarioNames) {
  const requestedScenarioNames = expectedScenarioNames;
  const bindingRecords = data.run?.scenarioScreenshotBindings;
  const boundScenarios = Array.isArray(bindingRecords)
    ? bindingRecords.map(({ scenario }) => scenario)
    : null;
  expectedScenarioNames ??= boundScenarios ?? [];
  if (!requestedScenarioNames &&
    (!boundScenarios?.length || new Set(boundScenarios).size !== boundScenarios.length))
    return ["Report lacks a unique recorded scenario/screenshot binding list"];
  const errors = [];
  if (
    !/^[a-f0-9]{40}$/.test(data.source?.commit ?? "") ||
    !/^[a-f0-9]{40}$/.test(data.source?.base ?? "")
  )
    errors.push(
      "Source HEAD and integration-base commits are missing or invalid",
    );
  if (!/^[a-f0-9]{64}$/.test(data.source?.trackedChangesSha256 ?? ""))
    errors.push("The exact tracked-source patch digest is missing or invalid");
  if (
    data.source?.excludedFinalArtifactDirectory !==
    "docs/evidence/keyboard/round4"
  )
    errors.push("The final-artifact source-freeze exclusion is not explicit");
  if (
    !data.run?.productionWebBuild?.files ||
    Object.keys(data.run.productionWebBuild.files).length === 0
  )
    errors.push("The ordinary production bundle manifest is missing or empty");
  for (const type of ["files", "observedAtCompletion"]) {
    const files = data.run?.fixtureBundle?.[type];
    if (!files || Object.keys(files).length === 0)
      errors.push(`The fixture bundle ${type} manifest is missing or empty`);
    for (const [name, entry] of Object.entries(files ?? {}))
      if (
        !Number.isInteger(entry.bytes) ||
        entry.bytes <= 0 ||
        !/^[a-f0-9]{64}$/.test(entry.sha256 ?? "")
      )
        errors.push(`Invalid fixture bundle ${type} entry: ${name}`);
  }
  for (const [name, entry] of Object.entries(
    data.run?.receivedResources ?? {},
  )) {
    const bundle = data.run?.fixtureBundle?.files?.[name];
    if (
      !bundle ||
      bundle.sha256 !== entry.sha256 ||
      bundle.bytes !== entry.bytes
    )
      errors.push(
        `Browser response does not match the fixture bundle: ${name}`,
      );
  }
  if (!data.run?.receivedResources?.["keyboard-evidence.html"])
    errors.push(
      "The separately built fixture entry was not received by Chromium",
    );
  if (data.run?.resourceErrors?.length)
    errors.push("Browser resource fingerprinting failed");
  for (const scope of data.targetMatters ?? []) {
    if (scope.status !== "pass")
      errors.push(`Target scope ${scope.fixture} did not pass`);
    if (
      !scope.observations?.length ||
      scope.summary?.discovered !== scope.observations.length
    )
      errors.push(
        `Target scope ${scope.fixture} has an empty or inconsistent target projection`,
      );
  }
  const scenarioNames = data.scenarios?.map(({ name }) => name) ?? [];
  if (JSON.stringify(scenarioNames) !== JSON.stringify(expectedScenarioNames))
    errors.push(
      `Selected scenarios differ from the requested unique matrix: ${JSON.stringify({ expected: expectedScenarioNames, actual: scenarioNames })}`,
    );
  if (new Set(scenarioNames).size !== scenarioNames.length)
    errors.push("A scenario name was emitted more than once");
  const sources = data.artifacts?.sources;
  if (
    !sources ||
    typeof sources !== "object" ||
    Array.isArray(sources) ||
    Object.keys(sources).length === 0
  )
    errors.push("No nonoverwriting source-digest map was recorded");
  for (const [name, sha256] of Object.entries(sources ?? {}))
    if (!name || !/^[a-f0-9]{64}$/.test(sha256))
      errors.push(`Invalid source digest: ${name}`);
  const screenshots = data.artifacts?.screenshots;
  const outputPath =
    typeof data.outputPath === "string" && path.isAbsolute(data.outputPath)
      ? path.resolve(data.outputPath)
      : null;
  if (!outputPath)
    errors.push("The report needs an absolute capture output path for its screenshot root");
  if (!Array.isArray(screenshots) || screenshots.length === 0)
    errors.push("No explicit screenshot array was recorded");
  const screenshotIds = new Set();
  const screenshotPaths = new Set();
  for (const screenshot of screenshots ?? []) {
    if (
      !screenshot.id ||
      !/^[a-z0-9][a-z0-9-]*$/.test(screenshot.id) ||
      screenshotIds.has(screenshot.id)
    )
      errors.push(`Missing or duplicate screenshot id: ${screenshot.id}`);
    const expectedScreenshotFile =
      outputPath && /^[a-z0-9][a-z0-9-]*$/.test(screenshot.id)
        ? path
            .relative(
              path.dirname(outputPath),
              path.join(screenshotDirectoryFor(outputPath), `${screenshot.id}.png`),
            )
            .split(path.sep)
            .join("/")
        : null;
    if (
      !screenshot.file ||
      screenshot.file !== expectedScreenshotFile ||
      screenshotPaths.has(screenshot.file)
    )
      errors.push(
        `Missing, overwritten or unstable screenshot path: ${screenshot.file}`,
      );
    if (!/^[a-f0-9]{64}$/.test(screenshot.sha256 ?? ""))
      errors.push(`Invalid screenshot digest: ${screenshot.id}`);
    if (!scenarioNames.includes(screenshot.scenario))
      errors.push(`Screenshot ${screenshot.id} has no selected scenario`);
    if (
      screenshot.geometry?.theme !== "light" ||
      screenshot.geometry?.viewport?.width <= 0 ||
      screenshot.geometry?.viewport?.height <= 0
    )
      errors.push(
        `Screenshot ${screenshot.id} has no valid recorded viewport/theme`,
      );
    screenshotIds.add(screenshot.id);
    screenshotPaths.add(screenshot.file);
  }
  for (const name of scenarioNames)
    if (
      !(screenshots ?? []).some(
        ({ scenario, id }) => scenario === name && id.startsWith(name),
      )
    )
      errors.push(`Scenario ${name} has no identified screenshot`);
  for (const [index, scenario] of (data.scenarios ?? []).entries()) {
    if (scenario.name !== expectedScenarioNames[index])
      errors.push(
        `Unexpected or duplicate scenario identity: ${scenario.name}`,
      );
    if (scenario.status !== "pass")
      errors.push(`Scenario ${scenario.name} is ${scenario.status}`);
    if (scenario.interruption)
      errors.push(`Scenario ${scenario.name} was interrupted`);
    if ((scenario.instrumentationErrors?.length ?? 0) > 0)
      errors.push(`Scenario ${scenario.name} contains instrumentation errors`);
    if (scenario.pendingFocusEvidence)
      errors.push(`Scenario ${scenario.name} has unconsumed focus evidence`);
    const bindings = scenario.focusEvidenceBindings ?? [];
    if (bindings.length !== (scenario.focusStyleComparisons?.length ?? 0))
      errors.push(
        `Scenario ${scenario.name} has an incomplete focus-comparison index`,
      );
    const consumed = new Set();
    for (const binding of bindings) {
      if (
        !Number.isInteger(binding.index) ||
        binding.index < 0 ||
        binding.index >= bindings.length
      )
        errors.push(
          `Scenario ${scenario.name} has an invalid focus comparison index`,
        );
      if (
        typeof binding.consumedBy !== "string" ||
        !/^(?:keyboard-event|focus-assertion)-\d+$/.test(binding.consumedBy)
      )
        errors.push(
          `Scenario ${scenario.name} has unconsumed focus comparison ${binding.index}`,
        );
      else if (consumed.has(binding.consumedBy))
        errors.push(
          `Scenario ${scenario.name} consumed focus evidence more than once via ${binding.consumedBy}`,
        );
      else if (binding.consumedBy.startsWith("keyboard-event-")) {
        const index = Number(
          binding.consumedBy.slice("keyboard-event-".length),
        );
        if (
          scenario.keyboardEvents?.[index]?.focusEvidenceBinding !==
          binding.index
        )
          errors.push(
            `Scenario ${scenario.name} has a broken keyboard/focus back-reference at ${binding.index}`,
          );
      } else {
        const index = Number(
          binding.consumedBy.slice("focus-assertion-".length),
        );
        if (
          !scenario.assertions?.[index] ||
          scenario.assertions[index].status !== "pass"
        )
          errors.push(
            `Scenario ${scenario.name} has a missing focus assertion at ${binding.index}`,
          );
      }
      consumed.add(binding.consumedBy);
    }
    const eventBindings = new Set();
    for (const event of scenario.keyboardEvents ?? []) {
      if (event.focusEvidenceBinding === undefined) continue;
      if (eventBindings.has(event.focusEvidenceBinding))
        errors.push(
          `Scenario ${scenario.name} assigned comparison ${event.focusEvidenceBinding} to two key events`,
        );
      eventBindings.add(event.focusEvidenceBinding);
      const binding = bindings.find(
        ({ index }) => index === event.focusEvidenceBinding,
      );
      if (
        !binding ||
        JSON.stringify(event.focusEvaluation) !==
          JSON.stringify(
            scenario.focusStyleComparisons?.[event.focusEvidenceBinding],
          )
      )
        errors.push(
          `Scenario ${scenario.name} uses the wrong keyed focus comparison`,
        );
      if (event.match?.pass !== true)
        errors.push(
          `Scenario ${scenario.name} has a missing or failed actual keyboard outcome for ${event.key}`,
        );
      if (
        event.match?.nonInteractiveBoundary !== true &&
        event.match?.nativeBoundary !== true &&
        (event.focusEvaluation?.passes !== true ||
          !["direct", "associated"].includes(event.focusEvaluation?.kind))
      )
        errors.push(
          `Scenario ${scenario.name} has no valid passing focus comparison for ${event.key}`,
        );
      if (
        !(event.match?.nonInteractiveBoundary || event.match?.nativeBoundary) &&
        (event.after?.focusVisible !== true ||
          event.after?.inViewport !== true ||
          event.after?.hasComputedIndicator !== true)
      )
        errors.push(
          `Scenario ${scenario.name} lacks a visible indicator on the real focused element for ${event.key}`,
        );
    }
    const inputCounts = [
      scenario.keyboardEvents?.length,
      scenario.cdpDispatches?.length,
      scenario.deliveredKeyEvents?.length,
      scenario.keyInputVerification?.length,
    ];
    if (inputCounts[0] <= 0 || new Set(inputCounts).size !== 1)
      errors.push(
        `Scenario ${scenario.name} has incomplete matching CDP/trusted-DOM/key-outcome counts: ${JSON.stringify(inputCounts)}`,
      );
    if (
      scenario.keyInputVerification?.some(
        ({ deliveryPass }) => deliveryPass !== true,
      )
    )
      errors.push(
        `Scenario ${scenario.name} has an unverified trusted key delivery`,
      );
    for (const binding of bindings) {
      if (
        typeof binding.consumedBy === "string" &&
        binding.consumedBy.startsWith("focus-assertion-")
      ) {
        const focus = scenario.focusStyleComparisons?.[binding.index];
        if (!focus?.passes)
          errors.push(
            `Scenario ${scenario.name} binds a failed focus appearance comparison to an assertion`,
          );
      }
    }
  }
  return [...new Set(errors)];
}

export function scenarioScreenshotContracts(definitions) {
  const labels = {
    "first-run": ["first-run-light"],
    "provider-recovery": [
      "provider-recovery-settings-agent",
      "provider-recovery-settings-editor",
    ],
    "ordinary-desktop": [
      "ordinary-desktop-shell",
      "ordinary-desktop-collapsed",
    ],
    "inspector-tabs": [
    "inspector-tabs-desktop-keyboard",
    "inspector-tabs-settings-general",
    ],
    "session-overflow": ["session-overflow"],
  };
  return definitions.map(({ name, scene, width, height }) => {
    if (!labels[name]) throw new Error(`Unknown scenario contract: ${name}`);
    return {
      scenario: name,
      scene,
      viewport: { width, height },
      screenshots: labels[name].map((label) =>
        `${label}-${width}x${height}`,
      ),
    };
  });
}

async function fileManifest(root) {
  const files = {};
  async function visit(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile()) {
        if (!/\.(?:html|css|js|svg|png|woff2)$/i.test(entry.name)) continue;
        files[path.relative(root, file).split(path.sep).join("/")] = {
          bytes: (await stat(file)).size,
          sha256: await digest(file),
        };
      }
    }
  }
  await visit(root);
  return files;
}

export async function verifyEvidenceArtifacts(data, output) {
  const errors = validateEvidenceReport(
    data,
    data.scenarios?.map(({ name }) => name) ?? [],
  );
  for (const [name, expected] of Object.entries(data.artifacts.sources)) {
    try {
      const actual = await digest(path.join(repository, name));
      if (actual !== expected)
        errors.push(`Source digest changed during the run: ${name}`);
    } catch (error) {
      errors.push(
        `Source digest cannot be verified: ${name}: ${error.message}`,
      );
    }
  }
  for (const contract of data.run?.scenarioScreenshotBindings ?? []) {
    const saved = (data.artifacts.screenshots ?? []).filter(
      ({ scenario }) => scenario === contract.scenario,
    );
    for (const id of contract.screenshots) {
      const matches = saved.filter((image) => image.id === id);
      if (matches.length !== 1)
        errors.push(`Missing or duplicate actual screenshot ${contract.scenario}/${id}`);
    }
    for (const image of saved) {
      if (!contract.screenshots.includes(image.id))
        errors.push(`Unbound screenshot identity: ${contract.scenario}/${image.id}`);
      if (image.fixture !== contract.scene)
        errors.push(`Scene mismatch for ${image.scenario}/${image.id}`);
      if (image.geometry?.viewport?.width !== contract.viewport.width || image.geometry?.viewport?.height !== contract.viewport.height)
        errors.push(`Viewport mismatch for ${image.scenario}/${image.id}`);
      if (image.documentScene !== contract.scene)
        errors.push(`Document scene mismatch for ${image.scenario}/${image.id}`);
    }
  }
  for (const screenshot of data.artifacts.screenshots) {
    try {
      const actual = await digest(
        path.resolve(path.dirname(output), screenshot.file),
      );
      if (actual !== screenshot.sha256)
        errors.push(`Screenshot digest mismatch: ${screenshot.id}`);
    } catch (error) {
      errors.push(
        `Screenshot cannot be verified: ${screenshot.id}: ${error.message}`,
      );
    }
  }
  for (const [label, build] of [
    ["Production web", data.run?.productionWebBuild],
    ["Fixture", data.run?.fixtureBundle],
  ]) {
    const recorded = build?.files ?? {};
    let observed = build?.observedAtCompletion ?? {};
    if (label === "Production web") {
      try {
        observed = await fileManifest(path.join(desktop, "dist"));
      } catch (error) {
        // Git-ignored build output still has to be supplied to verify a stale
        // claim. Report its absence as an integrity failure, never a crash or
        // permission to use the fixture build as the shipped web bundle.
        observed = {};
        errors.push(`Production web bundle cannot be verified: ${error.message}`);
      }
    }
    if (
      JSON.stringify(Object.keys(recorded).sort()) !==
      JSON.stringify(Object.keys(observed).sort())
    )
      errors.push(`${label} bundle file set changed during the run`);
    for (const [name, entry] of Object.entries(recorded)) {
      if (
        entry.sha256 !== observed[name]?.sha256 ||
        entry.bytes !== observed[name]?.bytes
      )
        errors.push(`${label} bundle file changed during the run: ${name}`);
    }
  }
  if (data.run?.fixtureBundle) {
    for (const [name, entry] of Object.entries(
      data.run.receivedResources ?? {},
    )) {
      if (entry.sha256 !== data.run.fixtureBundle.files[name]?.sha256)
        errors.push(
          `Browser resource did not match the fixture bundle: ${name}`,
        );
    }
  }
  try {
    const actualChanges = await trackedSourcePatchDigest(
      data.source?.commit,
      Object.keys(data.artifacts.sources),
    );
    if (actualChanges !== data.source?.trackedChangesSha256)
      errors.push("The exact tracked source patch changed during the run");
  } catch (error) {
    errors.push(`The exact source provenance cannot be verified: ${error.message}`);
  }
  return [...new Set(errors)];
}

export async function run(output) {
  const dist = path.join(desktop, "dist");
  if (
    !existsSync(path.join(dist, "index.html")) ||
    !existsSync(path.join(dist, "web-build.json"))
  ) {
    throw new Error(
      "The production desktop web build is absent or incomplete; run npm run build:web --prefix desktop first.",
    );
  }
  const screenshotDist = await (
    await import("node:fs/promises")
  ).mkdtemp(
    path.join(
      process.env.TMPDIR || "/data/tmp",
      "round4-production-screenshot-",
    ),
  );
  const { mergeConfig, build } = require("vite", { paths: [desktop] });
  const baseConfig = await import(
    pathToFileURL(path.join(desktop, "vite.config.ts")).href
  );
  await build(
    mergeConfig(
      { ...baseConfig.default, configFile: false },
      {
        configFile: false,
        mode: "web",
        root: desktop,
        envDir: desktop,
        cacheDir: path.join(screenshotDist, ".vite-cache"),
        build: {
          outDir: screenshotDist,
          emptyOutDir: true,
          sourcemap: false,
          minify: "oxc",
          rollupOptions: {
            input: path.join(desktop, "keyboard-evidence.html"),
          },
        },
      },
    ),
  );
  const bundle = path.join(screenshotDist, "keyboard-evidence.html");
  assert(
    existsSync(bundle),
    "Vite must emit the real screenshot App fixture entry",
  );
  const browser = await browserVersion();
  const { chromium } = require("playwright");
  const sources = await sourceVersion();
  const fixtureMatrix = [
    {
      scene: "onboarding",
      viewport: { width: 1440, height: 900 },
      projects: 0,
      threads: 0,
    },
    {
      scene: "artifacts",
      viewport: { width: 1440, height: 900 },
      projects: 1,
      threads: 1,
    },
    {
      scene: "round4-overflow",
      viewport: { width: 1280, height: 900 },
      projects: 1,
      threads: 8,
    },
  ];
  const filteredFixtures = fixtureMatrix.filter(
    ({ scene }) =>
      !process.env.ROUND4_STATE_FILTER ||
      new RegExp(process.env.ROUND4_STATE_FILTER, "u").test(scene),
  );
  for (const fixture of filteredFixtures)
    assert(
      ["onboarding", "artifacts", "round4-overflow"].includes(fixture.scene),
    );
  const { server, url } = await staticServer(screenshotDist);
  const health = await fetch(`${url}/ok`);
  checkFixtureReadiness(
    { status: health.status, contentType: health.headers.get("content-type") },
    "/ok",
    { document: true, projects: 0, threads: 0 },
    await health.text(),
  );
  process.env.ROUND4_FIXTURE_URL = `${url}/keyboard-evidence.html?screen=SCENE&theme=light&width=1440&height=900`;
  const launched = await chromium.launch({
    executablePath: browser.executable,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
    env: { ...process.env, TMPDIR: process.env.TMPDIR || "/data/tmp" },
  });
  process.env.ROUND4_VIEWPORT_WIDTH = "1440";
  process.env.ROUND4_VIEWPORT_HEIGHT = "900";
  const context = await launched.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    locale: "en-US",
    offline: false,
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    try {
      localStorage.clear();
      sessionStorage.clear();
    } catch {
      // A loopback browser may deny persistent storage; that is not a pass exemption.
    }
  });
  await page.addInitScript(installBrowserKeyInstrumentation);
  const report = new Reporter(browser, sources, filteredFixtures);
  report.data.run.serverAddress = url;
  report.data.run.bundleSha256 = await digest(bundle);
  report.data.run.productionWebBuild = {
    indexSha256: await digest(path.join(desktop, "dist/index.html")),
    manifestSha256: await digest(path.join(desktop, "dist/web-build.json")),
    manifest: JSON.parse(
      await readFile(path.join(desktop, "dist/web-build.json"), "utf8"),
    ),
    files: await fileManifest(dist),
  };
  report.data.run.fixtureBundle = {
    entry: "keyboard-evidence.html",
    files: await fileManifest(screenshotDist),
    observedAtCompletion: null,
  };
  report.data.run.fingerprintScope =
    "SHA-256 over exact bytes of every emitted HTML, CSS, JS, SVG, PNG and WOFF2 file in the normal production web build and the separately built fixture. Browser response bodies are compared with the served fixture manifest. source.commit/base + trackedChangesSha256 + artifacts.sources bind unmerged committed source, its exact tracked patch and the untracked harness/fixture sources. The final artifact directory is excluded from that source patch and is hashed separately; no cryptographic signature or conformance certificate is implied.";
  report.data.run.receivedResources = {};
  report.data.run.resourceErrors = [];
  report.data.run.metricsSha256 = await digest(
    path.join(scripts, "round4-keyboard-metrics.mjs"),
  );
  report.data.run.harnessSha256 = await digest(fileURLToPath(import.meta.url));
  const cleanup = async () => {
    await context.close().catch((error) => console.warn(error));
    await launched.close().catch((error) => console.warn(error));
    await new Promise((resolve) => server.close(() => resolve()));
    await rm(screenshotDist, { recursive: true, force: true });
  };
  await page.route("**/*", async (route) => {
    const destination = new URL(route.request().url());
    if (
      destination.hostname === "127.0.0.1" &&
      destination.port === new URL(url).port
    )
      await route.continue();
    else {
      report.check(
        report.current ?? {
          name: "initialization",
          status: "fail",
          assertions: [],
          keyboardEvents: [],
        },
        false,
        "All browser traffic is loopback-only",
        { hostname: destination.hostname, href: destination.pathname },
      );
      await route.abort("blockedbyclient");
    }
  });
  page.on("pageerror", (error) =>
    report.data.pageErrors.push({
      message: error.message.slice(0, 500),
      name: error.name,
    }),
  );
  page.on("console", (message) => {
    if (message.type() === "error")
      report.data.consoleErrors.push({
        text: message.text().slice(0, 500),
        url: message.location().url,
      });
  });
  page.on("requestfailed", (request) => {
    if (request.url().startsWith(url))
      report.data.fixtureRequests.push({
        failedLocalAsset: new URL(request.url()).pathname,
        reason: request.failure()?.errorText,
      });
  });
  page.on("requestfinished", (request) =>
    report.data.fixtureRequests.push({
      method: request.method(),
      pathname: new URL(request.url()).pathname,
      status: "finished",
    }),
  );
  page.on("response", (response) => {
    void (async () => {
      const destination = new URL(response.url());
      const name = destination.pathname.replace(/^\//, "");
      if (!Object.hasOwn(report.data.run.fixtureBundle.files, name)) return;
      const body = Buffer.from(await response.body());
      if (response.status() !== 200)
        throw new Error(
          `Unexpected fixture HTTP response ${response.status()} for ${name}`,
        );
      report.data.run.receivedResources[name] = {
        bytes: body.length,
        sha256: createHash("sha256").update(body).digest("hex"),
      };
    })().catch((error) => {
      report.data.run.resourceErrors.push({
        message: error.message,
        url: response.url(),
      });
    });
  });
  for (const name of [
    "desktop/src/screenshot/Round4KeyboardFixture.tsx",
    "desktop/src/screenshot/round4KeyboardEvidence.tsx",
    "desktop/src/screenshot/fixtures.ts",
    "desktop/keyboard-evidence.html",
    "desktop/scripts/round4-keyboard-metrics.mjs",
    "desktop/scripts/round4-keyboard-evidence.mjs",
    "desktop/scripts/round4-keyboard-evidence.test.mjs",
    "desktop/src/components/dialogStack.ts",
    "desktop/src/components/Dialog.test.tsx",
    "desktop/src/features/settings/ConnectionSettings.module.css",
    "desktop/src/features/navigation/DesktopSidebar.module.css",
    "desktop/src/features/settings/SettingsDialog.module.css",
    "desktop/src/features/execution/TranscriptModePicker.module.css",
    "desktop/src/features/thread/ConversationSplitter.module.css",
    "desktop/dist/web-build.json",
    "desktop/dist/index.html",
  ]) {
    assert(!Object.hasOwn(report.data.artifacts.sources, name));
    report.data.artifacts.sources[name] = await digest(
      path.join(repository, name),
    );
  }
  const changedSources = await promisify(execFileCallback)(
    "git",
    [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--",
      ".",
      ":(exclude)docs/evidence/keyboard/round4",
    ],
    { cwd: repository },
  );
  for (const entry of changedSources.stdout.split("\n").filter(Boolean)) {
    const name = entry.slice(3);
    if (/(?:^|\/)\.env(?:\.|$)|\.(?:key|pem)$/i.test(name))
      throw new Error(
        `Refusing to fingerprint a secret-shaped source path: ${name}`,
      );
    if (!Object.hasOwn(report.data.artifacts.sources, name))
      report.data.artifacts.sources[name] = await digest(
        path.join(repository, name),
      );
  }
  const screenshotOutput = screenshotDirectoryFor(output);
  await rm(screenshotOutput, { recursive: true, force: true });
  await mkdir(screenshotOutput, { recursive: true });
  report.data.outputPath = path.resolve(output);
  process.env.ROUND4_SCREENSHOT_ROOT = screenshotOutput;
  let selectedScenarioNames = [];
  try {
    const definitions = [
      {
        name: "first-run",
        scene: "onboarding",
        width: 1440,
        height: 900,
        execute: firstRun,
      },
      {
        name: "provider-recovery",
        scene: "onboarding",
        width: 1440,
        height: 900,
        execute: provider,
      },
      {
        name: "ordinary-desktop",
        scene: "artifacts",
        width: 1440,
        height: 900,
        execute: desktopKeyboard,
      },
      {
        name: "inspector-tabs",
        scene: "artifacts",
        width: 1440,
        height: 900,
        execute: inspectorTabs,
      },
      {
        name: "session-overflow",
        scene: "round4-overflow",
        width: 1280,
        height: 900,
        execute: overflow,
      },
    ];
    const selectedScenarios = definitions.filter(({ name, scene }) => {
      if (!process.env.ROUND4_STATE_FILTER) return true;
      const filter = new RegExp(process.env.ROUND4_STATE_FILTER, "u");
      return filter.test(scene) || filter.test(name);
    });
    selectedScenarioNames = selectedScenarios.map(({ name }) => name);
    report.data.run.scenarioScreenshotBindings =
      scenarioScreenshotContracts(selectedScenarios);
    assert.equal(
      new Set(selectedScenarioNames).size,
      selectedScenarioNames.length,
    );
    for (const execution of selectedScenarios) {
      await page.setViewportSize({
        width: execution.width,
        height: execution.height,
      });
      process.env.ROUND4_VIEWPORT_WIDTH = String(execution.width);
      process.env.ROUND4_VIEWPORT_HEIGHT = String(execution.height);
      try {
        // A failed scene must never suppress measured results from its peers.
        await execution.execute(page, report);
      } catch (error) {
        report.current ??= report.scenario(
          "initialization",
          "Unexpected runner initialization state",
        );
        report.current.status = "fail";
        report.current.interruption = {
          name: error.name,
          message: error.message,
          stack: error.stack,
        };
        console.error(error);
      }
    }
    const finalScenario =
      report.data.scenarios.at(-1) ??
      report.scenario("initialization", "no selected scenario ran");
    report.check(
      finalScenario,
      report.data.consoleErrors.length === 0,
      "No real-browser error console was downgraded",
      report.data.consoleErrors,
    );
    report.check(
      finalScenario,
      report.data.pageErrors.length === 0,
      "No uncaught page errors",
      report.data.pageErrors,
    );
    const localFailures = report.data.fixtureRequests.filter(
      (request) => request.failedLocalAsset,
    );
    report.check(
      finalScenario,
      localFailures.length === 0,
      "Every production asset loaded",
      localFailures,
    );
  } catch (error) {
    if (report.current) {
      report.current.status = "fail";
      report.current.interruption = {
        name: error.name,
        message: error.message,
        stack: error.stack,
      };
    } else
      report.data.setupFailure = {
        name: error.name,
        message: error.message,
        stack: error.stack,
      };
    console.error(error);
  } finally {
    report.data.run.fixtureBundle.observedAtCompletion =
      await fileManifest(screenshotDist);
    await cleanup();
  }
  const metrics = Object.fromEntries(
    ["scenarios", "targetMatters"].map((key) => [key, report.data[key].length]),
  );
  metrics.screenshots = report.data.artifacts.screenshots.length;
  const assertionCount = report.data.scenarios.reduce(
    (count, scenario) => count + scenario.assertions.length,
    0,
  );
  const keyboardEvents = report.data.scenarios.reduce(
    (count, scenario) => count + scenario.keyboardEvents.length,
    0,
  );
  const eventMatches = report.data.scenarios
    .flatMap((scenario) => scenario.keyboardEvents)
    .filter((event) => event.match && "pass" in event.match);
  report.data.summary = {
    ...metrics,
    assertions: assertionCount,
    assertionFailures: report.data.scenarios
      .flatMap((scenario) => scenario.assertions)
      .filter((check) => check.status === "fail").length,
    keyboardEvents,
    eventMatches: eventMatches.length,
    keyboardFailures: eventMatches.filter((event) => !event.match.pass).length,
    targetControls: report.data.targetMatters.reduce(
      (sum, audit) => sum + audit.summary.discovered,
      0,
    ),
    target24DirectPasses: report.data.targetMatters.reduce(
      (sum, audit) => sum + audit.summary.directPass,
      0,
    ),
    targetFailures: report.data.targetMatters.reduce(
      (sum, audit) => sum + audit.summary.failures,
      0,
    ),
    targetSpacingExceptions: report.data.targetMatters.reduce(
      (sum, audit) => sum + audit.summary.spacing,
      0,
    ),
    targetEquivalentCandidates: report.data.targetMatters.reduce(
      (sum, audit) => sum + audit.summary.equivalentCandidate,
      0,
    ),
    targetInlineExceptions: report.data.targetMatters.reduce(
      (sum, audit) => sum + audit.summary.inline,
      0,
    ),
    protocolErrors: report.data.targetMatters.reduce(
      (sum, audit) => sum + audit.protocolErrors.length,
      0,
    ),
    physicalMeasurementFailures: report.data.targetMatters.reduce(
      (sum, audit) => sum + (audit.summary.physicalFailures ?? 0),
      0,
    ),
    instrumentationFailures: report.data.scenarios.reduce(
      (sum, scenario) => sum + (scenario.instrumentationErrors?.length ?? 0),
      0,
    ),
    consoleErrors: report.data.consoleErrors.length,
    pageErrors: report.data.pageErrors.length,
    incompleteScenarios: report.data.scenarios.filter(
      (scenario) => scenario.interruption,
    ).length,
  };
  const allEvents = report.data.scenarios.flatMap(
    (scenario) => scenario.keyboardEvents,
  );
  const evidenceIntegrityFailures = [
    ...validateEvidenceReport(report.data, selectedScenarioNames),
    ...(await verifyEvidenceArtifacts(report.data, output)),
  ];
  report.data.evidenceIntegrityFailures = evidenceIntegrityFailures;
  report.data.summary.evidenceIntegrityFailures =
    evidenceIntegrityFailures.length;
  const minimumEvidenceFailures = [
    report.data.scenarios.length === 5
      ? null
      : "the five-scenario matrix did not complete",
    report.data.targetMatters.length < 5
      ? "fewer than five target-sized scenes"
      : null,
    !allEvents.some(({ key }) => key === "Tab") ? "no real Tab" : null,
    !allEvents.some(({ key }) => key === "Shift+Tab")
      ? "no real Shift+Tab"
      : null,
    !["Tab", "Shift+Tab", "Enter", "Space", "Escape"].every((key) =>
      allEvents.some((event) => event.key === key),
    )
      ? "one or more required keys are missing"
      : null,
    report.data.setupFailure ? "harness setup failed" : null,
    report.data.summary.incompleteScenarios ? "scenario interrupted" : null,
    report.data.summary.instrumentationFailures
      ? "trusted-key instrumentation failed"
      : null,
    evidenceIntegrityFailures.length
      ? "source, screenshot, focus-binding, or scenario-integrity validation failed"
      : null,
    report.data.scenarios.some((scenario) => scenario.status !== "pass")
      ? "one or more scenarios did not pass"
      : null,
  ].filter(Boolean);
  report.data.summary.minimumEvidenceFailures = minimumEvidenceFailures.length;
  report.data.minimumEvidenceFailures = minimumEvidenceFailures;
  report.data.status = "pass";
  // Deliberately explicit: a status never masks a new failure category.
  if (
    report.data.summary.assertionFailures ||
    report.data.summary.keyboardFailures ||
    report.data.summary.targetFailures ||
    report.data.summary.protocolErrors ||
    report.data.summary.consoleErrors ||
    report.data.summary.pageErrors ||
    report.data.summary.instrumentationFailures ||
    report.data.summary.evidenceIntegrityFailures ||
    minimumEvidenceFailures.length ||
    report.data.fixtureRequests.some((request) => request.failedLocalAsset) ||
    report.data.setupFailure
  )
    report.data.status = "fail";
  report.data.finishedAt = new Date().toISOString();
  await mkdir(path.dirname(output), { recursive: true });
  const temporary = `${output}.${process.pid}.tmp.json`;
  await writeFile(temporary, JSON.stringify(report.data, null, 2) + "\n");
  await rename(temporary, output);
  console.log("\nSTATUS: " + report.data.status);
  console.log(JSON.stringify(report.data.summary, null, 2));
  console.log(`Evidence: ${output}`);
  return report.data.status === "pass" ? 0 : 1;
}

/** A taller window must allocate space to Sessions, not below the footer. */
export function sidebarResizeErrors(before, after, restored) {
  const errors = [];
  for (const [label, sample] of Object.entries({ before, after, restored })) {
    for (const region of ["projectList", "footer"]) {
      if (
        !Number.isFinite(sample?.[region]?.top) ||
        !Number.isFinite(sample?.[region]?.bottom) ||
        !Number.isFinite(sample?.[region]?.height)
      )
        errors.push(`${label} ${region} has incomplete measured geometry`);
    }
    if (!Number.isFinite(sample?.projectList?.clientHeight))
      errors.push(`${label} Session history scrollport's client height is missing`);
    if (!Number.isFinite(sample?.sessionContent?.height))
      errors.push(`${label} expanded Session tree's content height is missing`);
    if (
      Math.abs(
        (sample?.projectList?.clientHeight ?? NaN) -
          (sample?.projectList?.height ?? NaN),
      ) > 1 ||
      !sample?.projectList?.scrollPortIsOwnBox
    )
      errors.push(`${label} Session history geometry is not its actual scrollport`);
    if (sample?.projectList?.bottom > sample?.footer?.top + 1)
      errors.push(`${label} Session content reaches underneath the pinned footer`);
  }
  const delta = after?.viewport?.height - before?.viewport?.height;
  if (before?.viewport?.height !== 900 || after?.viewport?.height !== 1400)
    errors.push("The measured resize must be an actual 900-to-1400 CSS px resize");
  if (after?.viewport?.width !== before?.viewport?.width)
    errors.push("The tall-window check inadvertently changed viewport width");
  if (restored?.viewport?.height !== 900)
    errors.push("The declared scenario viewport was not restored");
  for (const region of ["projectList", "sessionContent"]) {
    const growth = (after?.[region]?.height ?? 0) - (before?.[region]?.height ?? 0);
    const restoration = (restored?.[region]?.height ?? 0) - (before?.[region]?.height ?? 0);
    if (!Number.isFinite(growth) || (region === "projectList" ? Math.abs(growth - delta) > 1 : growth < 0))
      errors.push(
        region === "projectList"
          ? `${region} grew ${growth} CSS px instead of the ${delta} CSS px viewport increase`
          : "Expanded Session tree content shrank during a viewport-only resize",
      );
    if (Math.abs(restoration) > 1)
      errors.push(`${region} did not return to its original height after resize`);
  }
  const destinationGrowth = (after?.destinations?.height ?? 0) - (before?.destinations?.height ?? 0);
  if (Math.abs(destinationGrowth) > 1)
    errors.push(`Destinations absorbed ${destinationGrowth} CSS px that belongs to Sessions`);
  const footerDelta = (after?.footer?.top ?? 0) - (before?.footer?.top ?? 0);
  if (Math.abs(footerDelta - delta) > 1)
    errors.push(`The pinned footer moved by ${footerDelta} CSS px instead of ${delta}`);
  if (Math.abs((restored?.footer?.top ?? 0) - (before?.footer?.top ?? 0)) > 1)
    errors.push("The footer did not return to its original position");
  if (after?.projectDisclosure !== true)
    errors.push("The tall-window measurement collapsed the actual project disclosure");
  return [...new Set(errors)];
}

async function measureSidebarResize(page, report, scenario) {
  const measure = () => page.evaluate(() => {
    const sidebar = document.querySelector(
      'aside[aria-label="Projects and Sessions"]',
    );
    const list = sidebar?.querySelector('nav[aria-label="Session history"]');
    const footer = sidebar?.querySelector(":scope > footer");
    const tree = sidebar?.querySelector('[role="tree"][aria-label="Sessions by lineage"]');
    const destinations = sidebar?.querySelector('nav[aria-label="Dirgha destinations"]');
    if (!sidebar || !list || !footer || !tree || !destinations)
      throw new Error("Missing actual expanded sidebar geometry for the tall-window check");
    const bounds = (element) => {
      const rect = element.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, height: rect.height };
    };
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      projectList: {
        ...bounds(list),
        clientHeight: list.clientHeight,
        scrollHeight: list.scrollHeight,
        scrollPortIsOwnBox: getComputedStyle(list).overflowY === "auto",
      },
      sessionContent: bounds(tree.parentElement),
      destinations: bounds(destinations),
      footer: bounds(footer),
      projectDisclosure:
        sidebar.querySelector(
          'button[aria-controls="project-sessions-project-dirgha"]',
        )?.getAttribute("aria-expanded") === "true",
    };
  });
  const before = await measure();
  await page.setViewportSize({ width: before.viewport.width, height: 1400 });
  await settle(page);
  const after = await measure();
  await page.setViewportSize({
    width: Number(process.env.ROUND4_VIEWPORT_WIDTH),
    height: Number(process.env.ROUND4_VIEWPORT_HEIGHT),
  });
  await settle(page);
  const restored = await measure();
  const errors = sidebarResizeErrors(before, after, restored);
  const measurement = { before, after, restored, errors };
  scenario.tallWindowLayout = measurement;
  report.check(
    scenario,
    errors.length === 0,
    "The real 900-to-1400 CSS px resize grows the Session history scrollport without growing Destinations, keeps the footer pinned, and restores the original geometry",
    measurement,
  );
}

export function parseHarnessArgs(args) {
  const options = { run: false, reportOnly: false, output: null, input: null, states: null };
  const seen = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (seen.has(argument)) throw new Error(`Duplicate harness argument ${argument}`);
    seen.add(argument);
    if (argument === "--run") options.run = true;
    else if (argument === "--report-only") options.reportOnly = true;
    else if (
      ["--output", "--states", "--input"].includes(argument) &&
      args[index + 1] &&
      !args[index + 1].startsWith("--")
    ) {
      options[argument.slice(2)] = args[index + 1];
      index += 1;
    } else
      throw new Error(
        `Invalid harness argument ${JSON.stringify(argument)} at ${index}; accepts only --run, --report-only, --output <path>, --input <path>, and --states <regular-expression>.`,
      );
  }
  if (!options.run && !options.reportOnly)
    throw new Error("Choose either --run or --report-only; no development server or fallback exists.");
  if (options.run && options.reportOnly)
    throw new Error("--run and --report-only are mutually exclusive.");
  if (options.reportOnly && (!options.input || options.output || options.states))
    throw new Error("--report-only requires --input <report> and accepts no capture options.");
  if (options.run && options.input)
    throw new Error("--input is only valid with --report-only.");
  if (options.states !== null) new RegExp(options.states, "u");
  return options;
}

/** Read-only verification: no build, server, browser or evidence mutation. */
export async function verifyExistingReport(input) {
  const reportPath = path.resolve(input);
  const data = JSON.parse(await readFile(reportPath, "utf8"));
  assert.equal(data.protocol, ROUND4_TARGET_AUDITOR_FORMAT, "Unsupported evidence report protocol");
  assert.equal(data.schema, "dirgha.round4.keyboard-target-size-evidence.v1", "Unsupported evidence report schema");
  const errors = [
    ...validateEvidenceReport(data),
    ...(await verifyEvidenceArtifacts(data, reportPath)),
  ];
  console.log(JSON.stringify({
    status: errors.length === 0 && data.status === "pass" ? "pass" : "fail",
    report: reportPath,
    summary: data.summary,
    evidenceIntegrityFailures: errors,
  }, null, 2));
  return errors.length === 0 && data.status === "pass" ? 0 : 1;
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log(
      "Usage: npm run build:web --prefix desktop && TMPDIR=/data/tmp node desktop/scripts/round4-keyboard-evidence.mjs --run [--output <path>] [--states <regular-expression>]\n" +
        "Read-only check: node desktop/scripts/round4-keyboard-evidence.mjs --report-only --input docs/evidence/keyboard/round4/report.json",
    );
    process.exitCode = 0;
  } else {
    const parsed = parseHarnessArgs(args);
    if (parsed.reportOnly) {
      process.exitCode = await verifyExistingReport(parsed.input);
    } else {
      const output = path.resolve(
        parsed.output ??
          path.join(repository, "docs/evidence/keyboard/round4/report.json"),
      );
      if (parsed.states) process.env.ROUND4_STATE_FILTER = parsed.states;
      process.exitCode = await run(output);
    }
  }
}
