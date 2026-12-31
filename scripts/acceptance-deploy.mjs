#!/usr/bin/env node
/**
 * acceptance-deploy.mjs — render every cloud target, validate the Terraform
 * modules and rendered stages, and dry-run the Helm chart for each cloud.
 *
 * Uses the built CLI (dist/cli/main.js) to render the two-stage roots for
 * every target the CLI reports as a module (aws, gcp, and azure once its
 * module lands). No cloud credentials are used and no cloud resource is
 * created: terraform runs only `fmt -check`, `init -backend=false` and
 * `validate`; helm runs only `lint` and `template`.
 *
 * Usage: node scripts/acceptance-deploy.mjs [--require-tools] [--skip-terraform] [--skip-helm]
 *   --require-tools   fail (exit 2) when terraform/tofu or helm is not on PATH
 *
 * Prerequisite: `npm run build` (dist/cli/main.js).
 */

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "dist", "cli", "main.js");
const args = new Set(process.argv.slice(2));
const requireTools = args.has("--require-tools");
const skipTerraform = args.has("--skip-terraform");
const skipHelm = args.has("--skip-helm");

const DIGEST = `sha256:${"a".repeat(64)}`;
const MASTER_KEY = "acceptance-not-a-secret-0123456789abcdef0123456789abcdef";
const CLUSTER = "dirgha-accept";

const CLOUDS = {
  aws: {
    region: "us-east-1",
    module: "deploy/terraform/aws-eks",
    provisioner: "ebs.csi.aws.com",
    storageSuffix: "-gp3",
    storageClass: `${CLUSTER}-gp3`,
    keyStage: "release",
    extra: [],
  },
  gcp: {
    region: "us-central1",
    module: "deploy/terraform/gcp-gke",
    provisioner: "pd.csi.storage.gke.io",
    storageSuffix: "-pd",
    storageClass: `${CLUSTER}-pd`,
    keyStage: "cluster",
    extra: ["--project-id", "dirgha-accept-123"],
  },
  azure: {
    region: "eastus",
    module: "deploy/terraform/azure-aks",
    provisioner: "disk.csi.azure.com",
    storageSuffix: "-azure-disk",
    storageClass: `${CLUSTER}-azure-disk`,
    keyStage: "cluster",
    extra: [],
  },
};

if (!existsSync(CLI)) {
  console.error(`acceptance-deploy: ${CLI} is missing; run \`npm run build\` first`);
  process.exit(2);
}

const work = mkdtempSync(join(ROOT, ".acceptance-deploy-"));
const tfCache = join(work, "tf-plugin-cache");
mkdirSync(tfCache, { recursive: true });
const env = {
  ...process.env,
  TF_IN_AUTOMATION: "1",
  CHECKPOINT_DISABLE: "1",
  TF_PLUGIN_CACHE_DIR: process.env.TF_PLUGIN_CACHE_DIR || tfCache,
  ACCEPTANCE_MASTER_KEY: MASTER_KEY,
};
let passed = 0;
const skipped = [];

function fail(message, detail = "") {
  console.error(`\n[acceptance-deploy] FAIL: ${message}`);
  if (detail.trim()) console.error(detail.trim().split("\n").slice(-25).join("\n"));
  rmSync(work, { recursive: true, force: true });
  process.exit(1);
}

function step(message) {
  console.log(`\n[acceptance-deploy] ${message}`);
}

function ok(message) {
  passed += 1;
  console.log(`  ok: ${message}`);
}

