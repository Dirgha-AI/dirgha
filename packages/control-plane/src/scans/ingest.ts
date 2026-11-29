/**
 * Arniko release-evidence parsers.
 *
 * Every parser reads a real document format and maps it onto the control
 * plane's finding/state/coverage model without inventing anything:
 *
 *   - SARIF 2.1.0 — Arniko's native output, including its `arniko/state`,
 *     `arniko/severity` and coverage properties.
 *   - CycloneDX 1.5 — an SBOM is inventory evidence, so components land as
 *     `present` findings at `info` severity, never as defects.
 *   - Arniko JSON — `ArnikoScanReport` (scanner statuses) or a
 *     `{ findings, coverage }` object.
 *   - OpenVEX and CSAF — VEX judgements mapped from their status vocabularies.
 *
 * Unrecognised input is rejected by name, never guessed at.
 */

export type ScanKind = "arniko-json" | "sarif" | "cyclonedx" | "openvex" | "csaf";

export const SCAN_KINDS: ReadonlyArray<ScanKind> = [
  "arniko-json",
  "sarif",
  "cyclonedx",
  "openvex",
  "csaf",
];

export type ScanState =
  | "exploitable"
  | "reachable"
  | "present"
  | "unreachable"
  | "not_applicable"
  | "unknown";

export const SCAN_STATES: ReadonlyArray<ScanState> = [
  "exploitable",
  "reachable",
  "present",
  "unreachable",
  "not_applicable",
  "unknown",
];

export type ScanSeverity = "critical" | "high" | "medium" | "low" | "info" | "unknown";

export interface ScanFinding {
  id: string;
  ruleId: string;
  title: string;
  severity: ScanSeverity;
  state: ScanState;
  confidence?: "high" | "medium" | "low";
  reachable?: boolean;
  file?: string;
  line?: number;
  message: string;
  scanner?: string;
  tags?: string[];
}

export interface ScanCoverage {
  requested: number;
  completed: number;
  ran: string[];
  skipped: string[];
  failed: string[];
  notes: string[];
}

export interface ParsedScan {
  kind: ScanKind;
  tool: string;
  toolVersion: string | null;
  target: string | null;
  findings: ScanFinding[];
  states: Record<ScanState, ScanFinding[]>;
  coverage: ScanCoverage;
  /** The upstream document exactly as ingested. */
  evidence: Record<string, unknown>;
}

export class UnrecognisedScanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnrecognisedScanError";
  }
}

