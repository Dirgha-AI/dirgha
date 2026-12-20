/**
 * Mobile shell entry point: wires the injectable cache, offline read loader,
 * i18n catalog and theme controller into the DOM.
 *
 * Network transports are same-origin JSON fetches; the cache is read on any
 * failure. No secrets are persisted by the read cache (allowlisted summary
 * fields only).
 */

import { createAppStorage } from "./cache/storage.js";
import { ReadCache } from "./cache/read-cache.js";
import { OfflineReadRepository } from "./cache/offline-read.js";
import { createI18n } from "./i18n/i18n.js";
import { ThemeController } from "./theme/theme.js";
import { renderMobileShell } from "./ui/shell.js";

/** @param {string} path */
async function fetchJson(path) {
  const response = await fetch(path, {
    method: "GET",
    credentials: "same-origin",
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Request failed with status ${response.status}`);
  return response.json();
}

function detectLocale() {
  const language = typeof navigator !== "undefined" && navigator.language ? navigator.language : "en";
  return language.toLowerCase().startsWith("es") ? "es" : "en";
}

async function start() {
  const root = document.getElementById("app");
  if (!root) return;

  const i18n = createI18n({ locale: detectLocale() });
  document.documentElement.lang = i18n.locale;
  document.title = i18n.t("app.title");

  const storage = createAppStorage();
  const cache = new ReadCache({ storage });
  const repository = new OfflineReadRepository({
    cache,
    transports: {
      runs: () => fetchJson("/api/runs"),
      approvals: () => fetchJson("/api/approvals"),
    },
    now: () => Date.now(),
    isOnline: () => (typeof navigator === "undefined" ? true : navigator.onLine !== false),
  });

  const theme = new ThemeController({ storage, root: document.documentElement });
  await theme.load();

  let current = {
    runs: /** @type {import("./cache/offline-read.js").OfflineReadResult} */ ({
      status: "unavailable",
      items: [],
      reason: "miss",
    }),
    approvals: /** @type {import("./cache/offline-read.js").OfflineReadResult} */ ({
      status: "unavailable",
      items: [],
      reason: "miss",
    }),
  };

  const render = () => {
    renderMobileShell(
      root,
      {
        i18n,
        runs: current.runs,
        approvals: current.approvals,
        theme: theme.preference,
      },
      {
        onRefresh: () => {
          void loadAll();
        },
        onToggleTheme: () => {
          void theme.toggle().then(render);
        },
        onSelectRun: () => {
          // Detail navigation belongs to the hosted console; the offline shell
          // only renders the cached list.
        },
        onSelectApproval: () => {
          // Approval decisions require the online round-trip; no offline write
          // is queued in M2 (read cache only).
        },
      },
    );
  };

  const loadAll = async () => {
    const [runs, approvals] = await Promise.all([
      repository.load("runs"),
      repository.load("approvals"),
    ]);
    current = { runs, approvals };
    render();
  };

  window.addEventListener("online", () => {
    void loadAll();
  });
  window.addEventListener("offline", () => {
    void loadAll();
  });

  await loadAll();
}

if (typeof document !== "undefined") {
  void start();
}
