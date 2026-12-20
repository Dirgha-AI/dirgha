import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../../app/i18n";
import { setConfirmHandler } from "../../../platform/confirmAction";
import type {
  AutomationDto,
  AutomationRunDto,
  CreateAutomationRequest,
  UpdateAutomationRequest,
} from "../../controlplane/controlPlaneContract";
import { WorkspaceAutomationsPanel } from "./WorkspaceAutomationsPanel";
import type { WorkspaceAutomationsClient } from "./workspaceAutomationsClient";

beforeAll(() => {
  initI18n();
});

const originalMatchMedia = window.matchMedia;

function installViewport(width: number): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => {
      const max = /max-width:\s*(\d+)px/.exec(query);
      const min = /min-width:\s*(\d+)px/.exec(query);
      const matches = max
        ? width <= Number(max[1])
        : min
          ? width >= Number(min[1])
          : false;
      return {
        matches,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });
}

afterEach(() => {
  cleanup();
  setConfirmHandler(async (message) => window.confirm(message));
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: originalMatchMedia,
  });
});

function automation(overrides: Partial<AutomationDto> = {}): AutomationDto {
  return {
    id: "auto_1",
    workspaceId: "wsp_1",
    name: "Nightly triage",
    prompt: "Triage the open issues and verify the test suite.",
    triggerType: "cron",
    schedule: "0 3 * * *",
    timezone: "UTC",
    enabled: true,
    avatarId: null,
    createdBy: "usr_1",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    lastRunAt: "2026-12-19T03:00:00.000Z",
    nextRunAt: "2026-12-20T03:00:00.000Z",
    ...overrides,
  };
}

function queuedRun(automationId: string): AutomationRunDto {
  return {
    id: "arun_1",
    automationId,
    workspaceId: "wsp_1",
    status: "queued",
    trigger: "manual",
    runId: "run_1",
    error: null,
    createdAt: "2026-12-20T05:00:00.000Z",
    startedAt: null,
    finishedAt: null,
  };
}

interface FakeOptions {
  initial?: AutomationDto[];
  listError?: Error;
}

/** A stateful stand-in for the control plane, so the panel sees real moves. */
function fakeClient({ initial = [], listError }: FakeOptions = {}) {
  const rows = initial.map((row) => ({ ...row }));
  const client: WorkspaceAutomationsClient = {
    list: vi.fn(async () => {
      if (listError) throw listError;
      return rows.map((row) => ({ ...row }));
    }),
    create: vi.fn(async (_workspaceId: string, body: CreateAutomationRequest) => {
      const created = automation({
        id: `auto_${rows.length + 1}`,
        name: body.name,
        prompt: body.prompt,
        triggerType: body.triggerType,
        schedule: body.schedule ?? null,
        lastRunAt: null,
        nextRunAt: null,
      });
      rows.push(created);
      return created;
    }),
    update: vi.fn(
      async (
        _workspaceId: string,
        automationId: string,
        patch: UpdateAutomationRequest,
      ) => {
        const index = rows.findIndex((row) => row.id === automationId);
        const next = { ...(rows[index] as AutomationDto), ...patch };
        rows[index] = next;
        return next;
      },
    ),
    remove: vi.fn(async (_workspaceId: string, automationId: string) => {
      const index = rows.findIndex((row) => row.id === automationId);
      if (index >= 0) rows.splice(index, 1);
    }),
    runNow: vi.fn(async (_workspaceId: string, automationId: string) => {
      const row = rows.find((entry) => entry.id === automationId);
      if (row) row.lastRunAt = "2026-12-20T05:00:00.000Z";
      return queuedRun(automationId);
    }),
  };
  return { client, rows };
}

