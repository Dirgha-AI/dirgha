/**
 * CLI-06 evidence: permission modes decide each action class, and every
 * decision is mirrored to the audit sink.
 *
 * Covers default, plan, auto-accept, classifier and YOLO (unconfirmed and
 * confirmed), plus the approval-bus wrapper that turns decisions into
 * kernel behaviour (allow = no prompt, ask = delegate, deny = refuse).
 */

import { describe, expect, it } from "vitest";
import {
  YOLO_WARNING,
  classifyPermission,
  createModeAwareApprovalBus,
  createPermissionController,
  decidePermission,
  destructiveCommandId,
  permissionModeFor,
  requestFromApproval,
  requestFromToolInput,
  type PermissionAuditEntry,
  type PermissionModeName,
  type PermissionRequest,
} from "../../safety/permission-modes.js";
import type { ApprovalBus } from "../../kernel/types.js";
import { createFakeClock, writeEvidence } from "../../tui/__tests__/evidence-helpers.js";

const read: PermissionRequest = { tool: "fs_read", action: "read", target: "src/index.ts" };
const workspaceWrite: PermissionRequest = { tool: "fs_write", action: "write", target: "src/new.ts" };
const outsideWrite: PermissionRequest = {
  tool: "fs_write",
  action: "write",
  target: "/etc/passwd",
  outsideWorkspace: true,
};
const shell: PermissionRequest = {
  tool: "shell",
  action: "exec",
  target: "npm test",
  command: "npm test",
};
const destructive: PermissionRequest = {
  tool: "shell",
  action: "exec",
  target: "rm -rf build",
  command: "rm -rf build",
};
const network: PermissionRequest = {
  tool: "browser",
  action: "network",
  target: "https://example.test",
};

const REQUESTS = { read, workspaceWrite, outsideWrite, shell, destructive, network };

