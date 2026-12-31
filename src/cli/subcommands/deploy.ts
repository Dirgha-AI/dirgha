/**
 * `dirgha deploy` — one-command deployment planner for self-hosted targets.
 *
 *   dirgha deploy --target <aws|gcp|azure|cerebrium> [options]
 *   dirgha deploy --list-targets [--json]
 *
 * The CLI never creates cloud resources. It validates the request, prints a
 * plan, and for `aws`, `gcp` and `azure` renders two Terraform stages:
 * `cluster/` (the `deploy/terraform/aws-eks`, `gcp-gke` or `azure-aks`
 * cluster module) and `release/` (the `deploy/terraform/dirgha-release`
 * module: the Helm release of `deploy/helm/dirgha`, control plane + policy
 * gate). Applying stays with the operator; `--terraform-plan` plans the
 * cluster stage only, because the release stage reads the cluster the
 * operator applies first.
 *
 * Options:
 *   --target <t>             aws | gcp | azure | cerebrium
 *   --cluster-name <n>       cluster / release prefix (default: dirgha)
 *   --region <r>             target region (default: the target's default)
 *   --namespace <ns>         Kubernetes namespace (default: dirgha)
 *   --project-id <id>        GCP project id (gcp only; empty uses the provider default)
 *   --subscription-id <id>   Azure subscription id (azure only; empty uses the provider default)
 *   --image-digest <d>       sha256:<64 hex> pin for the control-plane image
 *   --master-key-env <VAR>   env var holding DIRGHA_MASTER_KEY for the render
 *   --master-key-secret <s>  pre-existing master-key Secret name in --namespace
 *   --existing-namespace     the namespace already exists; do not create it
 *   --profile <p>            enterprise (default; fail-closed policy lock) | default
 *   --out <dir>              render directory (default: dirgha-deploy/<target>)
 *   --ref <git-ref>          module git ref when not in a repo checkout (default: main)
 *   --render                 write the Terraform root to --out (refuses to overwrite)
 *   --force                  allow --render to overwrite files in --out
 *   --terraform-plan         render, then run `terraform init/plan` in cluster/ (never apply)
 *   --list-targets           print the target table
 *   --json                   one JSON envelope on stdout
 *
 * Exit codes: 0 plan/rendered; 2 usage error, existing file without --force,
 * an unsupported target for the requested action; a non-zero `terraform`
 * exit code is passed through.
 */

import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { stdout, stderr } from "node:process";
import { spawnSync } from "node:child_process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import { emitJson, fail, ok } from "../json.js";
import {
  DEPLOY_TARGETS,
  DEPLOY_TARGET_IDS,
  RELEASE_MODULE_PATH,
  buildDeployPlan,
  renderTerraformRoot,
  resolveDeployRequest,
  resolveModuleSource,
  type DeployPlan,
  type DeployRequest,
  type RenderedFile,
} from "../../deploy/targets.js";

function printDeployHelp(): void {
  stdout.write(`Usage: dirgha deploy --target <aws|gcp|azure|cerebrium> [options]

Plan a self-hosted Dirgha deployment. Never creates cloud resources: it
prints the plan and, for aws, gcp and azure, renders two Terraform stages:
cluster/ (deploy/terraform/aws-eks | gcp-gke | azure-aks) and release/
(deploy/terraform/dirgha-release, the deploy/helm/dirgha chart: control plane
+ policy gate).

Options:
  --target <t>             aws | gcp | azure | cerebrium
  --cluster-name <n>       cluster / release prefix (default: dirgha)
  --region <r>             target region (default: per target)
  --namespace <ns>         Kubernetes namespace (default: dirgha)
  --project-id <id>        GCP project id (gcp only; empty uses the provider default)
  --subscription-id <id>   Azure subscription id (azure only; empty uses the provider default)
  --image-digest <d>       sha256:<64 hex> pin for the control-plane image
  --master-key-env <VAR>   env var holding DIRGHA_MASTER_KEY for the render
  --master-key-secret <s>  pre-existing master-key Secret name in --namespace
  --existing-namespace     the namespace already exists; do not create it
  --profile <p>            enterprise (default) | default
  --out <dir>              render directory (default: dirgha-deploy/<target>)
  --ref <git-ref>          module git ref outside a repo checkout (default: main)
  --render                 write the Terraform root; refuses to overwrite
  --force                  allow --render to overwrite files in --out
  --terraform-plan         render, then run terraform init/plan in cluster/ (never apply)
  --list-targets           print the target table
  --json                   one JSON envelope on stdout

Exit codes: 0 planned/rendered; 2 usage error or unsupported action.

Examples:
  dirgha deploy --target aws --render
  MASTER_KEY=$(openssl rand -hex 32) dirgha deploy --target gcp \\
    --project-id my-project --image-digest sha256:<digest> \\
    --master-key-env MASTER_KEY --render
  dirgha deploy --target azure --subscription-id <subscription-guid> \\
    --image-digest sha256:<digest> --master-key-env MASTER_KEY --render
  dirgha deploy --target cerebrium --json
`);
}

