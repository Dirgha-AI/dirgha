import { afterEach, describe, expect, it } from "vitest";
import {
  RECOMMENDED_WORKFLOW,
  WORKFLOW_PROMPT_ENV,
  buildWorkflowPromptSection,
  workflowPromptEnabled,
} from "../workflow-prompt.js";
import { composeSystemPrompt } from "../primer.js";

const originalEnv = process.env[WORKFLOW_PROMPT_ENV];

afterEach(() => {
  if (originalEnv === undefined) delete process.env[WORKFLOW_PROMPT_ENV];
  else process.env[WORKFLOW_PROMPT_ENV] = originalEnv;
});

describe("RECOMMENDED_WORKFLOW", () => {
  it("carries the nine ordered steps", () => {
    expect(RECOMMENDED_WORKFLOW.startsWith("## Recommended Workflow")).toBe(true);
    for (let step = 1; step <= 9; step++) {
      expect(RECOMMENDED_WORKFLOW).toContain(`\n${step}. `);
    }
  });

  it("states the verification contract", () => {
    expect(RECOMMENDED_WORKFLOW).toContain("up to 3 test files");
    expect(RECOMMENDED_WORKFLOW).toContain("Run the located test files explicitly");
    expect(RECOMMENDED_WORKFLOW).toContain("Treat any FAILING test in those files as blocking");
    expect(RECOMMENDED_WORKFLOW).toContain("never make a failing test pass");
    expect(RECOMMENDED_WORKFLOW).toContain("Run the full test suite of the affected package once");
    expect(RECOMMENDED_WORKFLOW).toContain("say so instead of claiming it passed");
    expect(RECOMMENDED_WORKFLOW).toContain("conservative number you measured");
  });

  it("names Dirgha's own tools, not another harness's", () => {
    expect(RECOMMENDED_WORKFLOW).toContain("fs_read");
    expect(RECOMMENDED_WORKFLOW).toContain("fs_edit");
    expect(RECOMMENDED_WORKFLOW).toContain("search_grep");
  });
});

describe("workflow prompt switch", () => {
  it("is on by default", () => {
    expect(workflowPromptEnabled({})).toBe(true);
    expect(buildWorkflowPromptSection({})).toBe(RECOMMENDED_WORKFLOW);
  });

  it("turns off for truthy env values", () => {
    for (const value of ["1", "true", "TRUE", "yes", "on"]) {
      expect(workflowPromptEnabled({ [WORKFLOW_PROMPT_ENV]: value })).toBe(false);
      expect(buildWorkflowPromptSection({ [WORKFLOW_PROMPT_ENV]: value })).toBe("");
    }
  });

  it("stays on for falsy env values", () => {
    for (const value of ["0", "false", "", "off"]) {
      expect(workflowPromptEnabled({ [WORKFLOW_PROMPT_ENV]: value })).toBe(true);
    }
  });
});

describe("composeSystemPrompt workflow placement", () => {
  it("appends the workflow after git state and before caller system text", () => {
    const prompt = composeSystemPrompt({
      modePreamble: "Act mode",
      gitState: "## Git state\nclean",
      userSystem: "extra caller text",
    });
    const gitIndex = prompt.indexOf("## Git state");
    const workflowIndex = prompt.indexOf("## Recommended Workflow");
    const userIndex = prompt.indexOf("extra caller text");
    expect(gitIndex).toBeGreaterThanOrEqual(0);
    expect(workflowIndex).toBeGreaterThan(gitIndex);
    expect(userIndex).toBeGreaterThan(workflowIndex);
  });

  it("includes the workflow by default", () => {
    const prompt = composeSystemPrompt({ modePreamble: "Act mode" });
    expect(prompt).toContain("## Recommended Workflow");
  });

  it("omits the workflow when disabled explicitly or by env", () => {
    const explicit = composeSystemPrompt({
      modePreamble: "Act mode",
      workflowPrompt: false,
    });
    expect(explicit).not.toContain("## Recommended Workflow");

    process.env[WORKFLOW_PROMPT_ENV] = "1";
    const envOff = composeSystemPrompt({ modePreamble: "Act mode" });
    expect(envOff).not.toContain("## Recommended Workflow");
  });

  it("accepts a caller-supplied workflow section", () => {
    const prompt = composeSystemPrompt({
      modePreamble: "Act mode",
      workflowPrompt: "## Custom workflow\n1. do the thing",
    });
    expect(prompt).toContain("## Custom workflow");
    expect(prompt).not.toContain("## Recommended Workflow");
  });
});
