// Validates the enterprise Helm chart under deploy/helm/dirgha/.
//
// The chart is Helm templating (Go templates over YAML), and this repo has
// no YAML dependency by design, so the checks are structural invariants a
// reviewer can verify without `helm` installed: required files exist, the
// non-root security defaults are present in values.yaml, probes point at
// the public health route, the org-policy lock mounts read-only at
// /etc/dirgha/policy.json, no YAML file contains tab indentation, and every
// template has balanced {{ }} delimiters. Run: node --test test/helm-deploy.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const chartDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "deploy",
  "helm",
  "dirgha",
);

function read(rel: string): string {
  return readFileSync(join(chartDir, rel), "utf8");
}

function assertContains(haystack: string, needle: string, where: string): void {
  assert.ok(
    haystack.includes(needle),
    `${where} must contain ${JSON.stringify(needle)}`,
  );
}

const requiredTemplates = [
  "templates/_helpers.tpl",
  "templates/deployment.yaml",
  "templates/service.yaml",
  "templates/ingress.yaml",
  "templates/configmap-policy-lock.yaml",
  "templates/pvc.yaml",
  "templates/secret.yaml",
  "templates/serviceaccount.yaml",
  "templates/hpa.yaml",
  "templates/pdb.yaml",
  "templates/networkpolicy.yaml",
  "templates/servicemonitor.yaml",
  "templates/NOTES.txt",
];

test("chart files exist", () => {
  for (const rel of ["Chart.yaml", "values.yaml", "values-enterprise.yaml", ...requiredTemplates]) {
    assert.ok(existsSync(join(chartDir, rel)), `missing chart file: ${rel}`);
  }
});

test("Chart.yaml is apiVersion v2, named dirgha-control-plane, Apache-2.0", () => {
  const chart = read("Chart.yaml");
  assertContains(chart, "apiVersion: v2", "Chart.yaml");
  assertContains(chart, "name: dirgha-control-plane", "Chart.yaml");
  assertContains(chart, "license: Apache-2.0", "Chart.yaml");
  assertContains(chart, "appVersion:", "Chart.yaml");
  assertContains(chart, "version:", "Chart.yaml");
});