describe("WorkspaceAutomationsPanel at the three widths", () => {
  it.each([
    [320, "narrow"],
    [768, "medium"],
    [1440, "wide"],
  ] as const)("lays out at %ipx", async (width, label) => {
    installViewport(width);
    const { client } = fakeClient({ initial: [automation()] });
    const { container } = render(
      <WorkspaceAutomationsPanel client={client} workspaceId="wsp_1" />,
    );

    expect(
      screen.getByRole("heading", { name: "Workspace automations" }),
    ).toBeTruthy();
    expect(container.querySelector("[data-layout]")?.getAttribute("data-layout")).toBe(
      label,
    );
    expect(screen.getByRole("button", { name: /New automation/ })).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "Nightly triage" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Run now" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
    expect(screen.getByRole("switch")).toBeTruthy();
  });
});

describe("WorkspaceAutomationsPanel", () => {
  it("creates an automation from a validated cron schedule", async () => {
    installViewport(1440);
    const { client } = fakeClient();
    render(<WorkspaceAutomationsPanel client={client} workspaceId="wsp_1" />);
    await screen.findByText("No automations yet");

    fireEvent.click(screen.getByRole("button", { name: /New automation/ }));
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "Nightly triage" } });
    fireEvent.change(screen.getByLabelText(/^Prompt/), {
      target: { value: "Triage the open issues." },
    });
    fireEvent.change(screen.getByLabelText(/^Cron expression/), {
      target: { value: "*/15 * * * *" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create automation" }));

    await waitFor(() =>
      expect(client.create).toHaveBeenCalledWith("wsp_1", {
        name: "Nightly triage",
        prompt: "Triage the open issues.",
        triggerType: "cron",
        schedule: "*/15 * * * *",
      }),
    );
    expect(
      await screen.findByRole("heading", { name: "Nightly triage" }),
    ).toBeTruthy();
    expect(screen.getByText("Automation created.")).toBeTruthy();
  });

  it("edits an existing automation and sends its trigger type unchanged", async () => {
    installViewport(1440);
    const { client } = fakeClient({ initial: [automation()] });
    render(<WorkspaceAutomationsPanel client={client} workspaceId="wsp_1" />);
    await screen.findByRole("heading", { name: "Nightly triage" });

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const name = screen.getByLabelText(/^Name/) as HTMLInputElement;
    expect(name.value).toBe("Nightly triage");
    fireEvent.change(name, { target: { value: "Renamed triage" } });
    fireEvent.click(screen.getByRole("button", { name: "Save automation" }));

    await waitFor(() =>
      expect(client.update).toHaveBeenCalledWith("wsp_1", "auto_1", {
        name: "Renamed triage",
        prompt: "Triage the open issues and verify the test suite.",
        enabled: true,
        schedule: "0 3 * * *",
      }),
    );
    expect(
      await screen.findByRole("heading", { name: "Renamed triage" }),
    ).toBeTruthy();
  });

  it("pauses an automation with the enabled toggle", async () => {
    installViewport(1440);
    const { client } = fakeClient({ initial: [automation()] });
    render(<WorkspaceAutomationsPanel client={client} workspaceId="wsp_1" />);
    await screen.findByRole("heading", { name: "Nightly triage" });

    fireEvent.click(screen.getByRole("switch"));

    await waitFor(() =>
      expect(client.update).toHaveBeenCalledWith("wsp_1", "auto_1", { enabled: false }),
    );
    expect(await screen.findByText("Paused")).toBeTruthy();
    expect(screen.getByText("Automation paused.")).toBeTruthy();
  });

  it("queues a run without executing anything in the renderer", async () => {
    installViewport(1440);
    const { client } = fakeClient({ initial: [automation()] });
    render(<WorkspaceAutomationsPanel client={client} workspaceId="wsp_1" />);
    await screen.findByRole("heading", { name: "Nightly triage" });

    fireEvent.click(screen.getByRole("button", { name: "Run now" }));

    await waitFor(() => expect(client.runNow).toHaveBeenCalledWith("wsp_1", "auto_1"));
    expect(await screen.findByText(/queued for Nightly triage/)).toBeTruthy();
    await waitFor(() => expect(client.list).toHaveBeenCalledTimes(2));
  });

  it("deletes only after an explicit confirmation", async () => {
    installViewport(1440);
    const { client } = fakeClient({ initial: [automation()] });
    setConfirmHandler(async () => false);
    render(<WorkspaceAutomationsPanel client={client} workspaceId="wsp_1" />);
    await screen.findByRole("heading", { name: "Nightly triage" });

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Nightly triage" })).toBeTruthy());
    expect(client.remove).not.toHaveBeenCalled();

    setConfirmHandler(async () => true);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(client.remove).toHaveBeenCalledWith("wsp_1", "auto_1"));
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Nightly triage" })).toBeNull(),
    );
    expect(screen.getByText("Automation deleted.")).toBeTruthy();
  });

  it("shows required-field errors and never posts an incomplete draft", async () => {
    installViewport(1440);
    const { client } = fakeClient();
    render(<WorkspaceAutomationsPanel client={client} workspaceId="wsp_1" />);
    await screen.findByText("No automations yet");

    fireEvent.click(screen.getByRole("button", { name: /New automation/ }));
    fireEvent.click(screen.getByRole("button", { name: "Create automation" }));

    expect(await screen.findByText("Name is required.")).toBeTruthy();
    expect(screen.getByText("Prompt is required.")).toBeTruthy();
    expect(client.create).not.toHaveBeenCalled();
  });

  it("reports a cron syntax error and keeps the draft open", async () => {
    installViewport(1440);
    const { client } = fakeClient();
    render(<WorkspaceAutomationsPanel client={client} workspaceId="wsp_1" />);
    await screen.findByText("No automations yet");

    fireEvent.click(screen.getByRole("button", { name: /New automation/ }));
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "Nightly" } });
    fireEvent.change(screen.getByLabelText(/^Prompt/), {
      target: { value: "Triage." },
    });
    fireEvent.change(screen.getByLabelText(/^Cron expression/), {
      target: { value: "*/0 * * * *" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create automation" }));

    expect(await screen.findByText(/step "0" must be a positive whole number/)).toBeTruthy();
    expect(client.create).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Create automation" })).toBeTruthy();
  });

  it("edits a webhook automation without inventing a schedule", async () => {
    installViewport(1440);
    const { client } = fakeClient({
      initial: [automation({ triggerType: "webhook", schedule: null })],
    });
    render(<WorkspaceAutomationsPanel client={client} workspaceId="wsp_1" />);
    await screen.findByRole("heading", { name: "Nightly triage" });
    expect(screen.getAllByText("Webhook").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.queryByLabelText(/^Cron expression/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save automation" }));

    await waitFor(() =>
      expect(client.update).toHaveBeenCalledWith("wsp_1", "auto_1", {
        name: "Nightly triage",
        prompt: "Triage the open issues and verify the test suite.",
        enabled: true,
      }),
    );
  });

  it("states an honest empty state", async () => {
    installViewport(768);
    const { client } = fakeClient();
    render(<WorkspaceAutomationsPanel client={client} workspaceId="wsp_1" />);
    expect(await screen.findByText("No automations yet")).toBeTruthy();
    expect(screen.getByText(/has no saved automations/)).toBeTruthy();
  });

  it("names a failed read and offers a retry without inventing rows", async () => {
    installViewport(768);
    const { client } = fakeClient({
      listError: new Error("The control plane did not answer."),
    });
    render(<WorkspaceAutomationsPanel client={client} workspaceId="wsp_1" />);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The control plane did not answer.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(client.list).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("No automations yet")).toBeNull();
  });

  it("refuses to read, create or run while the connection is offline", () => {
    installViewport(768);
    const { container } = render(
      <WorkspaceAutomationsPanel client={null} workspaceId="wsp_1" />,
    );
    expect(screen.getByText("The control plane is not connected")).toBeTruthy();
    expect(container.querySelector("[data-phase]")?.getAttribute("data-phase")).toBe(
      "offline",
    );
    expect(screen.queryByRole("button", { name: /New automation/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();
  });
});
