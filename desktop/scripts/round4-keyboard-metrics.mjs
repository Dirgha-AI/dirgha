/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Real-DOM and pure-geometry helpers for SC 2.5.8 Target Size (Minimum).
 *
 * The browser function has no imports or closure variables: Playwright can
 * serialize it into the page. It records observations, not a conformance
 * certificate. `inline`, `user-agent`, and presentation/user-agent-control
 * are reported separately and are never silently promoted to measured passes.
 */

export const TARGET_MINIMUM_CSS_PX = 24;
export const ROUND4_TARGET_AUDITOR_FORMAT = "round4-target-audit.v1";

/** Select active native and ARIA controls. Custom controls still need native focus. */
export const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not(:disabled)",
  "input:not(:disabled):not([type=hidden])",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "summary",
  "audio[controls]",
  "video[controls]",
  "[contenteditable=true]:not([contenteditable=false])",
  "[role=button]",
  "[role=link]",
  "[role=menuitem]",
  "[role=menuitemcheckbox]",
  "[role=menuitemradio]",
  "[role=switch]",
  "[role=tab]",
  "[role=checkbox]",
  "[role=radio]",
  "[role=option]",
  "[role=combobox]",
  "[role=slider]",
  "[role=gridcell]",
  "[role=treeitem]",
  "[tabindex]",
].join(",");

function round(value) {
  return Math.round((value + Number.EPSILON) * 1e6) / 1e6;
}

export function targetSpacing(
  { left, top, width, height },
  candidate = null,
  minimum = TARGET_MINIMUM_CSS_PX,
) {
  if (
    ![left, top, width, height].every(Number.isFinite) ||
    width < 0 ||
    height < 0
  )
    throw new Error("Target geometry must be finite");
  const center = { x: left + width / 2, y: top + height / 2 };
  if (!candidate)
    return {
      passes: false,
      minimumOffsetPx: minimum / 2,
      offsetPx: null,
      radiusOfUndersizedPeerPx: null,
      peer: null,
    };
  const {
    left: peerLeft,
    top: peerTop,
    width: peerWidth,
    height: peerHeight,
  } = candidate;
  if (
    ![peerLeft, peerTop, peerWidth, peerHeight].every(Number.isFinite) ||
    peerWidth < 0 ||
    peerHeight < 0
  )
    throw new Error("Peer geometry must be finite");
  if (
    center.x >= peerLeft &&
    center.x <= peerLeft + peerWidth &&
    center.y >= peerTop &&
    center.y <= peerTop + peerHeight
  ) {
    return {
      passes: false,
      minimumOffsetPx: minimum / 2,
      offsetPx: 0,
      radiusOfUndersizedPeerPx: null,
      peer: { ...candidate },
    };
  }
  const closestPoint = {
    x: Math.max(peerLeft, Math.min(center.x, peerLeft + peerWidth)),
    y: Math.max(peerTop, Math.min(center.y, peerTop + peerHeight)),
  };
  const offsetToEdgePx = Math.hypot(
    center.x - closestPoint.x,
    center.y - closestPoint.y,
  );
  const peerIsLarge = peerWidth >= minimum && peerHeight >= minimum;
  const radius = peerIsLarge ? null : minimum / 2;
  // The target's 24px circle must miss the peer's actual target, or the
  // 24px circle of an undersized peer. Its clearance is therefore measured
  // against a 12px radius, not a second 24px offset. These are the official
  // 20px targets + 4px gap and 16px target + 4px gap from a large peer cases.
  const offsetToSmallPeerPx = peerIsLarge
    ? Infinity
    : Math.hypot(
        center.x - (peerLeft + peerWidth / 2),
        center.y - (peerTop + peerHeight / 2),
      ) - radius;
  const offset =
    Math.round(Math.min(offsetToEdgePx, offsetToSmallPeerPx) * 1e6) / 1e6;
  return {
    passes: offset >= minimum / 2,
    minimumOffsetPx: minimum / 2,
    offsetPx: offset,
    radiusOfUndersizedPeerPx: radius,
    center: { x: round(center.x), y: round(center.y) },
    closestPoint: { x: round(closestPoint.x), y: round(closestPoint.y) },
    peer: {
      left: peerLeft,
      top: peerTop,
      width: peerWidth,
      height: peerHeight,
    },
  };
}

