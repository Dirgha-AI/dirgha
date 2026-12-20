/**
 * Minimal string catalog for the mobile shell.
 *
 * `en` is the source locale. `es` is a complete second-locale fixture that
 * proves fallback, interpolation and locale-aware formatting work; adding a
 * real locale means adding one entry here with the same key set.
 */

/** @typedef {Record<string, string>} MessageCatalog */

export const DEFAULT_LOCALE = "en";
export const SUPPORTED_LOCALES = /** @type {const} */ (["en", "es"]);

/** @type {MessageCatalog} */
export const EN_CATALOG = {
  "app.title": "Dirgha",
  "theme.toggle": "Switch theme",
  "theme.current": "Theme: {theme}",
  "theme.system": "System",
  "theme.light": "Light",
  "theme.dark": "Dark",
  "banner.offline": "Offline - showing saved data from {time}",
  "banner.live": "Live - up to date",
  "banner.unavailable": "Offline - no saved data available",
  "banner.retry": "Retry",
  "offline.reason.miss": "No saved data yet.",
  "offline.reason.expired": "Saved data expired.",
  "offline.reason.version-mismatch": "Saved data was cleared after an app update.",
  "offline.reason.corrupt": "Saved data could not be read.",
  "offline.reason.invalid-response": "The server response could not be read.",
  "runs.title": "Runs",
  "runs.empty": "No runs yet.",
  "runs.savedAt": "Saved {time}",
  "runs.updatedAt": "Updated {time}",
  "runs.status.queued": "Queued",
  "runs.status.running": "Running",
  "runs.status.waiting_approval": "Waiting for approval",
  "runs.status.succeeded": "Succeeded",
  "runs.status.failed": "Failed",
  "runs.status.cancelled": "Cancelled",
  "approvals.title": "Approvals",
  "approvals.empty": "No approvals waiting.",
  "approvals.savedAt": "Saved {time}",
  "approvals.expiresAt": "Expires {time}",
  "approvals.status.pending": "Pending",
  "approvals.status.approved": "Approved",
  "approvals.status.refused": "Refused",
  "approvals.status.expired": "Expired",
  "status.unknown": "Unknown",
  "time.unknown": "Unknown time",
  "a11y.runsList": "Runs list",
  "a11y.approvalsList": "Approvals list",
  "a11y.openRun": "Open run {title}, status {status}",
  "a11y.openApproval": "Open approval {action} {target}, status {status}",
  "a11y.offlineBanner": "Offline data notice",
  "footer.cacheNotice": "Saved data stays on this device and never includes secrets.",
};

/** @type {MessageCatalog} */
export const ES_CATALOG = {
  "app.title": "Dirgha",
  "theme.toggle": "Cambiar tema",
  "theme.current": "Tema: {theme}",
  "theme.system": "Sistema",
  "theme.light": "Claro",
  "theme.dark": "Oscuro",
  "banner.offline": "Sin conexión: mostrando datos guardados desde {time}",
  "banner.live": "En vivo: al día",
  "banner.unavailable": "Sin conexión: no hay datos guardados disponibles",
  "banner.retry": "Reintentar",
  "offline.reason.miss": "Aún no hay datos guardados.",
  "offline.reason.expired": "Los datos guardados caducaron.",
  "offline.reason.version-mismatch": "Los datos guardados se borraron tras una actualización de la app.",
  "offline.reason.corrupt": "No se pudieron leer los datos guardados.",
  "offline.reason.invalid-response": "No se pudo leer la respuesta del servidor.",
  "runs.title": "Ejecuciones",
  "runs.empty": "Aún no hay ejecuciones.",
  "runs.savedAt": "Guardado {time}",
  "runs.updatedAt": "Actualizado {time}",
  "runs.status.queued": "En cola",
  "runs.status.running": "En ejecución",
  "runs.status.waiting_approval": "Esperando aprobación",
  "runs.status.succeeded": "Completada",
  "runs.status.failed": "Fallida",
  "runs.status.cancelled": "Cancelada",
  "approvals.title": "Aprobaciones",
  "approvals.empty": "No hay aprobaciones pendientes.",
  "approvals.savedAt": "Guardado {time}",
  "approvals.expiresAt": "Caduca {time}",
  "approvals.status.pending": "Pendiente",
  "approvals.status.approved": "Aprobada",
  "approvals.status.refused": "Rechazada",
  "approvals.status.expired": "Caducada",
  "status.unknown": "Desconocido",
  "time.unknown": "Hora desconocida",
  "a11y.runsList": "Lista de ejecuciones",
  "a11y.approvalsList": "Lista de aprobaciones",
  "a11y.openRun": "Abrir ejecución {title}, estado {status}",
  "a11y.openApproval": "Abrir aprobación {action} {target}, estado {status}",
  "a11y.offlineBanner": "Aviso de datos sin conexión",
  "footer.cacheNotice": "Los datos guardados permanecen en este dispositivo y nunca incluyen secretos.",
};

/** @type {Record<string, MessageCatalog>} */
export const CATALOGS = {
  en: EN_CATALOG,
  es: ES_CATALOG,
};
