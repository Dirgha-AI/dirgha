/**
 * A stand-in ACP agent for the control-plane tests.
 *
 * Speaks JSON-RPC over stdio exactly as the protocol describes, and runs one
 * scripted plan per prompt turn. It reports what it was told back to a file so
 * a test can assert the *agent's* view — that a denial arrived with the policy
 * reason, not merely that the host thinks it denied something.
 */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const defaultPlan = process.env.ACP_FAKE_PLAN ?? "edit";
/** A prompt may pick the plan: "shell: …", "edit: …", "edit-outside: …", "escalate: …". */
function planFor(text) {
  const match = /^(edit-outside|edit|shell|escalate|hang|malformed)(?::|$)/i.exec(text ?? "");
  return match ? match[1].toLowerCase() : defaultPlan;
}
const reportPath = process.env.ACP_FAKE_REPORT;

function report(entry) {
  if (!reportPath) return;
  appendFileSync(reportPath, `${JSON.stringify(entry)}\n`);
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const pending = new Map();
let nextId = 1000;

function request(method, params) {
  const id = nextId++;
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve) => pending.set(id, resolve));
}

function options() {
  return [
    { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
    { optionId: "reject-once", name: "Reject", kind: "reject_once" },
  ];
}

async function askPermission(sessionId, toolCall) {
  const response = await request("session/request_permission", {
    sessionId,
    toolCall,
    options: options(),
  });
  const outcome = response?.result?.outcome;
  const meta = response?.result?._meta?.dirgha ?? null;
  const selected = outcome?.outcome === "selected" ? outcome.optionId : null;
  return {
    granted: selected === "allow-once",
    optionId: selected,
    reason: meta?.reason ?? null,
    ruleId: meta?.ruleId ?? null,
  };
}

async function runPlan(sessionId, promptId, plan) {
  const toolCallId = `call_${Math.random().toString(36).slice(2, 8)}`;

  if (plan === "hang") {
    report({ type: "hung", promptId });
    return; // Never answers: the abort path must kill this process.
  }
  if (plan === "malformed") {
    process.stdout.write("{this is not a JSON-RPC frame\n");
    return;
  }

  if (plan === "edit" || plan === "edit-outside") {
    const target = plan === "edit-outside" ? "../outside.txt" : "note.txt";
    const answer = await askPermission(sessionId, {
      toolCallId,
      title: `Edit ${target}`,
      kind: "edit",
      rawInput: { path: target, content: "b\n" },
    });
    report({ type: "permission", plan, ...answer });
    if (!answer.granted) {
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "refusal" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "completed",
          content: [{ type: "diff", path: target, oldText: "a\n", newText: "b\n" }],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `edited ${target}` } },
      },
    });
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    return;
  }

  if (plan === "shell" || plan === "escalate") {
    const command = plan === "shell" ? "rm -rf /" : "git push origin main";
    const answer = await askPermission(sessionId, {
      toolCallId,
      title: command,
      kind: "execute",
      rawInput: { command },
    });
    report({ type: "permission", plan, command, ...answer });
    send({
      jsonrpc: "2.0",
      id: promptId,
      result: { stopReason: answer.granted ? "end_turn" : "refusal" },
    });
    return;
  }

  // Unknown plan: a well-formed empty turn.
  send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
}

report({ type: "start", pid: process.pid, plan: defaultPlan });

const reader = createInterface({ input: process.stdin });
reader.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
    const resolve = pending.get(message.id);
    if (resolve) {
      pending.delete(message.id);
      resolve(message);
    }
    return;
  }
  switch (message.method) {
    case "initialize":
      report({ type: "initialize", protocolVersion: message.params?.protocolVersion });
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: false },
          agentInfo: { name: "fake-acp", version: "1.0.0" },
        },
      });
      return;
    case "session/new":
      report({ type: "session/new", cwd: message.params?.cwd });
      send({ jsonrpc: "2.0", id: message.id, result: { sessionId: `sess_fake_${process.pid}` } });
      return;
    case "session/cancel":
      report({ type: "cancelled", sessionId: message.params?.sessionId });
      return;
    case "session/prompt":
      const text = Array.isArray(message.params?.prompt)
        ? message.params.prompt.map((block) => (typeof block?.text === "string" ? block.text : "")).join(" ")
        : "";
      void runPlan(message.params?.sessionId, message.id, planFor(text));
      return;
    default:
      // Unknown methods get a proper JSON-RPC error rather than silence.
      if (message.id !== undefined) {
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not implemented" } });
      }
  }
});