/** All undersized targets require a measured exception to enter the protocol. */
export function targetProtocol(targets, minimum = TARGET_MINIMUM_CSS_PX) {
  const summaries = {
    discovered: targets.length,
    measured: targets.length,
    directPass: 0,
    spacing: 0,
    inline: 0,
    userAgent: 0,
    equivalentCandidate: 0,
    failures: 0,
  };
  const details = targets.map((target) => {
    const physicalInvalid = target.physicalMatch === false;
    const small =
      target.rect.width < minimum ||
      target.rect.height < minimum ||
      physicalInvalid;
    const directPass = !small && !physicalInvalid;
    const equivalentCandidate =
      small &&
      target.label.length > 0 &&
      targets.some(
        (peer) =>
          peer !== target &&
          peer.label.trim().toLocaleLowerCase() ===
            target.label.trim().toLocaleLowerCase(),
      );
    const observedPeers = targets
      .filter((peer) => peer !== target)
      .map((peer) => ({
        peer,
        // Browser measurements use only co-visible effective hit rectangles.
        // Pure geometry fixtures without a peer map retain their explicit rects.
        rect:
          target.peerGeometry === undefined
            ? peer.rect
            : target.peerGeometry[peer.auditToken],
      }))
      .filter(({ rect }) => rect !== undefined && rect !== null);
    const peerSpacings = observedPeers.map(({ peer, rect }) => ({
      peer,
      exception: targetSpacing(target.rect, rect, minimum),
    }));
    // A single distant peer cannot hide a collision with another. Preserve
    // the minimum clearance to every co-visible peer and all blocking peers.
    const spacing =
      peerSpacings.length === 0
        ? {
            ...targetSpacing(target.rect),
            passes: true,
            reason: "No co-visible peer requires spacing clearance",
          }
        : peerSpacings
            .map(({ exception }) => exception)
            .reduce((nearest, candidate) =>
              candidate.offsetPx < nearest.offsetPx ? candidate : nearest,
            );
    const blockingPeers = peerSpacings
      .filter(({ exception }) => !exception.passes)
      .map(({ peer, exception }) => ({
        index: peer.index,
        label: peer.label,
        exception,
      }));
    const classification = physicalInvalid
      ? "physical-measurement-failure"
      : directPass
        ? "direct-pass"
        : spacing.passes
          ? "spacing"
          : target.inline
            ? "inline"
            : target.userAgent
              ? "user-agent"
              : equivalentCandidate
                ? "equivalent-candidate (same accessible name; operation not asserted)"
                : "failure";
    // Pure geometry cannot infer viewport or exception eligibility. The
    // browser projection separately records clipping and actual inline text.
    if (directPass) summaries.directPass += 1;
    if (!directPass && classification === "inline") summaries.inline += 1;
    if (!directPass && classification === "user-agent")
      summaries.userAgent += 1;
    if (!directPass && classification === "spacing") summaries.spacing += 1;
    if (!directPass && classification.startsWith("equivalent-candidate"))
      summaries.equivalentCandidate += 1;
    if (classification === "failure" || physicalInvalid)
      summaries.failures += 1;
    return {
      ...target,
      exception: directPass ? null : classification,
      spacing: small ? spacing : null,
      spacingBlockingPeer: small ? (blockingPeers[0] ?? null) : null,
      spacingBlockingPeers: small ? blockingPeers : null,
      outOfProtocol:
        classification === "failure" ||
        physicalInvalid ||
        classification.startsWith("equivalent-candidate"),
    };
  });
  return {
    summaries,
    targets: details,
    outOfProtocol: details.filter((target) => target.outOfProtocol),
  };
}

/** Serialized by Playwright. Keep references local; no hidden runtime globals. */
export function inspectNativeTabStops({ selector, root }) {
  const scope = root === "document" ? document : document.querySelector(root);
  if (!scope) return [];
  const hidden = (element) => {
    if (
      element.closest("[hidden], [aria-hidden=true], [inert]") ||
      element.getClientRects().length === 0
    )
      return true;
    const details = element.closest("details:not([open])");
    if (
      details &&
      !(element.tagName === "SUMMARY" && element.parentElement === details)
    )
      return true;
    for (let node = element; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility !== "visible")
        return true;
    }
    return false;
  };
  const nodes = [...scope.querySelectorAll(selector)].filter((element) => {
    if (
      element.disabled ||
      element.tabIndex < 0 ||
      element.getAttribute("aria-disabled") === "true" ||
      hidden(element)
    )
      return false;
    if (element.matches('input[type="radio"][name]')) {
      const peers = [
        ...(element.form ?? document).querySelectorAll(
          'input[type="radio"][name]',
        ),
      ].filter(
        (peer) =>
          peer.name === element.name &&
          peer.form === element.form &&
          !peer.disabled &&
          !hidden(peer),
      );
      if (!peers.includes(element)) return false;
      const stop =
        peers.find((peer) => peer.checked) ??
        peers.find((peer) => peer.tabIndex === 0) ??
        peers[0];
      if (element !== stop) return false;
    }
    return true;
  });
  for (const token of document.querySelectorAll("[data-round4-focus]"))
    token.removeAttribute("data-round4-focus");
  return nodes.map((element, index) => {
    const token = `focus-${index}`;
    element.setAttribute("data-round4-focus", token);
    return {
      token,
      tag: element.tagName.toLowerCase(),
      id: element.id || null,
      role:
        element.getAttribute("role") ||
        (element.tagName === "INPUT"
          ? element.type
          : element.tagName.toLowerCase()),
      label: (element.getAttribute("aria-label") || element.textContent || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 160),
      ariaSelected: element.getAttribute("aria-selected"),
      ariaExpanded: element.getAttribute("aria-expanded"),
      checked: element.checked,
    };
  });
}

