import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it } from "vitest";
import { CAMPAIGN_MANIFEST_SCHEMA } from "../../lab-contracts/src/index.js";
import { CampaignEvidence } from "../../lab-evidence/src/index.js";
import {
  buildReportView,
  classifyEvidenceBadge,
  createConsoleServer,
  type ConsoleServer,
  type ConsoleServerOptions,
} from "../src/index.js";

const HMAC_KEY = "viewer-test-hmac-key";
const ed25519 = generateKeyPairSync("ed25519");
const PRIVATE_PEM = ed25519.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const PUBLIC_PEM = ed25519.publicKey.export({ type: "spki", format: "pem" }).toString();
const OTHER_PUBLIC_PEM = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();

const tempDirs: string[] = [];
const runningServers: ConsoleServer[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-lab-viewer-"));
  tempDirs.push(dir);
  return dir;
}

function writeJson(root: string, relativePath: string, value: unknown): void {
  const target = join(root, ...relativePath.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(value, null, 2), "utf8");
}

function evidenceBundle(
  campaignId: string,
  seal: (evidence: CampaignEvidence) => void,
): Record<string, unknown> {
  const evidence = new CampaignEvidence({
    schema: CAMPAIGN_MANIFEST_SCHEMA,
    campaign_id: campaignId,
    protocol: { protocol_id: "thermostability-reference-v1", version: "1.0.0", sha256: "a".repeat(64) },
    workcell_id: "reference-thermostability-cell",
    created_at: "2026-12-16T00:00:00.000Z",
    agent: "lab-console-test",
    provenance: "simulated",
  });
  evidence.append("campaign_started", { campaign_id: campaignId, seed: 7 });
  evidence.append("measurement", { sample_id: "sample-a", value: 62.4, unit: "C" });
  evidence.append("campaign_completed", { best_value: 62.4, total_cost_cents: 12 });
  evidence.attachArtifact({ sha256: "b".repeat(64), uri: "artifact://plate-1", media_type: "application/json" });
  seal(evidence);
  return JSON.parse(JSON.stringify(evidence.toBundle())) as Record<string, unknown>;
}

function unsignedBundle(): Record<string, unknown> {
  return evidenceBundle("unsigned-campaign", (evidence) => evidence.seal({ scheme: "unsigned-dev" }));
}

function hmacBundle(): Record<string, unknown> {
  return evidenceBundle("hmac-campaign", (evidence) => evidence.seal({ scheme: "hmac-sha256-dev", key: HMAC_KEY }));
}

function ed25519Bundle(): Record<string, unknown> {
  return evidenceBundle("ed25519-campaign", (evidence) => evidence.seal({ scheme: "ed25519-v1", key: PRIVATE_PEM }));
}

function tamperedBundle(): Record<string, unknown> {
  const bundle = unsignedBundle() as any;
  bundle.events[1].payload.value = 99;
  return bundle as Record<string, unknown>;
}

const PROTOCOL_FIXTURE = {
  schema: "dirgha.lab.protocol/1",
  protocol_id: "viewer-protocol-v1",
  version: "1.2.0",
  name: "Two-step viewer protocol",
  parameters: { temperature_c: 62 },
  hazards: ["moderate"],
  stop_conditions: ["plate reader unavailable"],
  steps: [
    {
      id: "dispense-a",
      action: "dispense",
      instrument: "simulated-liquid-handler",
      parameters: { sample_id: "sample-a", volume_ul: 20 },
      preconditions: ["sample-a is registered"],
      postconditions: ["20 uL assigned"],
      max_duration_s: 1,
      hazard: "moderate",
    },
    {
      id: "measure-a",
      action: "measure",
      instrument: "simulated-plate-reader",
      parameters: { sample_id: "sample-a", replicate: 3 },
      preconditions: ["dispense-a succeeded"],
      postconditions: ["three observations recorded"],
      max_duration_s: 2,
      hazard: "low",
    },
  ],
};