test("values.yaml carries the safe enterprise defaults", () => {
  const values = read("values.yaml");
  assertContains(values, "runAsNonRoot: true", "values.yaml");
  assertContains(values, "runAsUser: 10001", "values.yaml");
  assertContains(values, "readOnlyRootFilesystem: true", "values.yaml");
  assertContains(values, "allowPrivilegeEscalation: false", "values.yaml");
  assertContains(values, "- ALL", "values.yaml (capabilities.drop)");
  assertContains(values, "networkPolicy:", "values.yaml");
  assertContains(values, "enabled: true", "values.yaml (networkPolicy.enabled)");
  assertContains(values, "serviceAccount:", "values.yaml");
  assertContains(values, "limits:", "values.yaml (resources)");
  assertContains(values, "requests:", "values.yaml (resources)");
  // SQLite is the default store; Postgres is opt-in through a Secret
  // reference (existingSecret) and no DSN value lives in values.
  assertContains(values, "type: sqlite", "values.yaml (database.type default)");
  assertContains(values, "existingSecret:", "values.yaml (database.existingSecret)");
  assert.ok(
    !/postgres(ql)?:\/\/[^\s"']+:[^\s"']+@/.test(values),
    "values.yaml must not embed a Postgres DSN",
  );
  assertContains(values, "secretName: dirgha-master-key", "values.yaml (master key ref)");
});

test("probes target /api/health in values and the deployment renders them", () => {
  const values = read("values.yaml");
  assertContains(values, "path: /api/health", "values.yaml (probes)");
  const deployment = read("templates/deployment.yaml");
  for (const probe of ["livenessProbe", "readinessProbe", "startupProbe"]) {
    assertContains(deployment, probe, "templates/deployment.yaml");
  }
  assertContains(deployment, ".Values.probes", "templates/deployment.yaml");
  assertContains(deployment, "httpGet:", "templates/deployment.yaml");
});

test("deployment enforces the non-root securityContext from values", () => {
  const deployment = read("templates/deployment.yaml");
  assertContains(deployment, "kind: Deployment", "templates/deployment.yaml");
  assertContains(deployment, "apiVersion: apps/v1", "templates/deployment.yaml");
  assertContains(deployment, ".Values.podSecurityContext", "templates/deployment.yaml");
  assertContains(deployment, ".Values.securityContext", "templates/deployment.yaml");
  // The rendered capabilities/readOnlyRootFilesystem values themselves are
  // asserted in values.yaml above; the template must pass them through.
});

test("org policy lock mounts read-only at /etc/dirgha/policy.json", () => {
  const values = read("values.yaml");
  assertContains(values, "mountPath: /etc/dirgha", "values.yaml (orgPolicyLock.mountPath)");
  assertContains(
    values,
    "policyFile: /etc/dirgha/policy.json",
    "values.yaml (orgPolicyLock.policyFile)",
  );
  const deployment = read("templates/deployment.yaml");
  assertContains(deployment, "/etc/dirgha/policy.json", "templates/deployment.yaml");
  assertContains(deployment, "readOnly: true", "templates/deployment.yaml (policy mount)");
  assertContains(deployment, "DIRGHA_ORG_POLICY", "templates/deployment.yaml");
  const configmap = read("templates/configmap-policy-lock.yaml");
  assertContains(configmap, "kind: ConfigMap", "templates/configmap-policy-lock.yaml");
  assertContains(configmap, "policy.json:", "templates/configmap-policy-lock.yaml");
});

test("optional enterprise resources are guarded and typed", () => {
  const expectations: Array<[string, string]> = [
    ["templates/networkpolicy.yaml", "kind: NetworkPolicy"],
    ["templates/networkpolicy.yaml", "networking.k8s.io/v1"],
    ["templates/hpa.yaml", "kind: HorizontalPodAutoscaler"],
    ["templates/hpa.yaml", "autoscaling/v2"],
    ["templates/pdb.yaml", "kind: PodDisruptionBudget"],
    ["templates/pdb.yaml", "policy/v1"],
    ["templates/servicemonitor.yaml", "kind: ServiceMonitor"],
    ["templates/servicemonitor.yaml", "monitoring.coreos.com/v1"],
    ["templates/service.yaml", "kind: Service"],
    ["templates/ingress.yaml", "kind: Ingress"],
    ["templates/pvc.yaml", "kind: PersistentVolumeClaim"],
    ["templates/serviceaccount.yaml", "kind: ServiceAccount"],
    ["templates/secret.yaml", "stringData:"],
  ];
  for (const [rel, needle] of expectations) {
    assertContains(read(rel), needle, rel);
  }
  // Guards: nothing optional renders unless its values flag is on.
  assertContains(read("templates/networkpolicy.yaml"), ".Values.networkPolicy.enabled", "networkpolicy.yaml");
  assertContains(read("templates/hpa.yaml"), ".Values.hpa.enabled", "hpa.yaml");
  assertContains(read("templates/ingress.yaml"), ".Values.ingress.enabled", "ingress.yaml");
  assertContains(read("templates/servicemonitor.yaml"), ".Values.serviceMonitor.enabled", "servicemonitor.yaml");
});

test("values-enterprise.yaml is the non-HA OIDC/SCIM overlay", () => {
  const enterprise = read("values-enterprise.yaml");
  assertContains(enterprise, "NON-HA", "values-enterprise.yaml (header)");
  assertContains(enterprise, "replicaCount: 1", "values-enterprise.yaml");
  assertContains(enterprise, "type: sqlite", "values-enterprise.yaml (database.type)");
  assert.ok(!/^\s*type:\s*postgres\s*$/m.test(enterprise), "values-enterprise.yaml must not claim Postgres");
  assert.ok(!enterprise.includes("dsnSecretRef"), "values-enterprise.yaml must not reference a database DSN");
  assert.ok(!/replicaCount:\s*[2-9]/.test(enterprise), "values-enterprise.yaml must stay single-replica");
  assertContains(enterprise, "secretName: dirgha-oidc", "values-enterprise.yaml (OIDC ref)");
  assertContains(enterprise, "secretName: dirgha-scim", "values-enterprise.yaml (SCIM ref)");
  assertContains(enterprise, "serviceMonitor:", "values-enterprise.yaml");
  assertContains(enterprise, "enabled: true", "values-enterprise.yaml (serviceMonitor)");
  // HPA and PDB are off: one replica is the non-HA shape.
  assert.match(enterprise, /hpa:\n\s+enabled: false/, "values-enterprise.yaml must disable HPA");
  assert.match(enterprise, /pdb:\n\s+enabled: false/, "values-enterprise.yaml must disable PDB");
});

test("the chart guards database type, Postgres secret ref and multi-replica values at render time", () => {
  const deployment = read("templates/deployment.yaml");
  assertContains(deployment, "(or (eq $dbType \"sqlite\") (eq $dbType \"postgres\"))", "deployment.yaml (database.type guard)");
  assertContains(deployment, "database.type=postgres requires database.existingSecret", "deployment.yaml (Postgres secret guard)");
  assertContains(deployment, "DIRGHA_DATABASE_URL", "deployment.yaml (Postgres DSN env wiring)");
  assertContains(deployment, "secretKeyRef", "deployment.yaml (DSN from Secret)");
  assertContains(deployment, "gt (int .Values.replicaCount) 1", "deployment.yaml (replicaCount guard)");
  assertContains(deployment, "gt (int .Values.hpa.minReplicas) 1", "deployment.yaml (HPA minReplicas guard)");
  assertContains(deployment, "gt (int .Values.hpa.maxReplicas) 1", "deployment.yaml (HPA maxReplicas guard)");
  assertContains(deployment, "fail (printf", "deployment.yaml (render-time fail)");
  const notes = read("templates/NOTES.txt");
  assert.ok(!/HA deployments/.test(notes), "NOTES.txt must not advertise HA deployments");
});

test("no YAML file uses tab indentation and templates balance delimiters", () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
      const full = join(dir, entry);
      return statSync(full).isDirectory() ? walk(full) : [full];
    });
  const yamlFiles = walk(chartDir).filter((f) => f.endsWith(".yaml") || f.endsWith(".tpl"));
  assert.ok(yamlFiles.length >= 15, `expected chart yaml inventory, found ${yamlFiles.length}`);
  for (const file of yamlFiles) {
    const text = readFileSync(file, "utf8");
    assert.ok(!text.includes("\t"), `${file} must not contain tab indentation`);
    const opens = text.split("{{").length - 1;
    const closes = text.split("}}").length - 1;
    assert.equal(opens, closes, `${file} has unbalanced Helm delimiters ({{=${opens}} }}=${closes})`);
  }
});

test("no secret material is committed in the chart", () => {
  const values = read("values.yaml") + read("values-enterprise.yaml");
  assert.ok(!/DIRGHA_MASTER_KEY:\s*\S/.test(values), "master key value must not appear in values");
  assert.ok(!/postgres(ql)?:\/\/[^\s"']+:[^\s"']+@/.test(values), "DSN credential must not appear in values");
  assert.ok(!/BEGIN .*PRIVATE KEY/.test(values), "private key material must not appear in values");
});
