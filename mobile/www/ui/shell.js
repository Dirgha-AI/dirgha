/**
 * Mobile shell renderer: runs list, approvals list, offline banner, theme
 * toggle and retry action.
 *
 * Plain DOM builders (no framework dependency) so the same code runs in the
 * WebView and in jsdom tests. Every visible label comes from the injected
 * i18n catalog; only data fields from the read model are interpolated.
 */

import { normalizeThemePreference } from "../theme/theme.js";

/**
 * @typedef {import("../i18n/i18n.js").I18n} I18n
 * @typedef {{ status: "live", items: Array<Record<string, string>>, savedAt: number } | { status: "offline", items: Array<Record<string, string>>, savedAt: number } | { status: "unavailable", items: Array<Record<string, string>>, reason: string }} ListResult
 * @typedef {{ i18n: I18n, runs: ListResult, approvals: ListResult, theme?: unknown }} MobileShellState
 * @typedef {{ onRefresh?: () => void, onToggleTheme?: () => void, onSelectRun?: (id: string) => void, onSelectApproval?: (id: string) => void }} MobileShellHandlers
 */

const KNOWN_RUN_STATUSES = new Set([
  "queued",
  "running",
  "waiting_approval",
  "succeeded",
  "failed",
  "cancelled",
]);
const KNOWN_APPROVAL_STATUSES = new Set(["pending", "approved", "refused", "expired"]);

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {Document} doc
 * @param {K} tag
 * @param {string} [className]
 * @param {string} [text]
 * @returns {HTMLElementTagNameMap[K]}
 */
function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * @param {I18n} i18n
 * @param {string | number | undefined | null} value
 */
function formatOptionalTime(i18n, value) {
  if (value === undefined || value === null || value === "") return "";
  return i18n.formatDateTime(value) || i18n.t("time.unknown");
}

/**
 * @param {I18n} i18n
 * @param {string} reason
 */
function reasonText(i18n, reason) {
  const key = `offline.reason.${reason}`;
  return i18n.has(key) ? i18n.t(key) : i18n.t("offline.reason.miss");
}

/**
 * @param {I18n} i18n
 * @param {ListResult[]} results
 */
export function buildBannerModel(i18n, results) {
  /** @type {number[]} */
  const offlineSavedAt = [];
  for (const result of results) {
    if (result && result.status === "offline" && Number.isFinite(result.savedAt)) {
      offlineSavedAt.push(result.savedAt);
    }
  }
  if (offlineSavedAt.length > 0) {
    // Show the oldest saved-at among offline sections so the banner never
    // overstates how fresh the combined view is.
    const oldest = Math.min(...offlineSavedAt);
    return {
      kind: /** @type {const} */ ("offline"),
      savedAt: oldest,
      text: i18n.t("banner.offline", {
        time: formatOptionalTime(i18n, oldest),
      }),
    };
  }
  const unavailable = results.find((result) => result && result.status === "unavailable");
  if (unavailable) {
    return {
      kind: /** @type {const} */ ("unavailable"),
      reason: unavailable.reason,
      text: i18n.t("banner.unavailable"),
      reasonText: reasonText(i18n, unavailable.reason),
    };
  }
  return { kind: /** @type {const} */ ("live"), text: i18n.t("banner.live") };
}

/**
 * @param {Document} doc
 * @param {I18n} i18n
 * @param {ListResult} result
 * @param {string} savedAtKey
 * @param {string} reasonPrefix
 */
function sectionMeta(doc, i18n, result, savedAtKey, reasonPrefix) {
  const meta = el(doc, "span", `${reasonPrefix}-meta m-section-meta`);
  if (result.status === "offline" && Number.isFinite(result.savedAt)) {
    meta.textContent = i18n.t(savedAtKey, {
      time: formatOptionalTime(i18n, result.savedAt),
    });
  } else if (result.status === "unavailable") {
    meta.textContent = reasonText(i18n, result.reason);
  }
  return meta;
}

/**
 * @param {Document} doc
 * @param {string} title
 * @param {string} ariaLabel
 * @param {string} kind
 */