function run(cmd, cmdArgs, opts = {}) {
  return spawnSync(cmd, cmdArgs, { cwd: opts.cwd ?? ROOT, env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}

function mustRun(cmd, cmdArgs, opts = {}) {
  const r = run(cmd, cmdArgs, opts);
  if (r.error || r.status !== 0) {
    fail(`${cmd} ${cmdArgs.join(" ")} exited ${r.status ?? "error"}`, `${r.stdout ?? ""}\n${r.stderr ?? ""}`);
  }
  return r;
}

function which(bin) {
  for (const candidate of [bin]) {
    const r = spawnSync("sh", ["-c", `command -v ${candidate}`], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim().split("\n")[0];
  }
  return null;
}

function assertIncludes(text, needle, where) {
  if (!text.includes(needle)) fail(`${where} does not contain ${JSON.stringify(needle)}`);
}

try {
  step("targets reported by the CLI");
  const listed = mustRun(process.execPath, [CLI, "deploy", "--list-targets", "--json"]);
  const targets = JSON.parse(listed.stdout).data.targets;
  const moduleTargets = targets.filter((t) => t.status === "module").map((t) => t.id);
  for (const id of moduleTargets) {
    if (!CLOUDS[id]) fail(`no acceptance contract for module target ${id}`);
  }
  if (!moduleTargets.includes("aws")) fail("aws must be a module target");
  ok(`module targets: ${moduleTargets.join(", ")}`);

  step("render each target with the real CLI (never applies)");
  for (const id of moduleTargets) {
    const cloud = CLOUDS[id];
    const outDir = join(work, id);
    const render = run(process.execPath, [
      CLI, "deploy", "--target", id,
      "--cluster-name", CLUSTER, "--region", cloud.region, "--namespace", "dirgha",
      ...cloud.extra,
      "--image-digest", DIGEST, "--master-key-env", "ACCEPTANCE_MASTER_KEY",
      "--render", "--out", outDir, "--json",
    ]);
    if (render.status !== 0) fail(`render ${id} exited ${render.status}`, `${render.stdout}\n${render.stderr}`);
    if (`${render.stdout}${render.stderr}`.includes(MASTER_KEY)) fail(`render ${id} echoed the master key`);
    const envelope = JSON.parse(render.stdout);
    if (!envelope.ok) fail(`render ${id} returned ok=false`, render.stdout);
    for (const rel of ["cluster/main.tf", "cluster/variables.tf", "cluster/terraform.tfvars", "release/main.tf", "release/variables.tf", "release/terraform.tfvars", "README.md"]) {
      if (!existsSync(join(outDir, rel))) fail(`render ${id} did not write ${rel}`);
    }
    const cluster = readFileSync(join(outDir, "cluster", "main.tf"), "utf8");
    const release = readFileSync(join(outDir, "release", "main.tf"), "utf8");
    const clusterSource = relative(join(outDir, "cluster"), join(ROOT, cloud.module)).split(sep).join("/");
    const releaseSource = relative(join(outDir, "release"), join(ROOT, "deploy", "terraform", "dirgha-release")).split(sep).join("/");
    assertIncludes(cluster, `source = "${clusterSource}"`, `${id} cluster/main.tf`);
    assertIncludes(cluster, "module \"cluster\"", `${id} cluster/main.tf`);
    assertIncludes(release, `source = "${releaseSource}"`, `${id} release/main.tf`);
    assertIncludes(release, "module \"release\"", `${id} release/main.tf`);
    assertIncludes(release, cloud.provisioner, `${id} release/main.tf`);
    assertIncludes(release, `var.cluster_name}${cloud.storageSuffix}"`, `${id} release/main.tf`);
    if (process.platform !== "win32") {
      const mode = statSync(join(outDir, cloud.keyStage, "terraform.tfvars")).mode & 0o777;
      if (mode !== 0o600) fail(`${id} ${cloud.keyStage}/terraform.tfvars mode is ${mode.toString(8)}, expected 600`);
    }
    ok(`${id}: rendered two stages, provisioner ${cloud.provisioner}, key never echoed`);
  }

  const tf = skipTerraform ? null : which("terraform") || which("tofu");
  if (!tf) {
    const note = "terraform/tofu not on PATH; skipped fmt/validate";
    if (requireTools && !skipTerraform) fail(note);
    skipped.push(note);
    console.log(`\n[acceptance-deploy] SKIP: ${note}`);
  } else {
    const tfVersion = mustRun(tf, ["version"]).stdout.trim().split("\n")[0];
    step(`terraform fmt + validate (${tfVersion})`);
    mustRun(tf, ["fmt", "-check", "-recursive", "deploy/terraform"]);
    ok("terraform fmt -check -recursive deploy/terraform");
    const modulesDir = join(work, "modules");
    mkdirSync(modulesDir, { recursive: true });
    for (const entry of readdirSync(join(ROOT, "deploy", "terraform"), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const src = join(ROOT, "deploy", "terraform", entry.name);
      if (!readdirSync(src).some((f) => f.endsWith(".tf"))) continue;
      const dest = join(modulesDir, entry.name);
      mkdirSync(dest, { recursive: true });
      for (const f of readdirSync(src)) {
        if (f.endsWith(".tf") || f === "README.md") writeFileSync(join(dest, f), readFileSync(join(src, f)));
      }
      mustRun(tf, ["fmt", "-check", "-recursive"], { cwd: dest });
      mustRun(tf, ["init", "-backend=false", "-input=false", "-no-color"], { cwd: dest });
      mustRun(tf, ["validate", "-no-color"], { cwd: dest });
      ok(`module ${entry.name}: fmt + validate`);
    }
    for (const id of moduleTargets) {
      for (const stage of ["cluster", "release"]) {
        const dir = join(work, id, stage);
        mustRun(tf, ["fmt", "-check", "-recursive"], { cwd: dir });
        mustRun(tf, ["init", "-backend=false", "-input=false", "-no-color"], { cwd: dir });
        mustRun(tf, ["validate", "-no-color"], { cwd: dir });
        ok(`${id}/${stage}: fmt + init + validate`);
      }
    }
  }

  const helm = skipHelm ? null : which("helm");
  if (!helm) {
    const note = "helm not on PATH; skipped lint and per-cloud dry-run template";
    if (requireTools && !skipHelm) fail(note);
    skipped.push(note);
    console.log(`\n[acceptance-deploy] SKIP: ${note}`);
  } else {
    const helmVersion = mustRun(helm, ["version", "--short"]).stdout.trim();
    step(`helm lint + per-cloud dry-run template (${helmVersion})`);
    mustRun(helm, ["lint", "deploy/helm/dirgha"]);
    mustRun(helm, ["lint", "deploy/helm/dirgha", "-f", "deploy/helm/dirgha/values-enterprise.yaml"]);
    ok("helm lint (default and enterprise values)");
    for (const id of moduleTargets) {
      const cloud = CLOUDS[id];
      const values = `replicaCount: 1
image:
  repository: ghcr.io/dirgha/control-plane
  digest: ${DIGEST}
persistence:
  enabled: true
  size: 20Gi
  storageClass: ${cloud.storageClass}
secrets:
  create: false
  masterKey:
    secretName: dirgha-master-key
    key: master-key
orgPolicyLock:
  enabled: true
  policy:
    locked: true
    profile: enterprise
    lokahi:
      mode: enforce
      failClosed: true
networkPolicy:
  enabled: true
`;
      const valuesPath = join(work, id, "helm-values.yaml");
      writeFileSync(valuesPath, values);
      const rendered = mustRun(helm, ["template", "dirgha", "deploy/helm/dirgha", "--namespace", "dirgha", "-f", valuesPath]).stdout;
      assertIncludes(rendered, `image: ghcr.io/dirgha/control-plane@${DIGEST}`, `${id} helm template`);
      assertIncludes(rendered, `storageClassName: ${cloud.storageClass}`, `${id} helm template`);
      assertIncludes(rendered, "name: dirgha-master-key", `${id} helm template`);
      assertIncludes(rendered, "DIRGHA_ORG_POLICY", `${id} helm template`);
      assertIncludes(rendered, "kind: ConfigMap", `${id} helm template`);
      ok(`${id}: helm template pins the digest, StorageClass ${cloud.storageClass}, policy lock and master-key Secret`);
    }
  }

  console.log(`\n[acceptance-deploy] PASS ${passed} checks; targets: ${moduleTargets.join(", ")}${skipped.length ? `; skipped: ${skipped.join("; ")}` : ""}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