function printTargets(asJson: boolean): number {
  const rows = DEPLOY_TARGET_IDS.map((id) => DEPLOY_TARGETS[id]);
  if (asJson) {
    emitJson(ok({ targets: rows }));
    return 0;
  }
  const lines = rows.map(
    (t) =>
      `  ${t.id.padEnd(10)} ${t.status.padEnd(8)} ${t.label.padEnd(30)} ${t.defaultRegion.padEnd(12)} ${t.docPath}`,
  );
  stdout.write(`Deploy targets:\n${lines.join("\n")}\n`);
  return 0;
}

function printPlan(plan: DeployPlan): void {
  const out: string[] = [];
  out.push("Deploy plan (dry run — nothing is created)");
  out.push(`  target    : ${plan.target} (${plan.label}) — ${plan.status}`);
  out.push(
    `  cluster   : ${plan.cluster.name} in ${plan.cluster.region}, namespace ${plan.cluster.namespace}`,
  );
  out.push(
    `  release   : ${plan.release.name} from ${plan.release.chart} ${plan.release.chartVersion}` +
      `, image ${plan.release.imagePinned ? plan.release.imageDigest : "(not pinned)"}` +
      `, profile ${plan.release.profile}, master key ${plan.release.masterKey}`,
  );
  if (plan.terraform) {
    out.push(`  terraform : ${plan.terraform.modules.join(" + ")} -> ${plan.terraform.outDir}`);
  }
  out.push(`  docs      : ${plan.docs}`);
  if (plan.resources.length > 0) {
    out.push("  resources:");
    for (const r of plan.resources) out.push(`    - ${r}`);
  }
  if (plan.warnings.length > 0) {
    out.push("  notes:");
    for (const w of plan.warnings) out.push(`    ! ${w}`);
  }
  out.push("  next:");
  for (const s of plan.steps) out.push(`    - ${s.step}\n      $ ${s.command}`);
  stdout.write(`${out.join("\n")}\n`);
}

function printRenderSummary(files: string[], outDir: string): void {
  stdout.write(
    `Rendered ${files.length} files to ${outDir}: ${files.join(", ")}\n` +
      `Next: cd ${outDir}/cluster && terraform init -input=false && terraform plan -input=false && terraform apply\n` +
      `Then: cd ${outDir}/release && terraform init -input=false && terraform plan -input=false && terraform apply\n`,
  );
}

class RenderConflictError extends Error {
  constructor(public readonly existing: string[]) {
    super(
      `refusing to overwrite existing files in the render directory: ${existing.join(", ")} (pass --force to overwrite)`,
    );
  }
}

interface RenderInputs {
  outDir: string;
  cwd: string;
  force: boolean;
  masterKey: string | null;
}

function renderTo(request: DeployRequest, inputs: RenderInputs): string[] {
  const modulePath = DEPLOY_TARGETS[request.target].modulePath;
  if (!modulePath) throw new Error(`--target ${request.target} has no Terraform module to render`);
  const clusterSource = resolveModuleSource(
    inputs.cwd,
    modulePath,
    request.ref,
    join(inputs.outDir, "cluster"),
    (rel) => existsSync(resolve(inputs.cwd, rel)),
  );
  const releaseSource = resolveModuleSource(
    inputs.cwd,
    RELEASE_MODULE_PATH,
    request.ref,
    join(inputs.outDir, "release"),
    (rel) => existsSync(resolve(inputs.cwd, rel)),
  );
  const files: RenderedFile[] = renderTerraformRoot(request, {
    clusterSource,
    releaseSource,
    masterKey: inputs.masterKey,
  });
  const existing = files.filter((f) => existsSync(join(inputs.outDir, f.name))).map((f) => f.name);
  if (existing.length > 0 && !inputs.force) throw new RenderConflictError(existing);
  for (const f of files) {
    const target = join(inputs.outDir, f.name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, f.content, { encoding: "utf-8", mode: f.mode });
    if (f.mode !== undefined && process.platform !== "win32") chmodSync(target, f.mode);
  }
  return files.map((f) => f.name);
}

function terraformBinary(): string | null {
  for (const bin of ["terraform", "tofu"]) {
    const probe = spawnSync(bin, ["version"], { stdio: "ignore" });
    if (!probe.error && probe.status === 0) return bin;
  }
  return null;
}