const SEVERITIES: ReadonlyArray<ScanSeverity> = ["critical", "high", "medium", "low", "info", "unknown"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function stringList(value: unknown): string[] {
  return asArray(value).filter((item): item is string => typeof item === "string" && item.length > 0);
}

function severityOf(value: unknown): ScanSeverity | undefined {
  if (typeof value !== "string") return undefined;
  const lowered = value.trim().toLowerCase();
  return (SEVERITIES as ReadonlyArray<string>).includes(lowered) ? (lowered as ScanSeverity) : undefined;
}

function stateOf(value: unknown): ScanState | undefined {
  if (typeof value !== "string") return undefined;
  const lowered = value.trim().toLowerCase();
  return (SCAN_STATES as ReadonlyArray<string>).includes(lowered) ? (lowered as ScanState) : undefined;
}

function confidenceOf(value: unknown): "high" | "medium" | "low" | undefined {
  return value === "high" || value === "medium" || value === "low" ? value : undefined;
}

function reachableFor(state: ScanState): boolean | undefined {
  if (state === "exploitable" || state === "reachable") return true;
  if (state === "unreachable" || state === "not_applicable") return false;
  return undefined;
}

function findingState(value: unknown, fallback: ScanState = "unknown"): ScanState {
  if (isRecord(value)) {
    const direct = stateOf(value.state);
    if (direct) return direct;
    if (isRecord(value.properties)) {
      const fromProperties = stateOf(value.properties["arniko/state"]);
      if (fromProperties) return fromProperties;
    }
  }
  return fallback;
}

function emptyStates(): Record<ScanState, ScanFinding[]> {
  return {
    exploitable: [],
    reachable: [],
    present: [],
    unreachable: [],
    not_applicable: [],
    unknown: [],
  };
}

function coverageOf(partial: Partial<ScanCoverage>): ScanCoverage {
  return {
    requested: partial.requested ?? 0,
    completed: partial.completed ?? 0,
    ran: partial.ran ?? [],
    skipped: partial.skipped ?? [],
    failed: partial.failed ?? [],
    notes: partial.notes ?? [],
  };
}

function sarifLevelSeverity(level: unknown): ScanSeverity {
  if (level === "error") return "high";
  if (level === "warning") return "medium";
  if (level === "note") return "low";
  return "unknown";
}

function sarifLocation(result: Record<string, unknown>): { file?: string; line?: number } {
  const first = asArray(result.locations)[0];
  if (!isRecord(first) || !isRecord(first.physicalLocation)) return {};
  const location = first.physicalLocation;
  const out: { file?: string; line?: number } = {};
  if (isRecord(location.artifactLocation)) {
    const uri = optionalText(location.artifactLocation.uri);
    if (uri) out.file = uri;
  }
  if (isRecord(location.region)) {
    const startLine = location.region.startLine;
    if (typeof startLine === "number" && Number.isFinite(startLine)) out.line = Math.trunc(startLine);
  }
  return out;
}

function parseSarif(document: Record<string, unknown>, target: string | null): ParsedScan {
  const runs = asArray(document.runs).filter(isRecord);
  if (runs.length === 0) throw new UnrecognisedScanError("SARIF document has no runs");

  const findings: ScanFinding[] = [];
  const ran: string[] = [];
  const skipped: string[] = [];
  const failed: string[] = [];
  const notes: string[] = [];
  let requested = 0;
  let completed = 0;
  let tool = "sarif";
  let toolVersion: string | null = null;

  for (const run of runs) {
    const driver = isRecord(run.tool) && isRecord(run.tool.driver) ? run.tool.driver : {};
    const driverName = optionalText(driver.name);
    if (driverName) {
      tool = tool === "sarif" ? driverName : tool;
      if (!ran.includes(driverName)) ran.push(driverName);
    }
    toolVersion ??= optionalText(driver.version) ?? null;

    const rules = new Map<string, Record<string, unknown>>();
    for (const rule of asArray(driver.rules).filter(isRecord)) {
      const id = optionalText(rule.id);
      if (id) rules.set(id, rule);
    }

    for (const raw of asArray(run.results)) {
      if (!isRecord(raw)) continue;
      const index = findings.length;
      const ruleId =
        optionalText(raw.ruleId) ??
        (isRecord(raw.rule) && typeof raw.rule.index === "number"
          ? (asArray(driver.rules)[raw.rule.index] as Record<string, unknown> | undefined)?.id
          : undefined) ??
        "sarif-rule";
      const rule = rules.get(String(ruleId));
      const message =
        optionalText(isRecord(raw.message) ? raw.message.text : undefined) ??
        optionalText(raw.message) ??
        String(ruleId);
      const properties = isRecord(raw.properties) ? raw.properties : {};
      const state = stateOf(properties["arniko/state"]) ?? "unknown";
      const severity = severityOf(properties["arniko/severity"]) ?? sarifLevelSeverity(raw.level);
      const location = sarifLocation(raw);
      const title =
        optionalText(isRecord(rule?.shortDescription) ? rule?.shortDescription.text : undefined) ?? message;
      const tags = isRecord(rule?.properties) ? stringList(rule?.properties.tags) : [];

      const finding: ScanFinding = {
        id: `sarif#${index + 1}`,
        ruleId: String(ruleId),
        title,
        severity,
        state,
        message,
        scanner: driverName ?? "arniko",
      };
      const confidence = confidenceOf(properties["arniko/confidence"]);
      if (confidence) finding.confidence = confidence;
      const reachable = reachableFor(state);
      if (reachable !== undefined) finding.reachable = reachable;
      if (location.file) finding.file = location.file;
      if (location.line !== undefined) finding.line = location.line;
      if (tags.length > 0) finding.tags = tags;
      findings.push(finding);
    }

    const coverage = isRecord(run.properties) && isRecord(run.properties.coverage)
      ? run.properties.coverage
      : undefined;
    if (coverage) {
      requested += typeof coverage.requested === "number" ? coverage.requested : 0;
      completed += typeof coverage.completed === "number" ? coverage.completed : 0;
      for (const name of stringList(coverage.skipped)) if (!skipped.includes(name)) skipped.push(name);
      for (const name of stringList(coverage.failed)) if (!failed.includes(name)) failed.push(name);
    }
    for (const invocation of asArray(run.invocations).filter(isRecord)) {
      for (const notification of asArray(invocation.toolExecutionNotifications).filter(isRecord)) {
        const message = optionalText(isRecord(notification.message) ? notification.message.text : undefined);
        if (message) notes.push(message);
      }
    }
  }

  if (requested === 0) requested = findings.length;
  if (completed === 0) completed = findings.length;

  return {
    kind: "sarif",
    tool,
    toolVersion,
    target,
    findings,
    states: groupByState(findings),
    coverage: coverageOf({ requested, completed, ran, skipped, failed, notes }),
    evidence: document,
  };
}

function groupByState(findings: ScanFinding[]): Record<ScanState, ScanFinding[]> {
  const states = emptyStates();
  for (const finding of findings) states[finding.state].push(finding);
  return states;
}

function parseCycloneDx(document: Record<string, unknown>, target: string | null): ParsedScan {
  const components = asArray(document.components).filter(isRecord);
  const metadata = isRecord(document.metadata) ? document.metadata : {};
  const tools =
    isRecord(metadata.tools) && Array.isArray(metadata.tools.components)
      ? asArray(metadata.tools.components).filter(isRecord)
      : [];
  const primaryTool = tools[0];
  const tool = optionalText(primaryTool?.name) ?? "cyclonedx";
  const toolVersion = optionalText(primaryTool?.version) ?? null;

  const root = isRecord(metadata.component) ? metadata.component : undefined;
  const rootLabel =
    root && optionalText(root.name)
      ? `${root.name}${optionalText(root.version) ? `@${String(root.version)}` : ""}`
      : null;

  const findings: ScanFinding[] = components.map((component, index) => {
    const name = optionalText(component.name) ?? "component";
    const version = optionalText(component.version);
    const ruleId = optionalText(component.purl) ?? optionalText(component["bom-ref"]) ?? name;
    const ecosystem = asArray(component.properties)
      .filter(isRecord)
      .map((property) => ({ name: text(property.name), value: text(property.value) }))
      .find((property) => property.name === "arniko:ecosystem");
    const finding: ScanFinding = {
      id: `cyclonedx#${index + 1}`,
      ruleId,
      title: `${name}${version ? `@${version}` : ""}`,
      severity: "info",
      state: "present",
      message: `component ${name}${version ? `@${version}` : ""}`,
      scanner: tool,
    };
    if (ecosystem?.value) finding.tags = [ecosystem.value];
    return finding;
  });

  const notes = asArray(metadata.properties)
    .filter(isRecord)
    .map((property) => `${text(property.name)}: ${text(property.value)}`)
    .filter((line) => line.trim().length > 1);

  return {
    kind: "cyclonedx",
    tool,
    toolVersion,
    target: target ?? rootLabel,
    findings,
    states: groupByState(findings),
    coverage: coverageOf({
      requested: components.length,
      completed: components.length,
      ran: ["cyclonedx"],
      notes,
    }),
    evidence: document,
  };
}

function arnikoStatusBucket(status: unknown): "ran" | "skipped" | "failed" | undefined {
  if (typeof status !== "string") return undefined;
  const lowered = status.trim().toLowerCase();
  if (lowered === "completed" || lowered === "ok" || lowered === "success") return "ran";
  if (lowered === "error" || lowered === "failed" || lowered === "failure") return "failed";
  if (lowered.startsWith("skip") || lowered === "unavailable") return "skipped";
  return undefined;
}

function arnikoFinding(
  raw: Record<string, unknown>,
  index: number,
  fallbackScanner: string,
): ScanFinding {
  const scanner = optionalText(raw.scanner) ?? fallbackScanner;
  const ruleId = optionalText(raw.ruleId) ?? optionalText(raw.rule) ?? "arniko-rule";
  const message = optionalText(raw.message) ?? optionalText(raw.title) ?? ruleId;
  const state = findingState(raw);
  const finding: ScanFinding = {
    id: `arniko#${index + 1}`,
    ruleId,
    title: optionalText(raw.title) ?? message,
    severity: severityOf(raw.severity) ?? "unknown",
    state,
    message,
    scanner,
  };
  const confidence = confidenceOf(optionalText(raw.confidence));
  if (confidence) finding.confidence = confidence;
  const reachable = reachableFor(state);
  if (reachable !== undefined) finding.reachable = reachable;
  if (optionalText(raw.file)) finding.file = optionalText(raw.file);
  if (typeof raw.line === "number" && Number.isFinite(raw.line)) finding.line = Math.trunc(raw.line);
  return finding;
}

function parseArnikoJson(document: Record<string, unknown>, target: string | null): ParsedScan {
  const results = asArray(document.results).filter(isRecord);
  const findings: ScanFinding[] = [];
  const ran: string[] = [];
  const skipped: string[] = [];
  const failed: string[] = [];
  const notes: string[] = [];

  for (const result of results) {
    const scanner = optionalText(result.scanner) ?? "arniko";
    const bucket = arnikoStatusBucket(result.status);
    if (bucket === "ran" && !ran.includes(scanner)) ran.push(scanner);
    if (bucket === "skipped" && !skipped.includes(scanner)) skipped.push(scanner);
    if (bucket === "failed" && !failed.includes(scanner)) failed.push(scanner);
    if (typeof result.detail === "string" && result.detail.trim().length > 0) {
      notes.push(`${scanner}: ${result.detail.trim()}`);
    }
    for (const raw of asArray(result.findings)) {
      if (isRecord(raw)) findings.push(arnikoFinding(raw, findings.length, scanner));
    }
  }

  const directFindings = asArray(document.findings).filter(isRecord);
  for (const raw of directFindings) {
    findings.push(arnikoFinding(raw, findings.length, "arniko"));
  }

  const coverageRecord = isRecord(document.coverage) ? document.coverage : undefined;
  for (const name of stringList(coverageRecord?.ran)) if (!ran.includes(name)) ran.push(name);
  for (const name of stringList(coverageRecord?.skipped)) if (!skipped.includes(name)) skipped.push(name);
  for (const name of stringList(coverageRecord?.failed)) if (!failed.includes(name)) failed.push(name);
  for (const note of stringList(coverageRecord?.notes)) notes.push(note);

  const scannersRequested = stringList(document.scannersRequested);
  const requested =
    scannersRequested.length > 0
      ? scannersRequested.length
      : typeof coverageRecord?.requested === "number"
        ? coverageRecord.requested
        : results.length + (directFindings.length > 0 ? 1 : 0);
  const completed =
    typeof document.executedCount === "number"
      ? document.executedCount
      : typeof coverageRecord?.completed === "number"
        ? coverageRecord.completed
        : ran.length;

  if (results.length === 0 && directFindings.length === 0 && !coverageRecord) {
    throw new UnrecognisedScanError("arniko JSON holds neither results nor findings");
  }

  return {
    kind: "arniko-json",
    tool: "arniko",
    toolVersion: optionalText(document.toolVersion) ?? null,
    target: target ?? optionalText(document.targetDir) ?? null,
    findings,
    states: groupByState(findings),
    coverage: coverageOf({ requested, completed, ran, skipped, failed, notes }),
    evidence: document,
  };
}

function parseOpenVex(document: Record<string, unknown>, target: string | null): ParsedScan {
  const statements = asArray(document.statements).filter(isRecord);
  const findings: ScanFinding[] = statements.map((statement, index) => {
    const vulnerability = isRecord(statement.vulnerability) ? statement.vulnerability : {};
    const name = optionalText(vulnerability.name) ?? `statement-${index + 1}`;
    const status = text(statement.status).toLowerCase();
    const state: ScanState =
      status === "not_affected"
        ? "not_applicable"
        : status === "affected"
          ? "present"
          : status === "fixed"
            ? "unreachable"
            : "unknown";
    const message =
      optionalText(statement.impact_statement) ??
      optionalText(statement.justification) ??
      `${name}: ${status || "status not stated"}`;
    const finding: ScanFinding = {
      id: `openvex#${index + 1}`,
      ruleId: name,
      title: name,
      severity: "unknown",
      state,
      message,
      scanner: "openvex",
    };
    const reachable = reachableFor(state);
    if (reachable !== undefined) finding.reachable = reachable;
    const products = asArray(statement.products)
      .filter(isRecord)
      .map((product) => optionalText(product["@id"]))
      .filter((value): value is string => Boolean(value));
    if (products.length > 0) finding.tags = products;
    return finding;
  });

  if (findings.length === 0) throw new UnrecognisedScanError("OpenVEX document has no statements");

  const author = optionalText(document.author);
  return {
    kind: "openvex",
    tool: author ?? "openvex",
    toolVersion: optionalText(document.tooling) ?? null,
    target: target,
    findings,
    states: groupByState(findings),
    coverage: coverageOf({
      requested: statements.length,
      completed: statements.length,
      ran: ["openvex"],
      notes: optionalText(document.timestamp) ? [`document timestamp: ${String(document.timestamp)}`] : [],
    }),
    evidence: document,
  };
}

function parseCsaf(document: Record<string, unknown>, target: string | null): ParsedScan {
  const vulnerabilities = asArray(document.vulnerabilities).filter(isRecord);
  if (vulnerabilities.length === 0) {
    throw new UnrecognisedScanError("CSAF document has no vulnerabilities");
  }
  const findings: ScanFinding[] = vulnerabilities.map((vulnerability, index) => {
    const productStatus = isRecord(vulnerability.product_status) ? vulnerability.product_status : {};
    const affected = stringList(productStatus.known_affected);
    const notAffected = stringList(productStatus.known_not_affected);
    const fixed = stringList(productStatus.fixed);
    const investigating = stringList(productStatus.under_investigation);
    const state: ScanState =
      affected.length > 0
        ? "present"
        : fixed.length > 0
          ? "unreachable"
          : notAffected.length > 0
            ? "not_applicable"
            : investigating.length > 0
              ? "unknown"
              : "unknown";
    const cve = optionalText(vulnerability.cve) ?? optionalText(vulnerability.title) ?? `vuln-${index + 1}`;
    const note = asArray(vulnerability.notes)
      .filter(isRecord)
      .map((entry) => optionalText(entry.text))
      .find((value): value is string => Boolean(value));
    const finding: ScanFinding = {
      id: `csaf#${index + 1}`,
      ruleId: cve,
      title: optionalText(vulnerability.title) ?? cve,
      severity: "unknown",
      state,
      message: note ?? `${cve}: ${state}`,
      scanner: "csaf",
    };
    const reachable = reachableFor(state);
    if (reachable !== undefined) finding.reachable = reachable;
    return finding;
  });

  const meta = isRecord(document.document) ? document.document : {};
  const publisher = isRecord(meta.publisher) ? optionalText(meta.publisher.name) : undefined;
  const tracking = isRecord(meta.tracking) ? meta.tracking : {};
  return {
    kind: "csaf",
    tool: publisher ?? "csaf",
    toolVersion: optionalText(tracking.version) ?? optionalText(meta.category) ?? null,
    target: target,
    findings,
    states: groupByState(findings),
    coverage: coverageOf({
      requested: vulnerabilities.length,
      completed: vulnerabilities.length,
      ran: ["csaf"],
      notes: optionalText(tracking.initial_release_date)
        ? [`initial release: ${String(tracking.initial_release_date)}`]
        : [],
    }),
    evidence: document,
  };
}

/** Identify the document format from its own contents. */
export function detectScanKind(payload: unknown): ScanKind | undefined {
  if (!isRecord(payload)) return undefined;
  const bomFormat = text(payload.bomFormat).toLowerCase();
  if (bomFormat === "cyclonedx") return "cyclonedx";
  if (Array.isArray(payload.runs)) return "sarif";
  if (Array.isArray(payload.statements)) return "openvex";
  if (isRecord(payload.document) && Array.isArray(payload.vulnerabilities)) return "csaf";
  if (Array.isArray(payload.results) || Array.isArray(payload.findings) || isRecord(payload.coverage)) {
    return "arniko-json";
  }
  return undefined;
}

export function isScanKind(value: string): value is ScanKind {
  return (SCAN_KINDS as ReadonlyArray<string>).includes(value);
}

export function parseScanDocument(
  payload: unknown,
  kind: ScanKind,
  target?: string | null,
): ParsedScan {
  if (!isRecord(payload)) throw new UnrecognisedScanError("scan payload must be a JSON object");
  const resolvedTarget = target?.trim() ? target.trim() : null;
  switch (kind) {
    case "sarif":
      return parseSarif(payload, resolvedTarget);
    case "cyclonedx":
      return parseCycloneDx(payload, resolvedTarget);
    case "arniko-json":
      return parseArnikoJson(payload, resolvedTarget);
    case "openvex":
      return parseOpenVex(payload, resolvedTarget);
    case "csaf":
      return parseCsaf(payload, resolvedTarget);
  }
}