function fixtureRoot(): string {
  const root = tempDir();
  writeJson(root, "evidence/unsigned.json", unsignedBundle());
  writeJson(root, "evidence/tampered.json", tamperedBundle());
  writeJson(root, "evidence/hmac.json", hmacBundle());
  writeJson(root, "evidence/ed25519.json", ed25519Bundle());
  writeJson(root, "protocols/viewer.json", PROTOCOL_FIXTURE);
  writeJson(root, "workcells/cell.json", {
    schema: "dirgha.lab.workcell/1",
    workcell_id: "cell-a",
    provenance: "simulated",
    instruments: [],
  });
  return root;
}

async function startServer(options: ConsoleServerOptions): Promise<ConsoleServer> {
  const server = await createConsoleServer(options);
  runningServers.push(server);
  return server;
}

async function getJson(url: string): Promise<{ status: number; body: any; headers: Headers }> {
  const response = await fetch(url);
  const body: unknown = await response.json();
  return { status: response.status, body, headers: response.headers };
}

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for the console UI to update");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
}

afterEach(async () => {
  for (const server of runningServers.splice(0)) await server.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("evidence badge logic", () => {
  it("marks only verified signed schemes green", () => {
    for (const trust of ["hmac-sha256-dev", "ed25519-v1"]) {
      const badge = classifyEvidenceBadge({ verified: true, trust, errors: [] });
      expect(badge.status).toBe("verified");
      expect(badge.tone).toBe("good");
      expect(badge.label).toContain(trust);
    }
  });

  it("never marks an unsigned bundle green", () => {
    const badge = classifyEvidenceBadge({ verified: true, trust: "unsigned-dev", errors: [] });
    expect(badge.status).toBe("unsigned");
    expect(badge.tone).toBe("warn");
    expect(badge.tone).not.toBe("good");
    expect(badge.label).toContain("unsigned");
  });

  it("marks tampered, malformed and unavailable results failed", () => {
    const tampered = classifyEvidenceBadge({
      verified: false,
      trust: null,
      errors: ["events[1].hash does not match its canonical event hash"],
    });
    expect(tampered.status).toBe("failed");
    expect(tampered.tone).toBe("bad");
    expect(tampered.label).toContain("failed");

    const failClosed = classifyEvidenceBadge({ verified: true, trust: "hmac-sha256-dev", errors: ["bad chain"] });
    expect(failClosed.status).toBe("failed");
    expect(failClosed.tone).toBe("bad");

    const unknown = classifyEvidenceBadge({ verified: true, trust: "something-else", errors: [] });
    expect(unknown.status).toBe("failed");
    expect(unknown.tone).toBe("bad");

    const missing = classifyEvidenceBadge(null);
    expect(missing.status).toBe("unavailable");
    expect(missing.tone).toBe("bad");
  });
});

describe("report artifact adapter", () => {
  it("adapts evidence bundles into a receipt summary and ordered timeline", () => {
    const bundle = unsignedBundle();
    const view = buildReportView(
      { path: "evidence/unsigned.json", schema: "dirgha.lab.campaign-bundle/1", category: "campaign-bundle", size: 10 },
      bundle,
      { verified: true, trust: "unsigned-dev", errors: [] },
    );
    expect(view.kind).toBe("evidence");
    if (view.kind !== "evidence") return;
    expect(view.campaignId).toBe("unsigned-campaign");
    expect(view.badge.status).toBe("unsigned");
    expect(view.badge.tone).toBe("warn");
    expect(view.receipt).toMatchObject({ scheme: "unsigned-dev", signed: false });
    expect(view.artifacts).toEqual([
      { sha256: "b".repeat(64), uri: "artifact://plate-1", mediaType: "application/json" },
    ]);
    expect(view.timeline.map((event) => event.seq)).toEqual([0, 1, 2]);
    expect(view.timeline.map((event) => event.type)).toEqual([
      "campaign_started",
      "measurement",
      "campaign_completed",
    ]);
    expect(view.timeline[1]?.summary).toContain("sample_id=sample-a");
    expect(view.timeline[0]?.hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("adapts protocols into an ordered step viewer", () => {
    const view = buildReportView(
      { path: "protocols/viewer.json", schema: "dirgha.lab.protocol/1", category: "protocol", size: 10 },
      PROTOCOL_FIXTURE,
    );
    expect(view.kind).toBe("protocol");
    if (view.kind !== "protocol") return;
    expect(view.protocolId).toBe("viewer-protocol-v1");
    expect(view.version).toBe("1.2.0");
    expect(view.hazards).toEqual(["moderate"]);
    expect(view.stopConditions).toEqual(["plate reader unavailable"]);
    expect(view.steps.map((step) => step.id)).toEqual(["dispense-a", "measure-a"]);
    expect(view.steps[0]).toMatchObject({
      action: "dispense",
      instrument: "simulated-liquid-handler",
      hazard: "moderate",
      maxDurationS: 1,
      parameters: { sample_id: "sample-a", volume_ul: 20 },
      preconditions: ["sample-a is registered"],
      postconditions: ["20 uL assigned"],
    });
  });
});

describe("report endpoint", () => {
  it("reports unsigned bundles as unsigned (never verified) and tampered bundles as failed", async () => {
    const server = await startServer({ root: fixtureRoot() });
    const unsigned = await getJson(`${server.url}/api/report?path=evidence/unsigned.json`);
    expect(unsigned.status).toBe(200);
    expect(unsigned.body.report.kind).toBe("evidence");
    expect(unsigned.body.report.badge).toMatchObject({ status: "unsigned", tone: "warn" });
    expect(unsigned.body.report.timeline).toHaveLength(3);

    const tampered = await getJson(`${server.url}/api/report?path=evidence/tampered.json`);
    expect(tampered.status).toBe(200);
    expect(tampered.body.report.badge.status).toBe("failed");
    expect(tampered.body.report.badge.tone).toBe("bad");
    expect(tampered.body.report.badge.errors.length).toBeGreaterThan(0);
    expect(tampered.body.report.errors.length).toBeGreaterThan(0);

    const protocol = await getJson(`${server.url}/api/report?path=protocols/viewer.json`);
    expect(protocol.status).toBe(200);
    expect(protocol.body.report.kind).toBe("protocol");
    expect(protocol.body.report.steps).toHaveLength(2);

    const generic = await getJson(`${server.url}/api/report?path=workcells/cell.json`);
    expect(generic.status).toBe(200);
    expect(generic.body.report.kind).toBe("artifact");
    expect(generic.body.report.data.workcell_id).toBe("cell-a");
  });

  it("verifies signed bundles only when matching keys are configured", async () => {
    const root = fixtureRoot();
    const withoutKeys = await startServer({ root });
    const hmacNoKey = await getJson(`${withoutKeys.url}/api/report?path=evidence/hmac.json`);
    expect(hmacNoKey.body.report.badge.status).toBe("failed");
    expect(hmacNoKey.body.report.badge.tone).toBe("bad");
    const edNoKey = await getJson(`${withoutKeys.url}/api/report?path=evidence/ed25519.json`);
    expect(edNoKey.body.report.badge.status).toBe("failed");

    const withKeys = await startServer({
      root,
      verificationKeys: { hmacKey: HMAC_KEY, publicKey: PUBLIC_PEM },
    });
    const hmac = await getJson(`${withKeys.url}/api/report?path=evidence/hmac.json`);
    expect(hmac.body.report.badge).toMatchObject({ status: "verified", tone: "good" });
    expect(hmac.body.report.receipt).toMatchObject({ scheme: "hmac-sha256-dev", signed: true });
    const ed = await getJson(`${withKeys.url}/api/report?path=evidence/ed25519.json`);
    expect(ed.body.report.badge).toMatchObject({ status: "verified", tone: "good" });
    const evidence = await getJson(`${withKeys.url}/api/evidence?path=evidence/ed25519.json`);
    expect(evidence.body).toMatchObject({ verified: true, trust: "ed25519-v1", errors: [] });

    const wrongKey = await startServer({ root, verificationKeys: { publicKey: OTHER_PUBLIC_PEM } });
    const wrong = await getJson(`${wrongKey.url}/api/report?path=evidence/ed25519.json`);
    expect(wrong.body.report.badge.status).toBe("failed");
    expect(wrong.body.report.badge.tone).toBe("bad");
  });

  it("validates report paths like the other artifact endpoints", async () => {
    const server = await startServer({ root: fixtureRoot() });
    const missing = await getJson(`${server.url}/api/report`);
    expect(missing.status).toBe(400);
    expect(missing.body).toMatchObject({ ok: false, error: "missing_path" });
    const traversal = await getJson(`${server.url}/api/report?path=${encodeURIComponent("../outside.json")}`);
    expect(traversal.status).toBe(403);
    const unknown = await getJson(`${server.url}/api/report?path=missing.json`);
    expect(unknown.status).toBe(404);
  });
});

describe("read-only invariant and auth exposure", () => {
  it("rejects every write verb and exposes no auth surface or cookies", async () => {
    const server = await startServer({
      root: fixtureRoot(),
      verificationKeys: { hmacKey: HMAC_KEY, publicKey: PUBLIC_PEM },
    });
    for (const path of ["/api/report?path=evidence/unsigned.json", "/api/artifacts", "/api/evidence?path=evidence/unsigned.json", "/"]) {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const response = await fetch(`${server.url}${path}`, { method });
        expect(response.status).toBe(405);
        expect(response.headers.get("allow")).toBe("GET");
        expect(response.headers.get("set-cookie")).toBeNull();
        expect(response.headers.get("www-authenticate")).toBeNull();
      }
    }
    for (const path of ["/api/auth", "/login", "/api/login", "/api/logout", "/api/write", "/api/upload"]) {
      const response = await fetch(`${server.url}${path}`);
      expect(response.status).toBe(404);
      expect(response.headers.get("set-cookie")).toBeNull();
    }
    const page = await fetch(`${server.url}/`);
    expect(page.headers.get("set-cookie")).toBeNull();
    expect(page.headers.get("www-authenticate")).toBeNull();
    expect(page.headers.get("content-security-policy")).toContain("connect-src 'self'");
    const html = await page.text();
    expect(html).not.toMatch(/<form\b/i);
    expect(html).not.toMatch(/type=["']password["']/i);
    expect(html).not.toMatch(/\bpassword\b/i);
    expect(html).not.toMatch(/\blocalStorage\b/i);
    expect(html).not.toMatch(/document\.cookie/i);
    expect(html).not.toMatch(/Authorization|Bearer/i);
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toMatch(/\/api\/(?:write|delete|save|upload|auth|login|logout)/i);
    expect(html).not.toMatch(/method\s*:\s*["'](?:POST|PUT|PATCH|DELETE)["']/i);
    expect(html).toContain("Read-only");
    expect(html).toContain("Offline");
  });

  it("never echoes verification keys or mutates the artifact root", async () => {
    const root = fixtureRoot();
    const before = readdirSync(root, { recursive: true }).map(String).sort();
    const beforeSizes = before.map((entry) => {
      try {
        return `${entry}:${statSync(join(root, entry)).size}`;
      } catch {
        return entry;
      }
    });
    const server = await startServer({ root, verificationKeys: { hmacKey: HMAC_KEY, publicKey: PUBLIC_PEM } });
    const responses = await Promise.all([
      fetch(`${server.url}/api/health`).then((response) => response.text()),
      fetch(`${server.url}/api/artifacts`).then((response) => response.text()),
      fetch(`${server.url}/api/evidence?path=evidence/hmac.json`).then((response) => response.text()),
      fetch(`${server.url}/api/report?path=evidence/ed25519.json`).then((response) => response.text()),
      fetch(`${server.url}/`).then((response) => response.text()),
    ]);
    for (const text of responses) {
      expect(text).not.toContain(HMAC_KEY);
      expect(text).not.toContain("BEGIN PUBLIC KEY");
      expect(text).not.toContain("BEGIN PRIVATE KEY");
    }
    const after = readdirSync(root, { recursive: true }).map(String).sort();
    const afterSizes = after.map((entry) => {
      try {
        return `${entry}:${statSync(join(root, entry)).size}`;
      } catch {
        return entry;
      }
    });
    expect(afterSizes).toEqual(beforeSizes);
  });
});

describe("console UI in jsdom", () => {
  it("renders badges, timeline and protocol viewer and supports keyboard navigation", async () => {
    const server = await startServer({
      root: fixtureRoot(),
      verificationKeys: { hmacKey: HMAC_KEY, publicKey: PUBLIC_PEM },
    });
    const html = await fetch(`${server.url}/`).then((response) => response.text());
    const requests: string[] = [];
    const dom = new JSDOM(html, {
      url: `${server.url}/`,
      runScripts: "dangerously",
      pretendToBeVisual: true,
      beforeParse(window: any) {
        window.fetch = (input: string, init?: RequestInit) => {
          requests.push(String(input));
          return fetch(new URL(String(input), server.url), init);
        };
      },
    });
    const { window } = dom;
    const document = window.document;
    try {
      await waitFor(() => document.querySelectorAll("#artifact-rows tr").length === 6);

      // Static accessibility structure.
      expect(document.querySelector("header")).not.toBeNull();
      expect(document.querySelector('nav[aria-label="Console sections"]')).not.toBeNull();
      expect(document.querySelector("main#main")).not.toBeNull();
      expect(document.querySelector("footer")).not.toBeNull();
      expect(document.querySelector(".skip-link")?.getAttribute("href")).toBe("#main");
      expect(document.querySelector('[role="region"][aria-label="Artifact table"]')?.getAttribute("tabindex")).toBe("0");
      expect(document.querySelector("table caption")?.textContent).toContain("Evidence badges");
      expect(document.querySelectorAll("h2").length).toBeGreaterThanOrEqual(4);
      expect(document.querySelector("input[type=password]")).toBeNull();
      expect(document.cookie).toBe("");

      // Evidence badges: signed green, unsigned warn, tampered failed.
      await waitFor(() => {
        const cells = Array.from(document.querySelectorAll("#artifact-rows tr")).map((row: any) => ({
          path: row.getAttribute("data-path"),
          badge: row.querySelector(".badge"),
        }));
        return cells.every((entry: any) => entry.badge && entry.badge.getAttribute("data-badge-status") !== "pending");
      });
      function rowFor(path: string): any {
        return Array.from(document.querySelectorAll("#artifact-rows tr")).find(
          (row: any) => row.getAttribute("data-path") === path,
        );
      }
      const unsignedCell = rowFor("evidence/unsigned.json").querySelector(".badge");
      expect(unsignedCell.getAttribute("data-badge-status")).toBe("unsigned");
      expect(unsignedCell.className).toContain("warn");
      expect(unsignedCell.className).not.toContain("good");
      const tamperedCell = rowFor("evidence/tampered.json").querySelector(".badge");
      expect(tamperedCell.getAttribute("data-badge-status")).toBe("failed");
      expect(tamperedCell.className).toContain("bad");
      expect(tamperedCell.className).not.toContain("good");
      const hmacCell = rowFor("evidence/hmac.json").querySelector(".badge");
      expect(hmacCell.getAttribute("data-badge-status")).toBe("verified");
      expect(hmacCell.className).toContain("good");
      const edCell = rowFor("evidence/ed25519.json").querySelector(".badge");
      expect(edCell.getAttribute("data-badge-status")).toBe("verified");
      expect(edCell.className).toContain("good");

      // Keyboard: "/" focuses filter, arrow keys move between report buttons.
      const filter = document.getElementById("filter") as any;
      document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "/", bubbles: true }));
      expect(document.activeElement).toBe(filter);
      filter.value = "evidence";
      filter.dispatchEvent(new window.Event("input", { bubbles: true }));
      await waitFor(() => document.querySelectorAll("#artifact-rows tr").length === 4);
      filter.value = "";
      filter.dispatchEvent(new window.Event("input", { bubbles: true }));
      await waitFor(() => document.querySelectorAll("#artifact-rows tr").length === 6);

      const buttons = Array.from(document.querySelectorAll("#artifact-rows .view-button")) as any[];
      expect(buttons.length).toBe(6);
      buttons[0].focus();
      buttons[0].dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      expect(document.activeElement).toBe(buttons[1]);
      buttons[1].dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
      expect(document.activeElement).toBe(buttons[0]);

      // Unsigned report: badge stays warn and timeline renders events in order.
      const unsignedButton = document.querySelector('button[aria-label="View report for evidence/unsigned.json"]') as any;
      unsignedButton.click();
      await waitFor(() => !document.getElementById("timeline")?.hasAttribute("hidden") && document.querySelectorAll("#timeline-list li").length === 3);
      expect(document.getElementById("timeline-list")?.getAttribute("aria-label")).toBe("Campaign event timeline");
      const timelineItems = Array.from(document.querySelectorAll("#timeline-list li"));
      expect(timelineItems.map((item: any) => item.querySelector("strong")?.textContent)).toEqual([
        "campaign_started",
        "measurement",
        "campaign_completed",
      ]);
      expect(document.getElementById("report-badge")?.getAttribute("data-badge-status")).toBe("unsigned");
      expect(document.getElementById("report-badge")?.className).toContain("warn");
      expect(document.getElementById("report-badge")?.className).not.toContain("good");
      expect(document.querySelectorAll("#artifact-list li").length).toBe(1);

      // Tampered report shows failed, never green.
      (document.querySelector('button[aria-label="View report for evidence/tampered.json"]') as any).click();
      await waitFor(() => document.getElementById("report-badge")?.getAttribute("data-badge-status") === "failed");
      expect(document.getElementById("report-badge")?.className).toContain("bad");
      expect(document.getElementById("report-badge")?.className).not.toContain("good");

      // Signed report is green.
      (document.querySelector('button[aria-label="View report for evidence/hmac.json"]') as any).click();
      await waitFor(() => document.getElementById("report-badge")?.getAttribute("data-badge-status") === "verified");
      expect(document.getElementById("report-badge")?.className).toContain("good");

      // Protocol viewer renders ordered steps with preconditions.
      (document.querySelector('button[aria-label="View report for protocols/viewer.json"]') as any).click();
      await waitFor(() => !document.getElementById("protocol")?.hasAttribute("hidden"));
      expect(document.getElementById("protocol-fields")?.textContent).toContain("viewer-protocol-v1");
      const steps = Array.from(document.querySelectorAll("#protocol-steps > .protocol-step")) as any[];
      expect(steps.length).toBe(2);
      expect(steps[0]?.querySelector("h4")?.textContent).toContain("dispense-a");
      expect(steps[0]?.textContent).toContain("sample-a is registered");
      expect(steps[1]?.textContent).toContain("three observations recorded");
      expect(document.getElementById("protocol-steps")?.getAttribute("aria-labelledby")).toBe("steps-heading");
      expect(document.getElementById("protocol-hazards")?.textContent).toContain("moderate");
      expect(document.getElementById("protocol-stops")?.textContent).toContain("plate reader unavailable");

      // Offline: every request was same-origin GET API traffic.
      expect(requests.length).toBeGreaterThan(0);
      for (const request of requests) {
        expect(request.startsWith("/api/")).toBe(true);
      }
    } finally {
      dom.window.close();
    }
  });

  it("ships responsive CSS and offline-safe inline assets", async () => {
    const server = await startServer({ root: tempDir() });
    const html = await fetch(`${server.url}/`).then((response) => response.text());
    expect(html).toContain('name="viewport"');
    expect(html).toMatch(/@media \(max-width: 640px\)/);
    expect(html).toMatch(/@media \(max-width: 380px\)/);
    expect(html).toMatch(/@media \(min-width: 760px\)/);
    expect(html).toMatch(/prefers-reduced-motion/);
    expect(html).toMatch(/prefers-color-scheme/);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/<img\b/i);
    expect(html).not.toMatch(/<script\s+src=/i);
    expect(html).not.toMatch(/url\(/i);
    expect(html).not.toMatch(/@import/i);
    expect(html).toMatch(/^[\x09\x0A\x0D\x20-\x7E]*$/);
  });
});

describe("captured screenshots", () => {
  it("records 320, 768 and 1440 widths in the docs screenshots", () => {
    const dir = join(process.cwd(), "docs", "lab", "screenshots");
    for (const width of [320, 768, 1440]) {
      const png = readFileSync(join(dir, `lab-console-${width}.png`));
      expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(png.readUInt32BE(16)).toBe(width);
      expect(png.readUInt32BE(20)).toBeGreaterThan(0);
    }
  });
});
