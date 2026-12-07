import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { ScheduleDto } from "./controlPlaneContract";
import { ControlPlaneClient, ControlPlaneError } from "./controlPlaneClient";
import { SchedulesPanel } from "./SchedulesPanel";
import { useSchedules } from "./useControlPlane";

function schedule(overrides: Partial<ScheduleDto> = {}): ScheduleDto {
  return {
    id: "sch_1",
    workspaceId: "wsp_1",
    name: "nightly-report",
    cronExpr: "0 9 * * *",
    command: "Summarise yesterday's traces",
    enabled: true,
    lastRunAt: null,
    nextRunAt: "2026-12-08T09:00:00.000Z",
    createdBy: "usr_1",
    createdAt: "2026-12-07T09:00:00.000Z",
    updatedAt: "2026-12-07T09:00:00.000Z",
    ...overrides,
  };
}

function Harness({
  client,
  ready = true,
}: {
  client: ControlPlaneClient | null;
  ready?: boolean;
}) {
  const state = useSchedules(client, "wsp_1", ready);
  return <SchedulesPanel state={state} />;
}

function stubClient(overrides: Record<string, unknown>) {
  return {
    listSchedules: vi.fn(async () => ({ schedules: [] })),
    createSchedule: vi.fn(async () => ({ schedule: schedule() })),
    updateSchedule: vi.fn(async () => ({ schedule: schedule() })),
    deleteSchedule: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as ControlPlaneClient;
}

describe("SchedulesPanel", () => {
  beforeAll(() => {
    initI18n();
    __setLocaleForTests("en");
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("states the empty job and focuses the name field from its one action", async () => {
    render(<Harness client={stubClient({})} />);

    expect(await screen.findByText("No schedules stored yet")).toBeTruthy();
    expect(screen.getByText(/Stored only/)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Create a schedule" }));
    expect(document.activeElement).toBe(screen.getByLabelText("Name"));
  });

  it("renders a row with its cron, truncated command, pill and server next run", async () => {
    const longCommand = "Summarise yesterday's traces and post the digest to the team channel";
    const row = schedule({ command: longCommand });
    render(
      <Harness
        client={stubClient({
          listSchedules: vi.fn(async () => ({ schedules: [row] })),
        })}
      />,
    );

    expect(await screen.findByText("nightly-report")).toBeTruthy();
    expect(screen.getByText("0 9 * * *")).toBeTruthy();
    const truncated = screen.getByText(`${longCommand.slice(0, 48)}…`);
    expect(truncated.closest("td")?.getAttribute("title")).toBe(longCommand);
    // Column header plus the enabled pill.
    expect(screen.getAllByText("Enabled")).toHaveLength(2);
    expect(screen.getByText(new Date(row.nextRunAt as string).toLocaleString())).toBeTruthy();
    // lastRunAt is null: honest "not scheduled yet", never a fabricated run.
    expect(screen.getByText("not scheduled yet")).toBeTruthy();
  });

  it("submits the create form and prepends the stored schedule", async () => {
    const created = schedule({ id: "sch_new", name: "weekly-digest" });
    const createSchedule = vi.fn(async () => ({ schedule: created }));
    render(<Harness client={stubClient({ createSchedule })} />);

    await screen.findByText("No schedules stored yet");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "weekly-digest" } });
    fireEvent.change(screen.getByLabelText(/Schedule \(cron expression\)/), {
      target: { value: "0 9 * * 1" },
    });
    fireEvent.change(screen.getByLabelText("Command"), {
      target: { value: "Summarise the week" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create schedule" }));

    await waitFor(() => expect(createSchedule).toHaveBeenCalledTimes(1));
    expect(createSchedule).toHaveBeenCalledWith("wsp_1", {
      name: "weekly-digest",
      cronExpr: "0 9 * * 1",
      command: "Summarise the week",
    });
    expect(await screen.findByText("weekly-digest")).toBeTruthy();
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("");
  });

  it("toggles enabled through updateSchedule", async () => {
    const updateSchedule = vi.fn(async () => ({
      schedule: schedule({ enabled: false, nextRunAt: null }),
    }));
    render(
      <Harness
        client={stubClient({
          listSchedules: vi.fn(async () => ({ schedules: [schedule()] })),
          updateSchedule,
        })}
      />,
    );

    await screen.findByText("nightly-report");
    fireEvent.click(screen.getByRole("button", { name: "Disable" }));

    await waitFor(() => expect(updateSchedule).toHaveBeenCalledTimes(1));
    expect(updateSchedule).toHaveBeenCalledWith("wsp_1", "sch_1", { enabled: false });
    expect(await screen.findByText("Disabled")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Enable" })).toBeTruthy();
  });

  it("only deletes after confirmation", async () => {
    const deleteSchedule = vi.fn(async () => undefined);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(
      <Harness
        client={stubClient({
          listSchedules: vi.fn(async () => ({ schedules: [schedule()] })),
          deleteSchedule,
        })}
      />,
    );

    await screen.findByText("nightly-report");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm).toHaveBeenCalledWith(
      'Delete schedule "nightly-report"? This removes the stored schedule.',
    );
    expect(deleteSchedule).not.toHaveBeenCalled();
    expect(screen.getByText("nightly-report")).toBeTruthy();

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(deleteSchedule).toHaveBeenCalledWith("wsp_1", "sch_1"));
    await waitFor(() => expect(screen.queryByText("nightly-report")).toBeNull());
  });

  it("shows the load error with a retry that reloads", async () => {
    const listSchedules = vi
      .fn()
      .mockRejectedValueOnce(
        new ControlPlaneError("server", "schedules exploded", 500),
      )
      .mockResolvedValue({ schedules: [] });
    render(<Harness client={stubClient({ listSchedules })} />);

    expect(await screen.findByText("Schedules are unavailable")).toBeTruthy();
    expect(screen.getByText("schedules exploded")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("No schedules stored yet")).toBeTruthy();
    expect(listSchedules).toHaveBeenCalledTimes(2);
  });

  it("shows the honest not-connected panel and no fake rows when disconnected", async () => {
    render(<Harness client={null} ready={false} />);

    expect(screen.getByText("Schedules need a control plane connection")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByRole("button", { name: "Create schedule" })).toBeNull();
    expect(screen.queryByText("0 stored")).toBeNull();
  });
});
