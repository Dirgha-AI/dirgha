import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type {
  MethodParams,
  MethodResults,
  Project,
  SkillDetail,
  SkillInfo,
} from "../../generated/app-server";
import type { ClientRuntime, RpcMethod } from "../../rpc/contracts";
import { SkillsPage } from "./SkillsPage";
import type { SkillScanFields, SkillScanFinding } from "./skillPresentation";

type SkillWithScan = SkillInfo & SkillScanFields;
type SkillDetailWithScan = SkillDetail & SkillScanFields;

const FINDING: SkillScanFinding = {
  ruleId: "no-shell-true",
  severity: "high",
  file: "SKILL.md",
  line: 12,
  message: "Runs a shell command",
};

function skillInfo(overrides: SkillScanFields = {}): SkillWithScan {
  return {
    id: "sk_0123456789abcdef01234567",
    name: "review",
    description: "Reviews code.",
    allowedTools: [],
    scope: "project",
    sourceRoot: "agents",
    source: "project:agents",
    location: "project/.agents/skills/review",
    originKind: "local",
    originLabel: "project:agents",
    providerKind: "local",
    providerId: "local",
    packageId: "sk_0123456789abcdef01234567",
    status: "active",
    enabled: true,
    selectable: true,
    revision: `sha256:${"a".repeat(64)}`,
    byteSize: 100,
    shadowedBy: null,
    error: null,
    displayName: null,
    shortDescription: null,
    iconSmall: null,
    iconLarge: null,
    brandColor: null,
    defaultPrompt: null,
    allowImplicitInvocation: true,
    configurableScopes: ["project", "user"],
    deletable: true,
    ...overrides,
  };
}

function skillDetail(overrides: SkillScanFields = {}): SkillDetailWithScan {
  const { id: _id, ...info } = skillInfo(overrides);
  return {
    ...info,
    id: _id,
    instructions: "Do the review.",
    truncated: false,
  };
}

class SkillsRuntime {
  constructor(
    private readonly info: SkillWithScan,
    private readonly detail: SkillDetailWithScan,
  ) {}

  async request<M extends RpcMethod>(
    method: M,
    _params: MethodParams[M],
  ): Promise<MethodResults[M]> {
    if (method === "skills/list") {
      return {
        skills: [this.info],
        warnings: [],
        catalogRevision: `sha256:${"b".repeat(64)}`,
        authoringSkillId: null,
      } as unknown as MethodResults[M];
    }
    if (method === "skill/read") {
      return { skill: this.detail } as MethodResults[M];
    }
    throw new Error(`Unexpected method: ${method}`);
  }

  async onNotification() {
    return () => undefined;
  }

  async pickDirectory() {
    return null;
  }
}

const project = {
  id: "proj_skills_page_test",
  displayName: "Demo",
  canonicalPath: "D:/demo",
} as Project;

function renderPage(scan: SkillScanFields) {
  const runtime = new SkillsRuntime(
    skillInfo(scan),
    skillDetail(scan),
  ) as unknown as ClientRuntime;
  return render(
    <SkillsPage
      runtime={runtime}
      project={project}
      onCreateSkill={async () => undefined}
    />,
  );
}

describe("SkillsPage scan verdict display", () => {
  beforeAll(() => {
    initI18n();
    __setLocaleForTests("en");
  });
  afterEach(() => {
    cleanup();
  });

  it("shows no scan pill for the local DTOs that carry no scan fields", async () => {
    renderPage({});
    expect(await screen.findByText("Reviews code.")).toBeTruthy();
    expect(screen.queryByText("Not scanned")).toBeNull();
    expect(screen.queryByText("Clean")).toBeNull();
    expect(screen.queryByText(/finding/)).toBeNull();
  });

  it("shows the findings pill in the row and the findings list in the detail", async () => {
    renderPage({
      scanVerdict: "findings",
      scanFindings: [FINDING, FINDING],
      scanAt: "2026-12-07T09:00:00.000Z",
      scanTruncated: false,
    });
    expect(await screen.findByText("2 finding(s)")).toBeTruthy();

    fireEvent.click(screen.getByText("review"));
    expect(await screen.findByText("2 scan finding(s)")).toBeTruthy();
    expect(
      screen.getAllByText(/high · no-shell-true · SKILL\.md:12 — Runs a shell command/),
    ).toHaveLength(2);
    expect(screen.getByText("2026-12-07T09:00:00.000Z")).toBeTruthy();
  });

  it("caps the findings list and states how many were cut", async () => {
    const findings = Array.from({ length: 25 }, (_, index) => ({
      ...FINDING,
      message: `Finding ${index + 1}`,
    }));
    renderPage({ scanVerdict: "findings", scanFindings: findings });
    expect(await screen.findByText("25 finding(s)")).toBeTruthy();

    fireEvent.click(screen.getByText("review"));
    expect(
      await screen.findByText("Showing the first 20 of 25 findings."),
    ).toBeTruthy();
    expect(screen.getByText(/Finding 20/)).toBeTruthy();
    expect(screen.queryByText(/Finding 25/)).toBeNull();
  });

  it("shows the error pill, the scanner's own error, and the truncation note", async () => {
    renderPage({
      scanVerdict: "error",
      scanFindings: [],
      scanError: "arniko exited 2: boom",
      scanTruncated: true,
    });
    expect(await screen.findByText("Error")).toBeTruthy();

    fireEvent.click(screen.getByText("review"));
    expect(await screen.findByText("arniko exited 2: boom")).toBeTruthy();
    expect(
      screen.getByText("The scanner truncated the findings list."),
    ).toBeTruthy();
  });
});
