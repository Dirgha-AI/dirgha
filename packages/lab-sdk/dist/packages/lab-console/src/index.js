/**
 * @dirgha/lab-console: a dependency-free, loopback-only, read-only operations
 * console over a directory of Dirgha Lab JSON artifacts.
 *
 * Licensed under the Apache License, Version 2.0.
 */
export { CONSOLE_NAME, CONSOLE_VERSION } from "./version.js";
export { ARTIFACT_CATEGORIES, SCHEMA_CATEGORIES, classifySchema, } from "./schema.js";
export { DEFAULT_MAX_DEPTH, DEFAULT_MAX_FILE_BYTES, SKIPPED_DIRECTORIES, buildInventory, resolveScanLimits, scanArtifacts, } from "./scan.js";
export { resolveArtifactPath } from "./paths.js";
export { CONSOLE_PAGE_TITLE, renderConsolePage } from "./page.js";
export { buildReportView, classifyEvidenceBadge, } from "./report.js";
export { createConsoleServer, } from "./server.js";
export { CLI_USAGE, main, parseCliArgs } from "./cli.js";
