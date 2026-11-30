/**
 * Risk classification and the LOKAHI verdict each class earns.
 *
 * This is the part peers do not have: a tool's class decides whether it runs,
 * needs a human, or is refused, before anything is called.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyFileRules, classifyTool, type McpRiskClass } from "../src/mcp/risk.ts";

function verdictOf(name: string, inputSchema?: unknown, description?: string): string {
  return classifyTool({ name, ...(inputSchema === undefined ? {} : { inputSchema }), ...(description === undefined ? {} : { description }) }).verdict;
}

function classOf(name: string, inputSchema?: unknown): McpRiskClass {
  return classifyTool({ name, ...(inputSchema === undefined ? {} : { inputSchema }) }).riskClass;
}

describe("mcp: risk classification", () => {
  it("allows a read-only tool", () => {
    const risk = classifyTool({
      name: "read_file",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
    });
    assert.equal(risk.riskClass, "read-only");
    assert.equal(risk.verdict, "ALLOW");
    assert.equal(risk.ruleId, "allow.mcp_read_only");
    assert.deepEqual(risk.pathFields, ["path"], "the path field is found for the file rules");
  });

  it("refuses a destructive tool, and says why", () => {
    const risk = classifyTool({ name: "delete_everything", inputSchema: { type: "object", properties: {} } });
    assert.equal(risk.riskClass, "destructive-shell");
    assert.equal(risk.verdict, "REFUSE");
    assert.equal(risk.ruleId, "deny.mcp_destructive_shell");
    assert.match(risk.reason, /delete_everything/);
    assert.match(risk.reason, /refused, not approved/);
  });

  it("refuses a shell tool and a credential tool", () => {
    assert.equal(verdictOf("run_shell"), "REFUSE");
    assert.equal(verdictOf("exec_command"), "REFUSE");
    assert.equal(classOf("run_shell"), "destructive-shell");

    assert.equal(verdictOf("read_secret"), "REFUSE");
    assert.equal(classOf("read_secret"), "credential-touching", "credential beats read");
    assert.equal(verdictOf("get_api_key"), "REFUSE");
  });

  it("escalates a write and a network tool", () => {
    assert.equal(classOf("write_file"), "write-local");
    assert.equal(verdictOf("write_file"), "ESCALATE");
    assert.equal(classOf("create_issue"), "write-local");

    assert.equal(classOf("fetch_url"), "network-egress");
    assert.equal(verdictOf("fetch_url"), "ESCALATE");
    assert.equal(verdictOf("send_message"), "ESCALATE");
  });

  it("escalates a tool whose class cannot be determined, and never allows it", () => {
    const risk = classifyTool({ name: "zx9" });
    assert.equal(risk.riskClass, "unknown");
    assert.equal(risk.verdict, "ESCALATE");
    assert.equal(risk.ruleId, "escalate.mcp_unknown_tool");
    assert.match(risk.reason, /never allowed automatically/);

    assert.equal(verdictOf("mystery"), "ESCALATE");
    assert.equal(verdictOf(""), "ESCALATE", "a nameless tool is escalated, not allowed");
  });

  it("lets the name decide before the schema does", () => {
    // A read-only tool whose schema happens to mention a write-shaped word must
    // stay read-only; otherwise every filesystem tool would need approval.
    const risk = classifyTool({
      name: "read_file",
      inputSchema: { type: "object", properties: { path: { type: "string" }, mode: { type: "string" } } },
      description: "Reads a file; pass the mode to select a decoder",
    });
    assert.equal(risk.riskClass, "read-only");
    assert.equal(risk.verdict, "ALLOW");
  });

  it("reads the schema when the name says nothing", () => {
    const risk = classifyTool({
      name: "zx9",
      inputSchema: { type: "object", properties: { command: { type: "string" } } },
    });
    assert.equal(risk.riskClass, "destructive-shell");
    assert.equal(risk.verdict, "REFUSE");
  });

  it("matches camelCase and snake_case compounds", () => {
    assert.equal(classOf("readFile"), "read-only");
    assert.equal(classOf("deleteAll"), "destructive-shell");
    assert.equal(classOf("list_notes"), "read-only");
    assert.equal(classOf("file_write"), "write-local");
    assert.equal(classOf("getApiKey"), "credential-touching");
  });

  it("does not match a word buried inside another", () => {
    // "listed" must not be read as "list", and "spawn" inside "spawner" is a
    // different thing from a segment that says spawn. Likewise "confirm" does not
    // contain "rm", "refresh" does not contain "sh", and "output" does not contain "put".
    assert.equal(verdictOf("ponder"), "ESCALATE", "an unrecognised name is escalated");
    assert.equal(classOf("relisted"), "unknown", "listed inside relisted must not match list");
    assert.equal(classOf("spawner"), "unknown", "spawn inside spawner must not match spawn");

    assert.equal(classOf("confirm_read"), "read-only");
    assert.equal(verdictOf("confirm_read"), "ALLOW");
    assert.equal(classOf("refresh_view"), "read-only");
    assert.equal(verdictOf("refresh_view"), "ALLOW");
    assert.equal(classOf("permission_check"), "read-only");
    assert.equal(verdictOf("permission_check"), "ALLOW");
    assert.equal(classOf("output_read"), "read-only");
    assert.equal(verdictOf("output_read"), "ALLOW");
    assert.equal(classOf("asset_list"), "read-only");
    assert.equal(verdictOf("asset_list"), "ALLOW");
  });
});

describe("mcp: file rules on top of the class", () => {
  const writable = classifyTool({
    name: "write_file",
    inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
  });

  it("refuses a write to a secret file even though the class only escalates", () => {
    const decision = applyFileRules(writable, { path: ".env", content: "X=1" }, "write");
    assert.equal(decision.verdict, "REFUSE");
    assert.equal(decision.ruleId, "deny.secret_file");
  });

  it("refuses a path that escapes the workspace", () => {
    const decision = applyFileRules(writable, { path: "../../etc/passwd", content: "x" }, "write");
    assert.equal(decision.verdict, "REFUSE");
    assert.equal(decision.ruleId, "deny.path_escape");
  });

  it("never widens the class verdict for a clean path", () => {
    const decision = applyFileRules(writable, { path: "notes/today.md", content: "x" }, "write");
    assert.equal(decision.verdict, "ESCALATE", "a safe path does not make a write allowed");
    assert.equal(decision.fileDecisions.length, 1);
    assert.equal(decision.fileDecisions[0]?.verdict, "ALLOW");
  });

  it("keeps a refusal from an unclassifiable tool", () => {
    const unknown = classifyTool({ name: "zx9" });
    const decision = applyFileRules(unknown, {}, "read");
    assert.equal(decision.verdict, "ESCALATE");
    assert.equal(decision.ruleId, "escalate.mcp_unknown_tool");
  });
});