export const deploySubcommand: Subcommand = {
  name: "deploy",
  description: "Plan a self-hosted deployment target (aws EKS, gcp GKE and azure AKS modules + Helm; cerebrium spec)",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const parsed = parseFlags(argv);
    const f = parsed.flags;
    const asJson = f.json === true;

    if (f.help === true || f.h === true || parsed.positionals[0] === "help") {
      printDeployHelp();
      return 0;
    }
    if (f["list-targets"] === true) return printTargets(asJson);

    if (f.apply === true) {
      const message =
        "dirgha deploy never applies: review the rendered Terraform and run `terraform apply` yourself";
      if (asJson) emitJson(fail("FORBIDDEN", message));
      else stderr.write(`${message}\n`);
      return 2;
    }

    const result = resolveDeployRequest({
      target: typeof f.target === "string" ? f.target : undefined,
      clusterName: typeof f["cluster-name"] === "string" ? f["cluster-name"] : undefined,
      region: typeof f.region === "string" ? f.region : undefined,
      namespace: typeof f.namespace === "string" ? f.namespace : undefined,
      imageDigest: typeof f["image-digest"] === "string" ? f["image-digest"] : undefined,
      outDir: typeof f.out === "string" ? f.out : undefined,
      ref: typeof f.ref === "string" ? f.ref : undefined,
      masterKeySecret: typeof f["master-key-secret"] === "string" ? f["master-key-secret"] : undefined,
      masterKeyEnv: typeof f["master-key-env"] === "string" ? f["master-key-env"] : undefined,
      projectId: typeof f["project-id"] === "string" ? f["project-id"] : undefined,
      subscriptionId: typeof f["subscription-id"] === "string" ? f["subscription-id"] : undefined,
      existingNamespace: f["existing-namespace"] === true,
      profile: typeof f.profile === "string" ? f.profile : undefined,
      cwd: ctx.cwd,
    });
    if (!result.ok) {
      if (asJson) emitJson(fail("INVALID_ARGUMENT", result.error));
      else stderr.write(`${result.error}\nRun \`dirgha deploy --help\` for usage.\n`);
      return result.code;
    }

    const request = result.request;
    const plan = buildDeployPlan(request);
    const wantsRender = f.render === true || f["terraform-plan"] === true;
    const wantsTerraformPlan = f["terraform-plan"] === true;
    const outDir = resolve(ctx.cwd, request.outDir);

    if (wantsRender && DEPLOY_TARGETS[request.target].modulePath === null) {
      const message = `--target ${request.target} has no Terraform module to render (${DEPLOY_TARGETS[request.target].status})`;
      if (asJson) emitJson(fail("INVALID_ARGUMENT", message, `see ${plan.docs}`));
      else stderr.write(`${message}\nSee ${plan.docs}.\n`);
      return 2;
    }

    let masterKey: string | null = null;
    if (request.masterKeyEnv) {
      const value = process.env[request.masterKeyEnv];
      if (!value) {
        const message = `--master-key-env ${request.masterKeyEnv} is not set (or is empty)`;
        if (asJson) emitJson(fail("INVALID_ARGUMENT", message));
        else stderr.write(`${message}\n`);
        return 2;
      }
      masterKey = value;
    }

    let renderedFiles: string[] = [];
    if (wantsRender) {
      try {
        renderedFiles = renderTo(request, {
          outDir,
          cwd: ctx.cwd,
          force: f.force === true,
          masterKey,
        });
      } catch (err) {
        if (err instanceof RenderConflictError) {
          if (asJson) emitJson(fail("CONFLICT", err.message, "pass --force to overwrite"));
          else stderr.write(`${err.message}\n`);
          return 2;
        }
        throw err;
      }
    }

    if (wantsTerraformPlan) {
      const clusterDir = join(outDir, "cluster");
      const bin = terraformBinary();
      if (!bin) {
        const message =
          "terraform (or tofu) is not on PATH; the Terraform root was rendered but not planned";
        if (asJson) {
          emitJson(
            fail(
              "ENGINE_UNAVAILABLE",
              message,
              `cd ${clusterDir} && terraform init && terraform plan`,
            ),
          );
        } else {
          stderr.write(`${message}\n`);
          printRenderSummary(renderedFiles, outDir);
        }
        return 2;
      }
      for (const args of [
        ["init", "-input=false"],
        ["plan", "-input=false"],
      ]) {
        if (asJson) {
          const run = spawnSync(bin, args, { cwd: clusterDir, encoding: "utf-8" });
          if (run.stdout) stderr.write(run.stdout);
          if (run.stderr) stderr.write(run.stderr);
          if (run.status !== 0) {
            const code = run.status ?? 1;
            emitJson(fail("INTERNAL", `${bin} ${args.join(" ")} exited ${code}`));
            return code;
          }
        } else {
          const run = spawnSync(bin, args, { cwd: clusterDir, stdio: "inherit" });
          if (run.status !== 0) return run.status ?? 1;
        }
      }
      if (!asJson) {
        stdout.write(
          `Planned the cluster stage in ${clusterDir}. After applying it, plan the release stage in ${join(outDir, "release")}.\n`,
        );
      }
    }

    if (asJson) {
      emitJson(
        ok({
          ...plan,
          rendered: renderedFiles,
          outDir: renderedFiles.length > 0 ? outDir : null,
        }),
      );
      return 0;
    }
    printPlan(plan);
    if (renderedFiles.length > 0) printRenderSummary(renderedFiles, outDir);
    return 0;
  },
};