function sectionShell(doc, title, ariaLabel, kind) {
  const section = el(doc, "section", `m-section m-section--${kind}`);
  section.setAttribute("aria-label", ariaLabel);
  const header = el(doc, "div", "m-section-header");
  header.appendChild(el(doc, "h2", "m-section-title", title));
  section.appendChild(header);
  return { section, header };
}

/**
 * @param {Document} doc
 * @param {I18n} i18n
 * @param {ListResult} result
 * @param {string} className
 * @param {(item: Record<string, string>) => HTMLButtonElement} renderRow
 * @param {string} emptyKey
 */
function renderList(doc, i18n, result, className, renderRow, emptyKey) {
  const items = Array.isArray(result.items) ? result.items : [];
  if (result.status === "unavailable") {
    const note = el(doc, "p", "m-empty m-empty--unavailable", reasonText(i18n, result.reason));
    note.setAttribute("role", "note");
    return note;
  }
  if (items.length === 0) {
    const empty = el(doc, "p", "m-empty", i18n.t(emptyKey));
    empty.setAttribute("role", "note");
    return empty;
  }
  const list = el(doc, "ul", `m-list ${className}`);
  list.setAttribute("role", "list");
  for (const item of items) {
    const li = el(doc, "li", "m-list-item");
    li.appendChild(renderRow(item));
    list.appendChild(li);
  }
  return list;
}

/**
 * @param {Document} doc
 * @param {I18n} i18n
 * @param {Record<string, string>} run
 * @param {MobileShellHandlers} handlers
 */
function renderRunRow(doc, i18n, run, handlers) {
  const id = run.id ?? "";
  const title = run.title || id;
  const status = run.status ?? "unknown";
  const statusKey = `runs.status.${status}`;
  const statusLabel = i18n.has(statusKey) ? i18n.t(statusKey) : i18n.t("status.unknown");
  const button = el(doc, "button", "m-row m-run-row");
  button.type = "button";
  button.setAttribute("aria-label", i18n.t("a11y.openRun", { title, status: statusLabel }));

  button.appendChild(el(doc, "span", "m-row-title m-run-title", title));
  const statusClass = KNOWN_RUN_STATUSES.has(status) ? status : "unknown";
  button.appendChild(el(doc, "span", `m-status m-status--${statusClass}`, statusLabel));

  const metaParts = [];
  if (run.branch) metaParts.push(run.branch);
  const updated = formatOptionalTime(i18n, run.updatedAt);
  if (updated) metaParts.push(i18n.t("runs.updatedAt", { time: updated }));
  if (metaParts.length > 0) {
    const meta = el(doc, "span", "m-row-meta m-run-meta");
    metaParts.forEach((part, index) => {
      if (index > 0) meta.appendChild(el(doc, "span", "m-meta-sep"));
      meta.appendChild(el(doc, "span", "m-meta-part", part));
    });
    button.appendChild(meta);
  }
  button.addEventListener("click", () => handlers.onSelectRun?.(id));
  return button;
}

/**
 * @param {Document} doc
 * @param {I18n} i18n
 * @param {Record<string, string>} approval
 * @param {MobileShellHandlers} handlers
 */
function renderApprovalRow(doc, i18n, approval, handlers) {
  const id = approval.id ?? "";
  const action = approval.action ?? "";
  const target = approval.target ?? "";
  const status = approval.status ?? "unknown";
  const statusKey = `approvals.status.${status}`;
  const statusLabel = i18n.has(statusKey) ? i18n.t(statusKey) : i18n.t("status.unknown");
  const button = el(doc, "button", "m-row m-approval-row");
  button.type = "button";
  button.setAttribute(
    "aria-label",
    i18n.t("a11y.openApproval", { action, target, status: statusLabel }),
  );

  button.appendChild(el(doc, "span", "m-row-title m-approval-action", action));
  button.appendChild(el(doc, "span", "m-row-detail m-approval-target", target));
  const statusClass = KNOWN_APPROVAL_STATUSES.has(status) ? status : "unknown";
  button.appendChild(el(doc, "span", `m-status m-status--${statusClass}`, statusLabel));

  const expires = formatOptionalTime(i18n, approval.expiresAt);
  if (expires) {
    button.appendChild(
      el(doc, "span", "m-row-meta m-approval-expiry", i18n.t("approvals.expiresAt", { time: expires })),
    );
  }
  button.addEventListener("click", () => handlers.onSelectApproval?.(id));
  return button;
}

