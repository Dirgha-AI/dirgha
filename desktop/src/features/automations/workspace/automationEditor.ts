/**
 * Form model for workspace automations.
 *
 * The form is a flat set of strings (what inputs produce) plus the trigger
 * type, so a round trip through the editor never loses a field. Validation
 * runs before any request; the control plane validates again server-side and
 * its error is surfaced verbatim when it disagrees.
 *
 * Schedules are the ones the control-plane contract stores: `cron` (five
 * fields, UTC) and `interval` (whole minutes, 5-10080). A `webhook` trigger
 * has no schedule and is edited name/prompt/enabled-only, because the API does
 * not let a trigger type change after creation. A single manual execution is
 * the editor's Run now action, not a schedule.
 */

import type {
  AutomationDto,
  AutomationTriggerType,
  CreateAutomationRequest,
  UpdateAutomationRequest,
} from "../../controlplane/controlPlaneContract";
import { nextCronOccurrence, parseCron } from "./cron";

export const AUTOMATION_LIMITS = Object.freeze({
  nameLength: 120,
  promptLength: 8_000,
  intervalMinutes: Object.freeze({ min: 5, max: 10_080 }),
});

export interface AutomationFormValues {
  /** Empty while creating, the automation id while editing. */
  id: string;
  name: string;
  prompt: string;
  /** Read-only for webhook automations: the API cannot change trigger type. */
  triggerType: AutomationTriggerType;
  schedule: string;
  enabled: boolean;
}

export const EMPTY_FORM: AutomationFormValues = Object.freeze({
  id: "",
  name: "",
  prompt: "",
  triggerType: "cron",
  schedule: "0 9 * * 1-5",
  enabled: true,
});

export interface ValidationIssue {
  field: "name" | "prompt" | "schedule";
  message: string;
}

export function formFromAutomation(automation: AutomationDto): AutomationFormValues {
  return {
    id: automation.id,
    name: automation.name,
    prompt: automation.prompt,
    triggerType: automation.triggerType,
    schedule: automation.schedule ?? "",
    enabled: automation.enabled,
  };
}

/** Trim every string and collapse cron whitespace before validating. */
export function normalizeForm(values: AutomationFormValues): AutomationFormValues {
  return {
    ...values,
    name: values.name.trim(),
    prompt: values.prompt.trim(),
    schedule:
      values.triggerType === "cron"
        ? values.schedule.trim().replace(/\s+/g, " ")
        : values.schedule.trim(),
  };
}

export function validateForm(values: AutomationFormValues): ValidationIssue[] {
  const form = normalizeForm(values);
  const issues: ValidationIssue[] = [];
  if (!form.name) {
    issues.push({ field: "name", message: "Name is required." });
  } else if (form.name.length > AUTOMATION_LIMITS.nameLength) {
    issues.push({
      field: "name",
      message: `Name must be at most ${AUTOMATION_LIMITS.nameLength} characters.`,
    });
  }
  if (!form.prompt) {
    issues.push({ field: "prompt", message: "Prompt is required." });
  } else if (form.prompt.length > AUTOMATION_LIMITS.promptLength) {
    issues.push({
      field: "prompt",
      message: `Prompt must be at most ${AUTOMATION_LIMITS.promptLength} characters.`,
    });
  }
  if (form.triggerType === "cron") {
    if (!form.schedule) {
      issues.push({ field: "schedule", message: "A cron schedule is required." });
    } else {
      const parsed = parseCron(form.schedule);
      if (!parsed.ok) issues.push({ field: "schedule", message: parsed.message });
    }
  } else if (form.triggerType === "interval") {
    const minutes = intervalMinutes(form.schedule);
    const { min, max } = AUTOMATION_LIMITS.intervalMinutes;
    if (minutes === null) {
      issues.push({
        field: "schedule",
        message: "Interval must be a whole number of minutes.",
      });
    } else if (minutes < min || minutes > max) {
      issues.push({
        field: "schedule",
        message: `Interval must be between ${min} and ${max} minutes (one week).`,
      });
    }
  }
  return issues;
}

export function intervalMinutes(schedule: string): number | null {
  if (!/^\d+$/.test(schedule.trim())) return null;
  return Number(schedule.trim());
}

export function toCreateRequest(values: AutomationFormValues): CreateAutomationRequest {
  const form = normalizeForm(values);
  if (form.triggerType === "webhook") {
    // A hook trigger is created with its token flow, not from this editor.
    // Refusing keeps a token-less webhook automation from being invented.
    throw new Error("Create an automation with a cron or interval schedule.");
  }
  return {
    name: form.name,
    prompt: form.prompt,
    triggerType: form.triggerType,
    schedule: form.schedule,
  };
}

export function toUpdateRequest(
  values: AutomationFormValues,
  originalTriggerType: AutomationTriggerType,
): UpdateAutomationRequest {
  const form = normalizeForm(values);
  return {
    name: form.name,
    prompt: form.prompt,
    enabled: form.enabled,
    ...(originalTriggerType === "webhook" ? {} : { schedule: form.schedule }),
  };
}

export function scheduleSummary(
  automation: Pick<AutomationDto, "triggerType" | "schedule">,
): string {
  if (automation.triggerType === "webhook") return "Webhook";
  if (automation.triggerType === "cron") {
    return automation.schedule ? `Cron ${automation.schedule} (UTC)` : "Cron schedule missing";
  }
  const minutes = automation.schedule === null ? null : intervalMinutes(automation.schedule);
  return minutes === null ? "Interval schedule missing" : `Every ${minutes} min`;
}

/** A UTC preview of the next run; the server's `nextRunAt` stays authoritative. */
export function previewNextRun(
  values: AutomationFormValues,
  now: Date,
): Date | null {
  const form = normalizeForm(values);
  if (form.triggerType === "cron") return nextCronOccurrence(form.schedule, now);
  if (form.triggerType === "interval") {
    const minutes = intervalMinutes(form.schedule);
    if (minutes === null || minutes < AUTOMATION_LIMITS.intervalMinutes.min) return null;
    return new Date(now.getTime() + minutes * 60_000);
  }
  return null;
}

export function formatTimestamp(value: string | null, fallback: string): string {
  if (!value) return fallback;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date.toLocaleString();
}

export interface AutomationsLayout {
  width: number;
  label: "narrow" | "medium" | "wide";
  columns: 1 | 2;
  compact: boolean;
}

/** Three responsive states: phone (<560), tablet (<960) and desktop. */
export function automationsLayout(width: number): AutomationsLayout {
  const safe = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
  return {
    width: safe,
    label: safe < 560 ? "narrow" : safe < 960 ? "medium" : "wide",
    columns: safe >= 960 ? 2 : 1,
    compact: safe < 560,
  };
}
