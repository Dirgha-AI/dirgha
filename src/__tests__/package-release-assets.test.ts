import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function read(...parts: string[]): string {
  return readFileSync(join(repoRoot, ...parts), "utf8");
}

function exists(...parts: string[]): boolean {
  return existsSync(join(repoRoot, ...parts));
}

describe("desktop release workflow (D-PKG-007)", () => {
  const workflow = read(".github", "workflows", "desktop-release.yml");

  it("builds signed installers for all three operating systems", () => {
    expect(workflow).toContain("macos-latest");
    expect(workflow).toContain("aarch64-apple-darwin");
    expect(workflow).toContain("ubuntu-22.04");
    expect(workflow).toContain("windows-latest");
    expect(workflow).toContain("--bundles dmg,app");
    expect(workflow).toContain("--bundles appimage");
    expect(workflow).toContain("--bundles nsis");
  });

  it("requires and wires platform signing and notarization credentials", () => {
    for (const secret of [
      "APPLE_SIGNING_IDENTITY",
      "APPLE_CERTIFICATE",
      "APPLE_CERTIFICATE_PASSWORD",
      "APPLE_ID",
      "APPLE_PASSWORD",
      "APPLE_TEAM_ID",
      "WINDOWS_CERTIFICATE",
      "WINDOWS_CERTIFICATE_PASSWORD",
      "LINUX_GPG_PRIVATE_KEY",
      "TAURI_SIGNING_PRIVATE_KEY",
    ]) {
      expect(workflow).toContain(secret);
    }
    expect(workflow).toContain("validate-release-environment.py");
    expect(workflow).toContain("verify-release-bundle.py");
    expect(workflow).toContain("require_signing=true");
  });

  it("publishes a draft release with checksums, manifest, updater feed and provenance", () => {
    expect(workflow).toContain("--draft");
    expect(workflow).toContain("SHA256SUMS.txt");
    expect(workflow).toContain("generate-release-manifest.py");
    expect(workflow).toContain("release-manifest.json");
    expect(workflow).toContain("latest.json");
    expect(workflow).toContain("attestations");
    expect(workflow).not.toMatch(/gh release create[^\n]*--draft=false/);
  });

  it("keeps unsigned preview and explicit draft builds separate from production", () => {
    expect(workflow).toContain("desktop-preview-v*");
    expect(workflow).toContain("allow_unsigned_draft");
    expect(workflow).toContain("mode=unsigned-preview");
    expect(workflow).toContain("mode=unsigned-draft");
    expect(workflow).toContain("dry_run");
  });

  it("ships the offline dry-run and release validation scripts it references", () => {
    expect(exists("scripts", "desktop-release-dry-run.mjs")).toBe(true);
    expect(exists("desktop", "scripts", "validate-release-environment.py")).toBe(true);
    expect(exists("desktop", "scripts", "verify-release-bundle.py")).toBe(true);
    expect(exists("desktop", "scripts", "generate-release-manifest.py")).toBe(true);
    expect(workflow).toContain("scripts/desktop-release-dry-run.mjs");
  });
});

describe("control-plane deploy assets (D-PKG-014)", () => {
  it("ships a minimal, non-root, digest-pinned container image", () => {
    const dockerfile = read("deploy", "Dockerfile");
    expect(dockerfile).toContain("gcr.io/distroless/nodejs22-debian12:nonroot@sha256:");
    expect(dockerfile).toContain("USER 65532:65532");
    expect(dockerfile).toContain("HEALTHCHECK");
    expect(dockerfile).toContain("EXPOSE 4100");
  });

  it("ships a single-host Compose reference topology with health and backup rules", () => {
    const compose = read("deploy", "compose", "docker-compose.yml");
    expect(compose).toContain("deploy/Dockerfile");
    expect(compose).toContain("read_only: true");
    expect(compose).toContain("healthcheck:");
    expect(compose).toContain("/api/v1/health");
    expect(compose).toContain("DIRGHA_REQUIRE_DEPLOY_ENV: \"1\"");
    expect(compose).toContain("dirgha-data:/data");
    expect(exists("deploy", "compose", "README.md")).toBe(true);
    expect(exists("deploy", "compose", "BACKUP-RESTORE.md")).toBe(true);
  });

  it("ships the Helm chart with non-root defaults, probes and NetworkPolicy", () => {
    const chart = read("deploy", "helm", "dirgha", "Chart.yaml");
    expect(chart).toContain("name: dirgha-control-plane");
    const values = read("deploy", "helm", "dirgha", "values.yaml");
    expect(values).toContain("runAsNonRoot: true");
    expect(values).toContain("replicaCount: 1");
    for (const template of [
      "deployment.yaml",
      "service.yaml",
      "ingress.yaml",
      "pvc.yaml",
      "secret.yaml",
      "serviceaccount.yaml",
      "hpa.yaml",
      "pdb.yaml",
      "networkpolicy.yaml",
      "servicemonitor.yaml",
      "configmap-policy-lock.yaml",
    ]) {
      expect(exists("deploy", "helm", "dirgha", "templates", template)).toBe(true);
    }
    expect(values).toContain("readOnlyRootFilesystem: true");
    expect(exists("deploy", "helm", "dirgha", "values-enterprise.yaml")).toBe(true);
  });

  it("ships AWS, Azure and GCP templates that fail closed on an unpinned image", () => {
    const expectedImage = "ghcr.io/dirgha/control-plane:2.2.10@sha256:REPLACE_WITH_IMAGE_DIGEST";
    const aws = JSON.parse(read("deploy", "aws", "ecs-task-definition.json")) as {
      containerDefinitions: Array<{
        image: string;
        readonlyRootFilesystem: boolean;
        healthCheck: { command: string[] };
      }>;
    };
    expect(aws.containerDefinitions[0]!.image).toBe(expectedImage);
    expect(aws.containerDefinitions[0]!.readonlyRootFilesystem).toBe(true);
    expect(aws.containerDefinitions[0]!.healthCheck.command.join(" ")).toContain("/api/v1/health");

    const azure = read("deploy", "azure", "container-app.yaml");
    const gcp = read("deploy", "gcp", "cloud-run.yaml");
    for (const template of [azure, gcp]) {
      expect(template).toMatch(new RegExp(`image:\\s+${expectedImage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m"));
      expect(template).not.toMatch(/@sha256:[0-9a-f]{64}/);
    }
    expect(read("deploy", "aws", "ecs-task-definition.json")).toContain("secretsmanager");
    expect(azure).toContain("Key Vault");
    expect(gcp).toContain("secretKeyRef");
    expect(exists("scripts", "cloud-smoke.sh")).toBe(true);
    expect(exists("test", "helm-deploy.test.ts")).toBe(true);
  });

  it("gates the chart in CI with lint, template rendering and fail-closed checks", () => {
    const workflow = read(".github", "workflows", "helm.yml");
    expect(workflow).toContain("helm lint deploy/helm/dirgha");
    expect(workflow).toContain("helm template dirgha deploy/helm/dirgha");
    expect(workflow).toContain("database.type=postgres");
    expect(workflow).toContain("replicaCount=3");
    expect(workflow).toContain("hpa.enabled=true");
  });
});
