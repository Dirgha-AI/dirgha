import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { SkillDto } from "./controlPlaneContract";
import { ControlPlaneClient, ControlPlaneError } from "./controlPlaneClient";
import { SkillsPanel } from "./SkillsPanel";
import { useSkills } from "./useControlPlane";

function skill(overrides: Partial<SkillDto> = {}): SkillDto {
  return {
    id: "skl_1",
    workspaceId: "wsp_1",
    name: "nightly-digest",
    trigger: "every morning summarise yesterday's traces",
    body: "Summarise yesterday's traces and post the digest.",
    enabled: true,
    createdAt: "2026-12-07T09:00:00.000Z",
    updatedAt: null,
    scanVerdict: null,
    scanFindings: null,
    scanAt: null,
    scanError: null,
    scanTruncated: false,
    ...overrides,
  };
}

function finding(index: number) {
  return {
    ruleId: `rule-${index}`,
    severity: "high",
    file: "SKILL.md",
    line: index,
    message: `finding ${index}`,
  };
}

function Harness({
  client,
  ready = true,
}: {
  client: ControlPlaneClient | null;
  ready?: boolean;
}) {
  const state = useSkills(client, "wsp_1", ready);
  return <SkillsPanel state={state} />;
}

function stubClient(overrides: Record<string, unknown>) {
  return {
    listSkills: vi.fn(async () => ({ skills: [] })),
    scanSkill: vi.fn(async () => ({ skill: skill() })),
    ...overrides,
  } as unknown as ControlPlaneClient;
}

describe("SkillsPanel", () => {
  beforeAll(() => {
    initI18n();
    __setLocaleForTests("en");
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("states the empty job when no skills are stored", async () => {
    render(<Harness client={stubClient({})} />);

    expect(await screen.findByText("No skills stored yet")).toBeTruthy();
    expect(screen.getByText(/Store a skill for this workspace/)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("renders a verdict pill per scan state, with the trigger title and scanned time", async () => {
    const longTrigger = "when the morning digest runs and yesterday's traces are ready to summarise";
    const rows = [
      skill({ id: "skl_clean", name: "clean-skill", trigger: longTrigger, scanVerdict: "clean", scanFindings: [], scanAt: "2026-12-07T10:00:00.000Z" }),
      skill({
        id: "skl_findings",
        name: "findings-skill",
        enabled: false,
        scanVerdict: "findings",
        scanFindings: [finding(1), finding(2)],
        scanAt: "2026-12-07T10:05:00.000Z",
      }),
      skill({
        id: "skl_error",
        name: "error-skill",
        scanVerdict: "error",
        scanFindings: [],
        scanAt: "2026-12-07T10:10:00.000Z",
        scanError: "scanner blew up",
      }),
      skill({ id: "skl_new", name: "unscanned-skill" }),
    ];
    render(
      <Harness
        client={stubClient({
          listSkills: vi.fn(async () => ({ skills: rows })),
        })}
      />,
    );

    expect(await screen.findByText("clean-skill")).toBeTruthy();
    expect(screen.getByText("Clean")).toBeTruthy();
    expect(screen.getByText("2 finding(s)")).toBeTruthy();
    expect(screen.getByText("Error")).toBeTruthy();
    expect(screen.getByText("scanner blew up")).toBeTruthy();
    expect(screen.getByText("Not scanned")).toBeTruthy();
    // Disabled pill for the findings row; "Enabled" appears as column header + pill.
    expect(screen.getByText("Disabled")).toBeTruthy();
    expect(screen.getAllByText("Enabled").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(new Date("2026-12-07T10:00:00.000Z").toLocaleString())).toBeTruthy();
    const truncated = screen.getByText(`${longTrigger.slice(0, 48)}…`);
    expect(truncated.closest("td")?.getAttribute("title")).toBe(longTrigger);
  });

  it("caps the findings list at the shared cap and says so", async () => {
    const findings = Array.from({ length: 25 }, (_, index) => finding(index + 1));
    render(
      <Harness
        client={stubClient({
          listSkills: vi.fn(async () => ({
            skills: [skill({ scanVerdict: "findings", scanFindings: findings })],
          })),
        })}
      />,
    );

    expect(await screen.findByText("25 finding(s)")).toBeTruthy();
    expect(screen.getByText(/finding 1$/)).toBeTruthy();
    expect(screen.queryByText(/finding 25$/)).toBeNull();
    expect(screen.getByText("Showing the first 20 of 25 findings.")).toBeTruthy();
  });

  it("replaces the row with the scanned DTO on scan success", async () => {
    const scanned = skill({
      scanVerdict: "clean",
      scanFindings: [],
      scanAt: "2026-12-07T11:00:00.000Z",
    });
    const scanSkill = vi.fn(async () => ({ skill: scanned }));
    render(
      <Harness
        client={stubClient({
          listSkills: vi.fn(async () => ({ skills: [skill()] })),
          scanSkill,
        })}
      />,
    );

    expect(await screen.findByText("nightly-digest")).toBeTruthy();
    expect(screen.getByText("Not scanned")).toBeTruthy();
    expect(screen.getByText("not scanned yet")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Scan now" }));

    await waitFor(() => expect(scanSkill).toHaveBeenCalledWith("wsp_1", "skl_1"));
    expect(await screen.findByText("Clean")).toBeTruthy();
    expect(screen.queryByText("Not scanned")).toBeNull();
    expect(screen.getByText(new Date("2026-12-07T11:00:00.000Z").toLocaleString())).toBeTruthy();
  });

  it("shows the server's 503 message verbatim as a banner and keeps the row", async () => {
    const scanSkill = vi.fn(async () => {
      throw new ControlPlaneError(
        "server",
        "Skill scanning is not configured on this server.",
        503,
        "skill_scan_not_configured",
      );
    });
    render(
      <Harness
        client={stubClient({
          listSkills: vi.fn(async () => ({ skills: [skill()] })),
          scanSkill,
        })}
      />,
    );

    expect(await screen.findByText("nightly-digest")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Scan now" }));

    expect(
      await screen.findByText("Skill scanning is not configured on this server."),
    ).toBeTruthy();
    expect(screen.getByText("nightly-digest")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Scan now" })).toBeTruthy();
  });

  it("shows the load error with a retry that reloads", async () => {
    const listSkills = vi
      .fn()
      .mockRejectedValueOnce(new ControlPlaneError("server", "skills exploded", 500))
      .mockResolvedValue({ skills: [] });
    render(<Harness client={stubClient({ listSkills })} />);

    expect(await screen.findByText("Skills are unavailable")).toBeTruthy();
    expect(screen.getByText("skills exploded")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("No skills stored yet")).toBeTruthy();
    expect(listSkills).toHaveBeenCalledTimes(2);
  });

  it("shows the honest not-connected panel and no fake rows when disconnected", async () => {
    render(<Harness client={null} ready={false} />);

    expect(screen.getByText("Skills need a control plane connection")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByRole("button", { name: "Scan now" })).toBeNull();
    expect(screen.queryByText("0 stored")).toBeNull();
  });
});
