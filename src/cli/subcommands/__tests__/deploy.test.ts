import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deploySubcommand } from "../deploy.js";
import {
  buildDeployPlan,
  renderAwsTerraformRoot,
  resolveAwsModuleSource,
  resolveDeployRequest,
} from "../../../deploy/targets.js";
import { capture } from "./capture-stdio.js";

const DIGEST = `sha256:${"a".repeat(64)}`;

async function workdir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "dirgha-deploy-cli-"));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("deploy request validation", () => {
  it("fills defaults for a valid target", () => {
    const r = resolveDeployRequest({ target: "aws", cwd: "/tmp" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.request).toMatchObject({
      target: "aws",
      clusterName: "dirgha",
      region: "us-east-1",
      namespace: "dirgha",
      imageDigest: "",
      outDir: "dirgha-deploy/aws",
    });
  });

  it("rejects a missing or unknown target", () => {
    expect(resolveDeployRequest({ cwd: "/tmp" })).toMatchObject({ ok: false, code: 2 });
    const unknown = resolveDeployRequest({ target: "heroku", cwd: "/tmp" });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error).toContain("unknown --target");
  });

  it("rejects a malformed digest, cluster name and namespace", () => {
    expect(resolveDeployRequest({ target: "aws", imageDigest: "sha256:abc", cwd: "/tmp" }).ok).toBe(false);
    expect(resolveDeployRequest({ target: "aws", imageDigest: `sha256:${"A".repeat(64)}`, cwd: "/tmp" }).ok).toBe(false);
    expect(resolveDeployRequest({ target: "aws", clusterName: "-bad", cwd: "/tmp" }).ok).toBe(false);
    expect(resolveDeployRequest({ target: "aws", namespace: "Bad_NS", cwd: "/tmp" }).ok).toBe(false);
    expect(resolveDeployRequest({ target: "aws", imageDigest: DIGEST, cwd: "/tmp" }).ok).toBe(true);
  });
});

describe("deploy plan", () => {
  it("plans the aws EKS target around the shared chart", () => {
    const r = resolveDeployRequest({ target: "aws", imageDigest: DIGEST, clusterName: "dirgha-prod", cwd: "/tmp" });
    if (!r.ok) throw new Error(r.error);
    const plan = buildDeployPlan(r.request);
    expect(plan.dryRun).toBe(true);
    expect(plan.status).toBe("module");
    expect(plan.terraform?.module).toBe("deploy/terraform/aws-eks");
    expect(plan.release.chart).toBe("deploy/helm/dirgha");
    expect(plan.release.imagePinned).toBe(true);
    expect(plan.resources.join("\n")).toContain("helm_release: dirgha");
    expect(plan.warnings.join("\n")).toContain("terraform apply creates billable AWS resources");
  });

  it("warns when the image digest is not pinned", () => {
    const r = resolveDeployRequest({ target: "aws", cwd: "/tmp" });
    if (!r.ok) throw new Error(r.error);
    const plan = buildDeployPlan(r.request);
    expect(plan.release.imagePinned).toBe(false);
    expect(plan.warnings.join("\n")).toContain("no --image-digest");
  });

  it("marks gcp, azure and cerebrium as not-yet-modules", () => {
    for (const target of ["gcp", "azure"]) {
      const r = resolveDeployRequest({ target, cwd: "/tmp" });
      if (!r.ok) throw new Error(r.error);
      const plan = buildDeployPlan(r.request);
      expect(plan.status).toBe("roadmap");
      expect(plan.terraform).toBeNull();
    }
    const c = resolveDeployRequest({ target: "cerebrium", cwd: "/tmp" });
    if (!c.ok) throw new Error(c.error);
    const cplan = buildDeployPlan(c.request);
    expect(cplan.status).toBe("spec");
    expect(cplan.docs).toBe("docs/deploy/cerebrium-adapter.md");
  });
});

describe("terraform root rendering", () => {
  it("prefers a local checkout and falls back to the pinned git source", () => {
    expect(resolveAwsModuleSource("/repo", "main", () => true)).toBe("./deploy/terraform/aws-eks");
    expect(resolveAwsModuleSource("/elsewhere", "v2.1.4", () => false)).toBe(
      "git::https://github.com/Dirgha-AI/dirgha.git//deploy/terraform/aws-eks?ref=v2.1.4",
    );
  });

  it("renders main.tf, variables.tf and terraform.tfvars", () => {
    const r = resolveDeployRequest({
      target: "aws",
      clusterName: "dirgha-prod",
      region: "eu-west-1",
      imageDigest: DIGEST,
      cwd: "/tmp",
    });
    if (!r.ok) throw new Error(r.error);
    const files = renderAwsTerraformRoot(r.request, "git::https://example.invalid//mod?ref=main");
    const byName = Object.fromEntries(files.map((f) => [f.name, f.content]));
    expect(Object.keys(byName).sort()).toEqual(["main.tf", "terraform.tfvars", "variables.tf"]);
    expect(byName["main.tf"]).toContain('source = "git::https://example.invalid//mod?ref=main"');
    expect(byName["main.tf"]).toContain("module.dirgha.plan");
    expect(byName["terraform.tfvars"]).toContain('cluster_name = "dirgha-prod"');
    expect(byName["terraform.tfvars"]).toContain('region       = "eu-west-1"');
    expect(byName["terraform.tfvars"]).toContain(DIGEST);
  });
});