export function inspectBrowserTargets({
  selector,
  minTargets,
  maxTargets,
  minimum,
}) {
  const root =
    selector === "document" ? document : document.querySelector(selector);
  if (!root) return { error: `Missing target audit root: ${selector}` };
  const focusableSelector = [
    "a[href]",
    "area[href]",
    "button:not(:disabled)",
    "input:not(:disabled):not([type=hidden])",
    "select:not(:disabled)",
    "textarea:not(:disabled)",
    "summary",
    "audio[controls]",
    "video[controls]",
    "[contenteditable=true]:not([contenteditable=false])",
    "[role=button]",
    "[role=link]",
    "[role=menuitem]",
    "[role=menuitemcheckbox]",
    "[role=menuitemradio]",
    "[role=switch]",
    "[role=tab]",
    "[role=checkbox]",
    "[role=radio]",
    "[role=option]",
    "[role=combobox]",
    "[role=slider]",
    "[role=gridcell]",
    "[role=treeitem]",
    "[tabindex]",
  ].join(",");
  const roleFor = (element) =>
    element.getAttribute("role") ||
    {
      A: "link",
      BUTTON: "button",
      INPUT: "input",
      SELECT: "combobox",
      TEXTAREA: "textbox",
      SUMMARY: "button",
      AUDIO: "media",
      VIDEO: "media",
    }[element.tagName] ||
    "custom";
  const hidden = (element) => {
    if (
      element.closest("[hidden], [inert], [aria-hidden=true]") ||
      element.getClientRects().length === 0
    )
      return true;
    const closedDetails = element.closest("details:not([open])");
    if (
      closedDetails &&
      !(
        element.tagName === "SUMMARY" && element.parentElement === closedDetails
      )
    )
      return true;
    for (
      let node = element;
      node instanceof HTMLElement || node instanceof SVGElement;
      node = node.parentElement
    ) {
      const style = getComputedStyle(node);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.visibility === "collapse"
      )
        return true;
    }
    return false;
  };
  const all = [...root.querySelectorAll(focusableSelector)];
  const elements = all.filter(
    (element) =>
      !hidden(element) &&
      !element.disabled &&
      element.getAttribute("aria-disabled") !== "true" &&
      (element.tabIndex >= 0 ||
        (element.hasAttribute("tabindex") &&
          element.matches(
            "a[href], button, input:not([type=hidden]), select, textarea, summary, [contenteditable=true], [role=button], [role=link], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=switch], [role=tab], [role=treeitem], [role=checkbox], [role=radio], [role=option], [role=combobox], [role=slider], [role=gridcell]",
          ))),
  );
  const errors = [];
  if (elements.length < minTargets)
    errors.push(
      `Only ${elements.length} active visible targets; require at least ${minTargets}.`,
    );
  if (elements.length > maxTargets)
    errors.push(
      `Found ${elements.length} active visible targets; bound is ${maxTargets}.`,
    );
  const px = (value) => Math.round((value + Number.EPSILON) * 1e6) / 1e6;
  const rect = (bounds) => ({
    left: px(bounds.left),
    top: px(bounds.top),
    width: px(bounds.width),
    height: px(bounds.height),
    right: px(bounds.right),
    bottom: px(bounds.bottom),
  });
  const safeLabel = (element) =>
    (
      element.getAttribute("aria-label") ||
      element
        .getAttribute("aria-labelledby")
        ?.split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ") ||
      element.textContent ||
      (element.tagName === "INPUT" && element.labels?.length
        ? [...element.labels].map((label) => label.textContent).join(" ")
        : "") ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 160);
  const sourceFor = (element) => {
    if (element.closest("[aria-hidden=true]")) return "aria-hidden=true";
    if (element.closest("[hidden]")) return "hidden attribute";
    if (element.closest("[inert]")) return "inert subtree";
    const closedDetails = element.closest("details:not([open])");
    if (
      closedDetails &&
      !(
        element.tagName === "SUMMARY" && element.parentElement === closedDetails
      )
    )
      return "closed details";
    if (element.getClientRects().length === 0) return "no layout box";
    if (element.disabled || element.getAttribute("aria-disabled") === "true")
      return "disabled";
    if (element.tabIndex < 0)
      return "generic negative-tabindex element, not an interactive target";
    return "not rendered by this fixture";
  };
  const disclosureOwners = new Set();
  const ownedControls = new Set();
  for (const element of all) {
    if (
      element.hasAttribute("aria-controls") ||
      element.hasAttribute("aria-expanded") ||
      roleFor(element) === "button" ||
      element.matches("summary")
    )
      disclosureOwners.add(element);
    for (const id of element.getAttribute("aria-controls")?.split(/\s+/) ??
      []) {
      const region = document.getElementById(id);
      if (region)
        for (const control of region.querySelectorAll(focusableSelector))
          if (hidden(control) && control.tabIndex >= 0)
            ownedControls.add(control);
    }
  }
  // A label's parent can be a whole sidebar or form. Its sibling controls
  // are independent targets, not content owned by label.control.
  const unavailableTargets = elements
    .filter((element) => {
      if (!hidden(element) && !element.disabled) return false;
      if (ownedControls.has(element)) return true;
      const disclosure = element.closest(focusableSelector);
      return (
        disclosure && disclosure !== element && disclosureOwners.has(disclosure)
      );
    })
    .map((element, index) => ({
      index,
      id: element.id || null,
      label: safeLabel(element),
      role: roleFor(element),
      reason: sourceFor(element),
    }));
  const unavailableSet = new Set(
    unavailableTargets.map(({ id }) => id).filter(Boolean),
  );
  const rawPairs = elements
    .filter(
      (element) =>
        !ownedControls.has(element) &&
        !(element.id && unavailableSet.has(element.id)),
    )
    .map((element) => ({ element }));
  const rawTargets = rawPairs.map(({ element }, index) => {
    const bounds = rect(element.getBoundingClientRect());
    const viewportWidth = document.documentElement.clientWidth;
    const viewportHeight = document.documentElement.clientHeight;
    const clippedBounds = {
      left: Math.max(0, bounds.left),
      top: Math.max(0, bounds.top),
      right: Math.min(viewportWidth, bounds.right),
      bottom: Math.min(viewportHeight, bounds.bottom),
    };
    return {
      index,
      auditToken: `round4-target-${index}`,
      pointerExclusion: null,
      id: element.id || null,
      role: roleFor(element),
      label: safeLabel(element),
      rect: bounds,
      tabIndex: element.tabIndex,
      targetScope:
        element.tabIndex >= 0
          ? "sequential-tab-stop candidate"
          : "native-or-ARIA roving/negative-tabindex target",
      viewportVisibleRect: {
        left: px(clippedBounds.left),
        top: px(clippedBounds.top),
        width: px(Math.max(0, clippedBounds.right - clippedBounds.left)),
        height: px(Math.max(0, clippedBounds.bottom - clippedBounds.top)),
      },
      inline: (() => {
        if (
          roleFor(element) !== "link" ||
          element.getAttribute("aria-expanded") !== null
        )
          return false;
        const parent = element.parentElement;
        if (!parent || parent === root || parent.getClientRects().length === 0)
          return false;
        const before = document.createRange();
        before.selectNodeContents(parent);
        before.setEndBefore(element);
        const after = document.createRange();
        after.selectNodeContents(parent);
        after.setStartAfter(element);
        // Both sides must be actual sentence text, not padding/whitespace or a row of links.
        return (
          before.toString().trim().length > 0 &&
          after.toString().trim().length > 0
        );
      })(),
      // Native-looking is not sufficient to claim the user-agent exception.
      // No blanket user-agent exemption is inferred from computed appearance.
      userAgent: false,
      disclosureOwnerHandled: disclosureOwners.has(element),
      inputType: element.tagName === "INPUT" ? element.type : null,
      disabled: Boolean(
        element.disabled || element.getAttribute("aria-disabled") === "true",
      ),
      viewport: { width: viewportWidth, height: viewportHeight },
    };
  });
  for (const [index, { element }] of rawPairs.entries()) {
    if (element)
      element.setAttribute("data-round4-target", rawTargets[index].auditToken);
  }
  const targets = rawTargets.map((target) => ({
    ...target,
    inline:
      target.inline ||
      rawTargets.some((candidate) => {
        if (
          candidate === target ||
          !candidate.inline ||
          candidate.rect.height <= 0 ||
          target.rect.width <= 0 ||
          target.rect.width >= minimum
        )
          return false;
        return (
          target.label.length > 0 &&
          target.label === candidate.label &&
          candidate.rect.left >= target.rect.left &&
          candidate.rect.right <= target.rect.right
        );
      }),
  }));
  return {
    format: "round4-browser-target-observations.v1",
    selector,
    errors,
    viewport: {
      width: document.documentElement.clientWidth,
      height: document.documentElement.clientHeight,
      devicePixelRatio,
    },
    disabledAndHidden: [
      ...root.querySelectorAll(
        focusableSelector + ", [role=button][aria-disabled=true]",
      ),
    ]
      .filter(
        (element) =>
          hidden(element) ||
          element.disabled ||
          element.getAttribute("aria-disabled") === "true" ||
          element.tabIndex < 0 ||
          !all.includes(element) ||
          ownedControls.has(element),
      )
      .filter((element) => !elements.includes(element))
      .map((element) => ({
        tag: element.tagName.toLowerCase(),
        id: element.id || null,
        role: roleFor(element),
        label: safeLabel(element),
        reason: sourceFor(element),
      })),
    targets,
    selector,
    unavailableTargets,
    measurementVersion: "effective-hit-and-spacing.v2",
  };
}