/**
 * Render the full shell into `container`.
 * @param {HTMLElement} container
 * @param {MobileShellState} state
 * @param {MobileShellHandlers} [handlers]
 */
export function renderMobileShell(container, state, handlers = {}) {
  const doc = container.ownerDocument;
  const { i18n } = state;
  const runs = state.runs ?? { status: "unavailable", items: [], reason: "miss" };
  const approvals = state.approvals ?? { status: "unavailable", items: [], reason: "miss" };
  const themePreference = normalizeThemePreference(state.theme);

  container.replaceChildren();
  const app = el(doc, "div", "m-app");
  app.setAttribute("data-testid", "mobile-shell");

  const topbar = el(doc, "header", "m-topbar");
  topbar.appendChild(el(doc, "h1", "m-app-title", i18n.t("app.title")));
  const themeLabelKey = `theme.${themePreference}`;
  const themeLabel = i18n.t(i18n.has(themeLabelKey) ? themeLabelKey : "theme.system");
  const themeButton = el(
    doc,
    "button",
    "m-theme-toggle",
    i18n.t("theme.current", { theme: themeLabel }),
  );
  themeButton.type = "button";
  themeButton.setAttribute("aria-label", i18n.t("theme.toggle"));
  themeButton.addEventListener("click", () => handlers.onToggleTheme?.());
  topbar.appendChild(themeButton);
  app.appendChild(topbar);

  const bannerModel = buildBannerModel(i18n, [runs, approvals]);
  const banner = el(doc, "div", `m-banner m-banner--${bannerModel.kind}`);
  banner.setAttribute("role", "status");
  banner.setAttribute("aria-live", "polite");
  banner.setAttribute("aria-label", i18n.t("a11y.offlineBanner"));
  banner.appendChild(el(doc, "span", "m-banner-text", bannerModel.text));
  if (bannerModel.kind === "unavailable" && bannerModel.reasonText) {
    banner.appendChild(el(doc, "span", "m-banner-reason", bannerModel.reasonText));
  }
  if (bannerModel.kind !== "live" && typeof handlers.onRefresh === "function") {
    const retry = el(doc, "button", "m-refresh", i18n.t("banner.retry"));
    retry.type = "button";
    retry.addEventListener("click", () => handlers.onRefresh?.());
    banner.appendChild(retry);
  }
  app.appendChild(banner);

  const main = el(doc, "main", "m-content");

  const runsSection = sectionShell(doc, i18n.t("runs.title"), i18n.t("a11y.runsList"), "runs");
  runsSection.header.appendChild(sectionMeta(doc, i18n, runs, "runs.savedAt", "m-runs"));
  runsSection.section.appendChild(
    renderList(
      doc,
      i18n,
      runs,
      "m-run-list",
      (run) => renderRunRow(doc, i18n, run, handlers),
      "runs.empty",
    ),
  );
  main.appendChild(runsSection.section);

  const approvalsSection = sectionShell(
    doc,
    i18n.t("approvals.title"),
    i18n.t("a11y.approvalsList"),
    "approvals",
  );
  approvalsSection.header.appendChild(
    sectionMeta(doc, i18n, approvals, "approvals.savedAt", "m-approvals"),
  );
  approvalsSection.section.appendChild(
    renderList(
      doc,
      i18n,
      approvals,
      "m-approval-list",
      (approval) => renderApprovalRow(doc, i18n, approval, handlers),
      "approvals.empty",
    ),
  );
  main.appendChild(approvalsSection.section);

  app.appendChild(main);
  app.appendChild(el(doc, "footer", "m-footer", i18n.t("footer.cacheNotice")));
  container.appendChild(app);

  return { root: app, banner: bannerModel, themePreference };
}