describe("dirgha deploy subcommand", () => {
  it("lists the four targets as JSON", async () => {
    const dir = await workdir();
    const { code, out } = await capture(() =>
      deploySubcommand.run(["--list-targets", "--json"], { cwd: dir }),
    );
    expect(code).toBe(0);
    const env = JSON.parse(out) as { ok: boolean; data: { targets: Array<{ id: string }> } };
    expect(env.ok).toBe(true);
    expect(env.data.targets.map((t) => t.id)).toEqual(["aws", "gcp", "azure", "cerebrium"]);
  });

  it("renders the aws root into --out and reports the files", async () => {
    const dir = await workdir();
    const outDir = join(dir, "out");
    const { code, out } = await capture(() =>
      deploySubcommand.run(
        ["--target", "aws", "--render", "--out", outDir, "--cluster-name", "dirgha-prod", "--image-digest", DIGEST, "--json"],
        { cwd: dir },
      ),
    );
    expect(code).toBe(0);
    const env = JSON.parse(out) as {
      ok: boolean;
      data: { rendered: string[]; outDir: string; terraform: { module: string } };
    };
    expect(env.ok).toBe(true);
    expect(env.data.rendered.sort()).toEqual(["main.tf", "terraform.tfvars", "variables.tf"]);
    expect(existsSync(join(outDir, "main.tf"))).toBe(true);
    const main = await readFile(join(outDir, "main.tf"), "utf8");
    expect(main).toContain('module "dirgha"');
    expect(main).toContain("git::https://github.com/Dirgha-AI/dirgha.git//deploy/terraform/aws-eks?ref=main");
    const tfvars = await readFile(join(outDir, "terraform.tfvars"), "utf8");
    expect(tfvars).toContain('cluster_name = "dirgha-prod"');
  });

  it("uses a local module path when the repo checkout is the cwd", async () => {
    const dir = await workdir();
    await mkdir(join(dir, "deploy", "terraform", "aws-eks"), { recursive: true });
    const { code } = await capture(() =>
      deploySubcommand.run(["--target", "aws", "--render", "--out", join(dir, "out")], { cwd: dir }),
    );
    expect(code).toBe(0);
    const main = await readFile(join(dir, "out", "main.tf"), "utf8");
    expect(main).toContain('source = "${path.root}/deploy/terraform/aws-eks"');
  });

  it("refuses --apply", async () => {
    const dir = await workdir();
    const { code, out } = await capture(() =>
      deploySubcommand.run(["--target", "aws", "--apply", "--json"], { cwd: dir }),
    );
    expect(code).toBe(2);
    const env = JSON.parse(out) as { ok: boolean; error: { code: string } };
    expect(env.ok).toBe(false);
    expect(env.error.code).toBe("FORBIDDEN");
  });

  it("exits 2 on a missing target and on --render for a roadmap target", async () => {
    const dir = await workdir();
    const missing = await capture(() => deploySubcommand.run(["--json"], { cwd: dir }));
    expect(missing.code).toBe(2);
    expect(JSON.parse(missing.out).error.code).toBe("INVALID_ARGUMENT");

    const gcp = await capture(() =>
      deploySubcommand.run(["--target", "gcp", "--render", "--json"], { cwd: dir }),
    );
    expect(gcp.code).toBe(2);
    expect(JSON.parse(gcp.out).error.message).toContain("no Terraform module");
  });

  it("plans cerebrium without writing files", async () => {
    const dir = await workdir();
    const { code, out } = await capture(() =>
      deploySubcommand.run(["--target", "cerebrium", "--json"], { cwd: dir }),
    );
    expect(code).toBe(0);
    const env = JSON.parse(out) as { ok: boolean; data: { status: string; rendered: string[] } };
    expect(env.ok).toBe(true);
    expect(env.data.status).toBe("spec");
    expect(env.data.rendered).toEqual([]);
    expect(existsSync(join(dir, "dirgha-deploy"))).toBe(false);
  });

  it("prints a human plan and help", async () => {
    const dir = await workdir();
    const help = await capture(() => deploySubcommand.run(["--help"], { cwd: dir }));
    expect(help.code).toBe(0);
    expect(help.out).toContain("Usage: dirgha deploy");
    const plan = await capture(() =>
      deploySubcommand.run(["--target", "aws", "--cluster-name", "dirgha-prod"], { cwd: dir }),
    );
    expect(plan.code).toBe(0);
    expect(plan.out).toContain("Deploy plan (dry run");
    expect(plan.out).toContain("terraform : deploy/terraform/aws-eks");
  });
});