describe("CLI-06 permission mode evidence", () => {
  it("classifies actions by rule class", () => {
    expect(classifyPermission(read)).toBe("read");
    expect(classifyPermission(workspaceWrite)).toBe("workspace-write");
    expect(classifyPermission(outsideWrite)).toBe("outside-workspace");
    expect(classifyPermission(shell)).toBe("shell");
    expect(classifyPermission(destructive)).toBe("destructive");
    expect(classifyPermission(network)).toBe("network");
    expect(destructiveCommandId("git push --force origin main")).toBe("git-force-push");
    expect(destructiveCommandId("ls -la")).toBeNull();
  });

  it("projects tool calls and approval summaries into requests", () => {
    expect(requestFromToolInput("fs_read", { path: "a.ts" })).toMatchObject({
      tool: "fs_read",
      action: "read",
      target: "a.ts",
    });
    expect(
      requestFromToolInput("fs_write", { path: "/outside/x.ts" }, "/workspace/project"),
    ).toMatchObject({ action: "write", outsideWorkspace: true });
    expect(requestFromApproval({ tool: "shell", summary: "shell: rm -rf /tmp/x" })).toMatchObject({
      action: "exec",
      command: "rm -rf /tmp/x",
    });
  });

  it("decides every mode x class combination as documented", () => {
    const modes: PermissionModeName[] = ["default", "plan", "auto-accept", "classifier", "yolo"];
    const matrix: Record<string, Record<string, string>> = {};
    for (const mode of modes) {
      matrix[mode] = {};
      for (const [name, req] of Object.entries(REQUESTS)) {
        matrix[mode]![name] = decidePermission(mode, req, { yoloConfirmed: true }).decision;
      }
    }

    expect(matrix["default"]).toMatchObject({
      read: "allow",
      workspaceWrite: "ask",
      outsideWrite: "ask",
      shell: "ask",
      destructive: "ask",
      network: "ask",
    });
    expect(matrix["plan"]).toMatchObject({
      read: "allow",
      workspaceWrite: "deny",
      shell: "deny",
      destructive: "deny",
      network: "deny",
    });
    expect(matrix["auto-accept"]).toMatchObject({
      read: "allow",
      workspaceWrite: "allow",
      outsideWrite: "ask",
      shell: "ask",
      destructive: "ask",
      network: "ask",
    });
    expect(matrix["classifier"]).toMatchObject({
      read: "allow",
      workspaceWrite: "allow",
      outsideWrite: "ask",
      shell: "ask",
      destructive: "deny",
      network: "ask",
    });
    expect(matrix["yolo"]).toMatchObject({
      read: "allow",
      workspaceWrite: "allow",
      shell: "allow",
      destructive: "allow",
      network: "allow",
    });
  });

  it("YOLO needs the session flag and carries a warning", () => {
    const unconfirmed = decidePermission("yolo", shell, { yoloConfirmed: false });
    expect(unconfirmed.decision).toBe("ask");
    expect(unconfirmed.warning).toBe(YOLO_WARNING);
    const confirmed = decidePermission("yolo", destructive, { yoloConfirmed: true });
    expect(confirmed.decision).toBe("allow");
    expect(confirmed.warning).toBe(YOLO_WARNING);
    // Reads never need confirmation.
    expect(decidePermission("yolo", read).decision).toBe("allow");
  });

  it("maps execution modes onto permission postures", () => {
    expect(permissionModeFor("plan")).toBe("plan");
    expect(permissionModeFor("yolo")).toBe("yolo");
    expect(permissionModeFor("act")).toBe("default");
    expect(permissionModeFor("act", "classifier")).toBe("classifier");
    expect(permissionModeFor("ask", "auto-accept")).toBe("auto-accept");
    // plan/yolo ignore the override - their posture is intrinsic.
    expect(permissionModeFor("plan", "classifier")).toBe("plan");
    expect(permissionModeFor("yolo", "classifier")).toBe("yolo");
  });

  it("audits every decision with mode, rule class, verdict and timestamp", () => {
    const clock = createFakeClock(Date.UTC(2026, 11, 20, 12, 0, 0));
    const entries: PermissionAuditEntry[] = [];
    const controller = createPermissionController({
      getMode: () => "auto-accept",
      audit: (entry) => entries.push(entry),
      clock,
    });

    controller.decide(read);
    clock.advance(1000);
    controller.decide(shell);
    clock.advance(1000);
    controller.decide(destructive);

    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({
      ts: "2026-12-20T12:00:00.000Z",
      kind: "permission_decision",
      mode: "auto-accept",
      tool: "fs_read",
      action: "read",
      ruleClass: "read",
      decision: "allow",
      reason: "auto-accept:read-allowed",
    });
    expect(entries[1]).toMatchObject({
      ts: "2026-12-20T12:00:01.000Z",
      tool: "shell",
      ruleClass: "shell",
      decision: "ask",
    });
    expect(entries[2]).toMatchObject({
      ts: "2026-12-20T12:00:02.000Z",
      tool: "shell",
      ruleClass: "destructive",
      decision: "ask",
    });
  });

  it("confirms YOLO once via setMode and warns exactly once", () => {
    const warnings: string[] = [];
    const controller = createPermissionController({
      getMode: () => "yolo",
      onWarning: (message) => warnings.push(message),
    });
    expect(controller.isYoloConfirmed()).toBe(false);
    expect(controller.decide(shell).decision).toBe("ask");
    expect(controller.decide(shell).decision).toBe("ask");
    expect(warnings).toHaveLength(1);
    controller.setMode("yolo");
    expect(controller.isYoloConfirmed()).toBe(true);
    expect(controller.decide(shell).decision).toBe("allow");
    expect(warnings).toHaveLength(1);
  });

  it("wraps an approval bus: allow skips, deny refuses, ask delegates", async () => {
    const asked: string[] = [];
    const inner: ApprovalBus = {
      requiresApproval: () => true,
      request: async (req) => {
        asked.push(req.tool);
        return "approve";
      },
    };
    const bus = createModeAwareApprovalBus({ getMode: () => "classifier", inner });

    expect(bus.requiresApproval("fs_read", { path: "a.ts" })).toBe(false);
    expect(bus.requiresApproval("fs_write", { path: "a.ts" })).toBe(false);
    expect(bus.requiresApproval("shell", { command: "npm test" })).toBe(true);
    expect(bus.requiresApproval("shell", { command: "rm -rf /tmp/x" })).toBe(true);

    await expect(bus.request({ id: "1", tool: "fs_read", summary: "fs_read: a.ts" })).resolves.toBe(
      "approve",
    );
    await expect(
      bus.request({ id: "2", tool: "shell", summary: "shell: rm -rf /tmp/x" }),
    ).resolves.toBe("deny");
    await expect(
      bus.request({ id: "3", tool: "shell", summary: "shell: npm test" }),
    ).resolves.toBe("approve");
    expect(asked).toEqual(["shell"]);
  });

  it("writes a reviewable decision matrix", () => {
    const modes: PermissionModeName[] = ["default", "plan", "auto-accept", "classifier", "yolo"];
    const matrix = Object.fromEntries(
      modes.map((mode) => [
        mode,
        Object.fromEntries(
          Object.entries(REQUESTS).map(([name, req]) => {
            const record = decidePermission(mode, req, { yoloConfirmed: true });
            return [name, { decision: record.decision, reason: record.reason }];
          }),
        ),
      ]),
    );
    writeEvidence("cli-06-permission-modes.json", {
      row: "CLI-06",
      modes,
      matrix,
      yoloWarning: YOLO_WARNING,
    });
  });
});