export function measureBrowserTargets(observations) {
  const focusableSelector = [
    "a[href]",
    "area[href]",
    "button:not(:disabled)",
    "input:not(:disabled):not([type=hidden])",
    "select:not(:disabled)",
    "textarea:not(:disabled)",
    "summary",
    "audio[controls]",
    "video[controls]",
    "[contenteditable=true]:not([contenteditable=false])",
    "[role=button]",
    "[role=link]",
    "[role=menuitem]",
    "[role=menuitemcheckbox]",
    "[role=menuitemradio]",
    "[role=switch]",
    "[role=tab]",
    "[role=checkbox]",
    "[role=radio]",
    "[role=option]",
    "[role=combobox]",
    "[role=slider]",
    "[role=gridcell]",
    "[role=treeitem]",
    "[tabindex]",
  ].join(",");
  const root =
    observations.selector === "document"
      ? document
      : document.querySelector(observations.selector);
  if (!root) return { error: "Missing target measurement root" };
  const pairs = observations.targets.map((target) => {
    const element = [...root.querySelectorAll("[data-round4-target]")].find(
      (candidate) => candidate.dataset.round4Target === target.auditToken,
    );
    return { target, element };
  });
  for (const element of document.querySelectorAll("[data-round4-target]"))
    element.removeAttribute("data-round4-target");
  if (pairs.some(({ element }) => !element || !element.isConnected))
    return { error: "A discovered target changed before measurement" };
  const round = (value) => Math.round(value * 1e6) / 1e6;
  const geometry = (rectangle) => ({
    left: round(rectangle.left),
    top: round(rectangle.top),
    right: round(rectangle.right),
    bottom: round(rectangle.bottom),
    width: round(rectangle.width),
    height: round(rectangle.height),
  });
  const effectiveIntersection = (element, full) => {
    let rectangle = {
      left: Math.max(0, full.left),
      top: Math.max(0, full.top),
      right: Math.min(innerWidth, full.left + full.width),
      bottom: Math.min(innerHeight, full.top + full.height),
    };
    const clippedBy = [];
    // A fixed target's containing block determines which ancestor can clip it.
    // Chromium's fixed-position descendants are not clipped by ordinary overflow
    // ancestors outside that containing block.
    let fixedLayer = null;
    for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
      if (getComputedStyle(ancestor).position === "fixed") {
        fixedLayer = ancestor;
        break;
      }
    }
    const fixed = fixedLayer !== null;
    let fixedContainingBlock = null;
    for (
      let ancestor = fixedLayer?.parentElement;
      ancestor;
      ancestor = ancestor.parentElement
    ) {
      const style = getComputedStyle(ancestor);
      if (
        style.transform !== "none" ||
        style.perspective !== "none" ||
        style.filter !== "none" ||
        style.backdropFilter !== "none"
      ) {
        fixedContainingBlock = ancestor;
        break;
      }
    }
    for (
      let ancestor = element.parentElement;
      ancestor;
      ancestor = ancestor.parentElement
    ) {
      const style = getComputedStyle(ancestor);
      if (style.clipPath !== "none" || style.contentVisibility === "hidden")
        return { unsupported: "ancestor clip-path/content-visibility" };
      if (
        fixed &&
        !fixedLayer.contains(ancestor) &&
        (fixedContainingBlock === null ||
          (fixedContainingBlock !== ancestor &&
            fixedContainingBlock.contains(ancestor)))
      ) {
        // The containing block bounds its fixed descendant, but ordinary
        // scrollers between that block and the fixed layer do not (Chromium's
        // owned hit samples confirm this for the nested provider editor).
        // An ancestor outside the containing block can still clip that whole
        // containing-block subtree and is deliberately not ignored.
        continue;
      }
      const outer = ancestor.getBoundingClientRect();
      const padLeft = ancestor.clientLeft;
      const padTop = ancestor.clientTop;
      const beforeAncestor = { ...rectangle };
      if (["auto", "scroll", "hidden", "clip"].includes(style.overflowX)) {
        rectangle.left = Math.max(rectangle.left, outer.left + padLeft);
        rectangle.right = Math.min(
          rectangle.right,
          outer.left + padLeft + ancestor.clientWidth,
        );
      }
      if (["auto", "scroll", "hidden", "clip"].includes(style.overflowY)) {
        rectangle.top = Math.max(rectangle.top, outer.top + padTop);
        rectangle.bottom = Math.min(
          rectangle.bottom,
          outer.top + padTop + ancestor.clientHeight,
        );
      }
      if (
        rectangle.left !== beforeAncestor.left ||
        rectangle.top !== beforeAncestor.top ||
        rectangle.right !== beforeAncestor.right ||
        rectangle.bottom !== beforeAncestor.bottom
      )
        clippedBy.push({
          tag: ancestor.tagName.toLowerCase(),
          id: ancestor.id || null,
          role: ancestor.getAttribute("role"),
          ariaLabel: ancestor.getAttribute("aria-label"),
          className:
            typeof ancestor.className === "string"
              ? ancestor.className.slice(0, 160)
              : null,
          rect: geometry(outer),
          clientWidth: ancestor.clientWidth,
          clientHeight: ancestor.clientHeight,
          scrollTop: ancestor.scrollTop,
          scrollHeight: ancestor.scrollHeight,
          overflowX: style.overflowX,
          overflowY: style.overflowY,
          fixedContainingBlock: fixed
            ? (fixedContainingBlock?.tagName.toLowerCase() ?? "viewport")
            : null,
        });
    }
    return {
      rect: {
        ...rectangle,
        width: rectangle.right - rectangle.left,
        height: rectangle.bottom - rectangle.top,
      },
      clippedBy,
    };
  };
  // Inspect from the document origin, then evaluate each revealed control
  // against the targets that coexist with it in that same viewport.
  // Inspect from this exact initial viewport. Restoring after each candidate
  // prevents one candidate's private scroll position being reused for a peer.
  const initialScrollBaseline = [...document.querySelectorAll("*")].map(
    (element) => ({
      element,
      left: element.scrollLeft,
      top: element.scrollTop,
    }),
  );
  // Do not let CSS smooth scrolling turn a synchronous geometry sample into
  // a halfway position. auditTargets waits for the product's real motion to
  // settle first; these reversible inline overrides apply only while native
  // disclosure and baseline restoration are measured.
  const scrollOwners = initialScrollBaseline.map((entry) => ({
    ...entry,
    inlineBehavior: entry.element.style.getPropertyValue("scroll-behavior"),
    inlinePriority: entry.element.style.getPropertyPriority("scroll-behavior"),
  }));
  for (const { element } of scrollOwners)
    element.style.setProperty("scroll-behavior", "auto", "important");
  const restoreScroll = () => {
    for (const { element, left, top } of scrollOwners) {
      element.scrollLeft = left;
      element.scrollTop = top;
    }
  };
  const restoreScrollStyles = () => {
    for (const { element, inlineBehavior, inlinePriority } of scrollOwners) {
      if (inlineBehavior)
        element.style.setProperty(
          "scroll-behavior",
          inlineBehavior,
          inlinePriority,
        );
      else element.style.removeProperty("scroll-behavior");
    }
  };
  const measured = [];
  for (const { target, element } of pairs) {
    // scrollIntoView can also scroll a modal *behind* a fixed editor. The
    // unrelated underlying scrollport is neither the fixed target's clip nor a
    // scroll owner that can reveal it. Keep native scrolling otherwise intact.
    let fixedLayer = null;
    for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
      if (getComputedStyle(ancestor).position === "fixed") {
        fixedLayer = ancestor;
        break;
      }
    }
    const declaredRect = geometry(element.getBoundingClientRect());
    const initialClip = effectiveIntersection(element, declaredRect);
    const initialViewportRect = {
      left: Math.max(0, declaredRect.left),
      top: Math.max(0, declaredRect.top),
      right: Math.min(document.documentElement.clientWidth, declaredRect.right),
      bottom: Math.min(
        document.documentElement.clientHeight,
        declaredRect.bottom,
      ),
    };
    const initialViewportVisibleRect = geometry({
      ...initialViewportRect,
      width: Math.max(0, initialViewportRect.right - initialViewportRect.left),
      height: Math.max(0, initialViewportRect.bottom - initialViewportRect.top),
    });
    element.scrollIntoView({
      block: "nearest",
      inline: "nearest",
      behavior: "instant",
    });
    const revealAdjustments = [];
    // Chromium may leave a fractional target one subpixel beyond a scrollport.
    // Seek its complete rectangle inside its own scroll containers, then repeat
    // the same strict clipping and topmost-hit checks. An inaccessible control
    // remains rejected; this never narrows a target or supplies a pass directly.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const boundsBefore = element.getBoundingClientRect();
      const clippedBy = effectiveIntersection(
        element,
        geometry(boundsBefore),
      ).clippedBy;
      if (!clippedBy.length) break;
      let changed = false;
      for (const clip of clippedBy) {
        const owner = [
          ...(element.parentElement
            ? (function* () {
                for (
                  let ancestor = element.parentElement;
                  ancestor;
                  ancestor = ancestor.parentElement
                )
                  yield ancestor;
              })()
            : []),
        ].find(
          (ancestor) =>
            ancestor.tagName.toLowerCase() === clip.tag &&
            (ancestor.id || null) === clip.id &&
            (ancestor.getAttribute("aria-label") || null) === clip.ariaLabel &&
            (ancestor.getAttribute("role") || null) === clip.role &&
            geometry(ancestor.getBoundingClientRect()).left ===
              clip.rect.left &&
            geometry(ancestor.getBoundingClientRect()).top === clip.rect.top,
        );
        if (!owner) continue;
        if (fixedLayer && !fixedLayer.contains(owner)) continue;
        const style = getComputedStyle(owner);
        const box = owner.getBoundingClientRect();
        const left = box.left + owner.clientLeft;
        const top = box.top + owner.clientTop;
        const right = left + owner.clientWidth;
        const bottom = top + owner.clientHeight;
        const bounds = element.getBoundingClientRect();
        const dx =
          bounds.left < left
            ? left - bounds.left
            : bounds.right > right
              ? right - bounds.right
              : 0;
        const dy =
          bounds.top < top
            ? top - bounds.top
            : bounds.bottom > bottom
              ? bottom - bounds.bottom
              : 0;
        const before = { left: owner.scrollLeft, top: owner.scrollTop };
        if (
          owner.scrollWidth > owner.clientWidth &&
          ["auto", "scroll"].includes(style.overflowX) &&
          dx
        )
          owner.scrollLeft += dx;
        if (
          owner.scrollHeight > owner.clientHeight &&
          ["auto", "scroll"].includes(style.overflowY) &&
          dy
        )
          owner.scrollTop += dy;
        if (
          before.left !== owner.scrollLeft ||
          before.top !== owner.scrollTop
        ) {
          changed = true;
          revealAdjustments.push({
            tag: clip.tag,
            role: clip.role,
            ariaLabel: clip.ariaLabel,
            className: clip.className,
            before,
            after: { left: owner.scrollLeft, top: owner.scrollTop },
            delta: { x: dx, y: dy },
          });
        } else if (dx || dy) {
          revealAdjustments.push({
            tag: clip.tag,
            role: clip.role,
            ariaLabel: clip.ariaLabel,
            adjustmentRejectedByBrowser: {
              x: dx,
              y: dy,
              scrollLeft: owner.scrollLeft,
              scrollTop: owner.scrollTop,
            },
          });
        }
      }
      if (!changed) break;
    }
    const bounds = element.getBoundingClientRect();
    const rect = geometry(bounds);
    const clip = effectiveIntersection(element, rect);
    const style = getComputedStyle(element);
    const reasons = [];
    if (clip.unsupported) reasons.push(clip.unsupported);
    else if (
      clip.rect.left !== rect.left ||
      clip.rect.top !== rect.top ||
      clip.rect.width !== rect.width ||
      clip.rect.height !== rect.height
    )
      reasons.push("clipped by an ancestor");
    if (
      rect.left < 0 ||
      rect.top < 0 ||
      rect.right > document.documentElement.clientWidth ||
      rect.bottom > document.documentElement.clientHeight
    )
      reasons.push("not fully inside the viewport after native scrollIntoView");
    if (style.pointerEvents === "none") reasons.push("pointer-events none");
    if (style.visibility !== "visible") reasons.push("not visibly rendered");
    if (element.closest("[inert], [aria-hidden=true]"))
      reasons.push("inert or accessibility-hidden target");
    for (
      let ancestor = element.parentElement;
      ancestor;
      ancestor = ancestor.parentElement
    )
      reasons.push(
        ...(!getComputedStyle(ancestor).pointerEvents
          ? ["ancestor pointer-events could not be resolved"]
          : []),
      );
    if (style.clipPath !== "none")
      reasons.push("nonrectangular clip-path needs manual resolution");
    if (style.transform !== "none")
      reasons.push("transformed target needs manual resolution");
    const radii = [
      style.borderTopLeftRadius,
      style.borderTopRightRadius,
      style.borderBottomRightRadius,
      style.borderBottomLeftRadius,
    ].map((value) => Number.parseFloat(value));
    if (radii.some((radius) => !Number.isFinite(radius) || radius < 0))
      reasons.push("unresolved border radius");
    const points = [
      [0.5, 0.5],
      [0.25, 0.5],
      [0.75, 0.5],
      [0.5, 0.25],
      [0.5, 0.75],
    ].map(([x, y]) => ({
      x: rect.left + rect.width * x,
      y: rect.top + rect.height * y,
      source: "interior",
    }));
    const corners = [
      [rect.left, rect.top, 1, 1, radii[0]],
      [rect.right, rect.top, -1, 1, radii[1]],
      [rect.right, rect.bottom, -1, -1, radii[2]],
      [rect.left, rect.bottom, 1, -1, radii[3]],
    ];
    const angle = Math.PI / 4;
    for (const [x, y, dx, dy, radius] of corners) {
      const curve = Math.min(radius ?? 0, rect.width / 2, rect.height / 2);
      if (curve >= 1) {
        const inset = 4;
        // DOMRects are fractional; physical hit edges are rounded. Sample
        // strictly inside the ellipse through the nearest edge pixel.
        const curveInset = Math.max(0, curve - 0.3 * Math.SQRT2);
        points.push({
          x:
            x +
            dx *
              ((curveInset * (1 - Math.sin(angle)) + inset) * Math.sin(angle)),
          y:
            y +
            dy *
              ((curveInset * (1 - Math.cos(angle)) + inset) * Math.cos(angle)),
          source: "inside rounded boundary",
        });
      }
    }
    const describe = (node) => ({
      tag: node.tagName.toLowerCase(),
      id: node.id || null,
      role: node.getAttribute("role"),
      label: (node.getAttribute("aria-label") || node.textContent || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 160),
      className:
        typeof node.className === "string" ? node.className.slice(0, 160) : null,
    });
    const hits = points.map((point) => {
      if (
        point.x < 0 ||
        point.y < 0 ||
        point.x >= document.documentElement.clientWidth ||
        point.y >= document.documentElement.clientHeight
      )
        return { ...point, owned: false, stack: [] };
      const ownership = document.elementsFromPoint(point.x, point.y);
      return {
        ...point,
        owned:
          ownership.length > 0 &&
          (ownership[0] === element || element.contains(ownership[0])),
        stack: ownership.slice(0, 5).map((hit) => ({
          ...describe(hit),
          pointerEventTarget: (() => {
            let actual = hit;
            while (actual && getComputedStyle(actual).pointerEvents === "none")
              actual = actual.parentElement;
            const control = actual?.closest(focusableSelector);
            return control
              ? {
                  owned: control === element || element.contains(control),
                  ...describe(control),
                }
              : null;
          })(),
        })),
      };
    });
    if (hits.some((hit) => !hit.owned))
      reasons.push("sample occluded or does not hit the target");
    const peerGeometry = {};
    for (const { target: peer, element: other } of pairs) {
      if (other === element) continue;
      const peerRect = geometry(other.getBoundingClientRect());
      const peerClip = effectiveIntersection(other, peerRect);
      const peerViewport = {
        left: Math.max(0, peerRect.left),
        top: Math.max(0, peerRect.top),
        right: Math.min(innerWidth, peerRect.right),
        bottom: Math.min(innerHeight, peerRect.bottom),
      };
      // Do not compare offscreen targets that another scroll position moved
      // over this target. A co-visible clipped peer still contributes only
      // its effective hit rectangle, not its unreachable layout portion.
      if (
        peerClip.unsupported ||
        peerClip.rect.width <= 0 ||
        peerClip.rect.height <= 0 ||
        peerViewport.left >= peerViewport.right ||
        peerViewport.top >= peerViewport.bottom
      )
        continue;
      peerGeometry[peer.auditToken] = peerClip.rect;
    }
    const changed =
      declaredRect.left !== rect.left ||
      declaredRect.top !== rect.top ||
      declaredRect.width !== rect.width ||
      declaredRect.height !== rect.height;
    measured.push({
      ...target,
      declaredRect,
      initialRect: declaredRect,
      initialClip: initialClip.rect ?? null,
      initialViewportVisibleRect,
      rect,
      peerGeometry,
      scrollReveal: {
        requested: true,
        changed,
        adjustments: revealAdjustments,
        initialClip: initialClip.rect ?? null,
        revealedClip: clip.rect ?? null,
      },
      physicalMatch: reasons.length === 0,
      physicalReasons: reasons,
      viewportVisibleRect: clip.rect ?? null,
      clippingAncestors: clip.clippedBy ?? [],
      roundedBoundarySampleCount: points.filter(
        (point) => point.source === "inside rounded boundary",
      ).length,
      hitSamples: hits,
    });
    if (reasons.length)
      console.info(
        "ROUND4 TARGET REJECT",
        JSON.stringify({
          target: target.auditToken,
          label: target.label,
          reasons,
          rect,
        }),
      );
    restoreScroll();
  }
  restoreScroll();
  const scrollBaselineRestored = initialScrollBaseline.every(
    ({ element, left, top }) =>
      element.scrollLeft === left && element.scrollTop === top,
  );
  restoreScrollStyles();
  return {
    targets: measured,
    scrollBaselineRestored,
    scrollStyleRestored: scrollOwners.every(
      ({ element, inlineBehavior, inlinePriority }) =>
        element.style.getPropertyValue("scroll-behavior") === inlineBehavior &&
        element.style.getPropertyPriority("scroll-behavior") === inlinePriority,
    ),
  };
}

export function summarizeTargetAudit(audit) {
  return targetProtocol(audit.targets, TARGET_MINIMUM_CSS_PX);
}
