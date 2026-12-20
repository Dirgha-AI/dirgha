import { describe, expect, it } from "vitest";

import type { AutomationDto } from "../../controlplane/controlPlaneContract";
import {
  AUTOMATION_LIMITS,
  EMPTY_FORM,
  automationsLayout,
  formFromAutomation,
  normalizeForm,
  previewNextRun,
  scheduleSummary,
  toCreateRequest,
  toUpdateRequest,
  validateForm,
  type AutomationFormValues,
} from "./automationEditor";

function automation(overrides: Partial<AutomationDto> = {}): AutomationDto {
  return {
    id: "auto_1",
    workspaceId: "wsp_1",
    name: "Nightly triage",
    prompt: "Triage the open issues.",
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

function form(overrides: Partial<AutomationFormValues> = {}): AutomationFormValues {
  return {
    ...EMPTY_FORM,
    name: "Nightly triage",
    prompt: "Triage the open issues.",
    ...overrides,
  };
}

describe("validateForm", () => {
  it("requires a name and a prompt", () => {
    expect(validateForm(form({ name: "", prompt: "" }))).toEqual([
      { field: "name", message: "Name is required." },
      { field: "prompt", message: "Prompt is required." },
    ]);
  });

  it("caps name and prompt length at the contract's limits", () => {
    expect(
      validateForm(form({ name: "a".repeat(AUTOMATION_LIMITS.nameLength + 1) }))[0]?.message,
    ).toMatch(/at most 120 characters/);
    expect(
      validateForm(form({ prompt: "a".repeat(AUTOMATION_LIMITS.promptLength + 1) }))[0]?.message,
    ).toMatch(/at most 8000 characters/);
  });

  it("refuses malformed cron with the parser's message", () => {
    const issues = validateForm(form({ triggerType: "cron", schedule: "0 9 * *" }));
    expect(issues).toHaveLength(1);
    expect(issues[0]?.field).toBe("schedule");
    expect(issues[0]?.message).toMatch(/exactly 5 fields/);
  });

  it("requires a cron schedule", () => {
    expect(validateForm(form({ triggerType: "cron", schedule: "  " }))).toEqual([
      { field: "schedule", message: "A cron schedule is required." },
    ]);
  });

  it("keeps interval inside 5-10080 whole minutes", () => {
    expect(validateForm(form({ triggerType: "interval", schedule: "4" }))[0]?.message).toMatch(
      /between 5 and 10080/,
    );
    expect(validateForm(form({ triggerType: "interval", schedule: "10081" }))[0]?.message).toMatch(
      /between 5 and 10080/,
    );
    expect(validateForm(form({ triggerType: "interval", schedule: "30.5" }))[0]?.message).toBe(
      "Interval must be a whole number of minutes.",
    );
    expect(validateForm(form({ triggerType: "interval", schedule: "1440" }))).toEqual([]);
  });

  it("does not demand a schedule from a webhook trigger", () => {
    expect(
      validateForm(form({ triggerType: "webhook", schedule: "" })),
    ).toEqual([]);
  });
});

describe("requests", () => {
  it("normalizes whitespace and trims text before sending", () => {
    const request = toCreateRequest(
      form({ name: "  Nightly  ", prompt: "  Do it.  ", schedule: "0   3  *  *  *" }),
    );
    expect(request).toEqual({
      name: "Nightly",
      prompt: "Do it.",
      triggerType: "cron",
      schedule: "0 3 * * *",
    });
  });

  it("refuses to invent a token-less webhook automation", () => {
    expect(() => toCreateRequest(form({ triggerType: "webhook" }))).toThrow(
      /cron or interval/,
    );
  });

  it("omits the schedule when updating a webhook automation", () => {
    expect(toUpdateRequest(form({ triggerType: "webhook", schedule: "" }), "webhook")).toEqual({
      name: "Nightly triage",
      prompt: "Triage the open issues.",
      enabled: true,
    });
  });

  it("keeps the schedule when updating a cron automation", () => {
    expect(toUpdateRequest(form(), "cron")).toMatchObject({
      schedule: "0 9 * * 1-5",
    });
  });
});

describe("form round trip", () => {
  it("reads every editable field back", () => {
    const values = formFromAutomation(automation());
    expect(values).toMatchObject({
      id: "auto_1",
      name: "Nightly triage",
      prompt: "Triage the open issues.",
      triggerType: "cron",
      schedule: "0 3 * * *",
      enabled: true,
    });
    expect(normalizeForm(values)).toEqual(values);
  });
});

describe("scheduleSummary", () => {
  it("states each trigger plainly", () => {
    expect(scheduleSummary({ triggerType: "cron", schedule: "0 3 * * *" })).toBe(
      "Cron 0 3 * * * (UTC)",
    );
    expect(scheduleSummary({ triggerType: "interval", schedule: "30" })).toBe("Every 30 min");
    expect(scheduleSummary({ triggerType: "webhook", schedule: null })).toBe("Webhook");
    expect(scheduleSummary({ triggerType: "cron", schedule: null })).toBe(
      "Cron schedule missing",
    );
  });
});

describe("previewNextRun", () => {
  it("previews cron in UTC and never claims a time for a bad expression", () => {
    expect(
      previewNextRun(form({ schedule: "0 3 * * *" }), new Date("2026-12-20T01:00:00Z"))?.toISOString(),
    ).toBe("2026-12-20T03:00:00.000Z");
    expect(previewNextRun(form({ schedule: "nope" }), new Date())).toBeNull();
  });

  it("previews an interval from the given clock", () => {
    expect(
      previewNextRun(
        form({ triggerType: "interval", schedule: "90" }),
        new Date("2026-12-20T01:00:00Z"),
      )?.toISOString(),
    ).toBe("2026-12-20T02:30:00.000Z");
  });
});

describe("automationsLayout", () => {
  it("maps the three checked widths to three states", () => {
    expect(automationsLayout(320)).toMatchObject({
      label: "narrow",
      columns: 1,
      compact: true,
    });
    expect(automationsLayout(768)).toMatchObject({
      label: "medium",
      columns: 1,
      compact: false,
    });
    expect(automationsLayout(1440)).toMatchObject({
      label: "wide",
      columns: 2,
      compact: false,
    });
  });

  it("clamps nonsense widths instead of returning NaN states", () => {
    expect(automationsLayout(Number.NaN).label).toBe("narrow");
    expect(automationsLayout(-10).width).toBe(0);
  });
});
