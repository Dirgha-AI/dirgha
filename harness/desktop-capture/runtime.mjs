import { createScreenshotRuntime } from "../../desktop/src/screenshot/fixtures.ts";
import { project, settings as baseSettings, readyStatus } from "../../desktop/src/screenshot/sceneData.ts";
import { FAKE_MODELS, NOW, WORKSPACE, createScenario } from "./scenario.mjs";

export function createCaptureRuntime({ scenario: scenarioName, modelBase: requestedBase }) {
  const coldStart = scenarioName === "cold-start";
  const base = createScreenshotRuntime(coldStart ? "onboarding" : "chat-thread");
  const modelBase = (requestedBase ?? "http://127.0.0.1:8799/v1").replace(/\/$/, "");
  const scenario = createScenario(scenarioName);
  const threads = new Map(scenario.threads.map((thread) => [thread.id, { ...thread }]));
  const approvals = new Map(scenario.approvals.map((approval) => [approval.id, { ...approval }]));
  const calls = []; const approvalDecisions = []; const unknownMethods = [];
  const settings = { ...baseSettings, agents: { defaults: { connection: "local-fake", model: FAKE_MODELS[0] } }, providers: [{ id: "local-fake", name: "local-fake", label: "Local fake endpoint", configured: true, credentialSource: "not_required", apiBase: modelBase, local: true }], models: FAKE_MODELS.map((id) => ({ id, contextWindow: 128000, maxOutputTokens: 8192, source: "catalog" })) };
  const catalog = { connections: [{ id: "local-fake", label: "Local fake endpoint", providerName: "local-fake", adapter: "openai_compat", apiBase: modelBase, apiKeyEnv: null, modelCatalog: "auto", manualModels: [], manualModelEntries: [], configured: true, credentialSource: "not_required", local: true, enabled: true, explicit: true }], templates: [], configPath: settings.configPath, credentialPath: "/tmp/dirgha-desktop-capture-credentials.json" };
  const endpoint = async (url, body) => {
    const response = await fetch(`${modelBase}${url}`, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : undefined);
    if (!response.ok) throw new Error(`fake model endpoint ${url} returned ${response.status}`);
    return response.json();
  };
  let liveTurns = 0;
  const runtime = {
    ...base,
    async request(method, params) {
      if (coldStart) return base.request(method, params);
      switch (method) {
        case "settings/read": return { settings };
        case "provider/list": return catalog;
        case "model/list": {
          const list = await endpoint("/models");
          return { connectionId: params.connectionId, models: list.data.map((model) => ({ id: model.id, name: model.id, contextWindow: 128000, maxOutputTokens: 8192, supportedParameters: [], reasoning: null })), source: "fake-endpoint", stale: false, error: null, refreshedAt: Date.now() };
        }
        case "skills/list": return { skills: [], warnings: [], catalogRevision: "capture-1", authoringSkillId: null };
        case "preset/list": return { presets: [] };
        case "preset/current": return { agentPreset: null };
        case "project/list": return { projects: [project] };
        case "thread/list": return { threads: [...threads.values()] };
        case "thread/resume": return { thread: threads.get(params.sessionId) ?? threads.get("thread-main") ?? scenario.threads[0] };
        case "thread/model": { const updated = { ...threads.get(params.threadId), model: params.model }; threads.set(updated.id, updated); return { thread: updated }; }
        case "thread/execution/update": {
          const completion = await endpoint("/chat/completions", { model: params.model, messages: [{ role: "user", content: "model switch probe" }] });
          calls.push({ kind: "switch", model: params.model, reply: completion.choices[0].message.content });
          const updated = { ...threads.get(params.threadId), connectionId: params.connectionId, model: params.model, reasoningEffort: params.reasoningEffort ?? null, contextWindow: params.contextWindow ?? null };
          threads.set(updated.id, updated);
          return { thread: updated };
        }
        case "event/replay": { const all = scenario.eventsByThread[params.threadId] ?? []; return { events: all.filter((event) => event.sequence > (params.after ?? 0)), nextAfter: null, hasMore: false, headSequence: all.at(-1)?.sequence ?? 0 }; }
        case "approval/respond": {
          const updated = { ...approvals.get(params.approvalId), status: params.decision, decision: { decision: params.decision, at: NOW }, resolvedAt: NOW };
          approvals.set(updated.id, updated); approvalDecisions.push(params.decision);
          return { approval: updated };
        }
        case "turn/start": {
          const model = threads.get(params.threadId)?.model ?? FAKE_MODELS[0];
          const completion = await endpoint("/chat/completions", { model, messages: [{ role: "user", content: params.prompt }] });
          const reply = completion.choices[0].message.content;
          calls.push({ kind: "turn", model, prompt: params.prompt, reply }); liveTurns += 1;
          const turn = { id: `turn-live-${liveTurns}`, threadId: params.threadId, ordinal: 100 + liveTurns, prompt: params.prompt, status: "completed", stopReason: "completed", errorCode: null, errorMessage: null, startedAt: NOW, completedAt: NOW };
          const item = { id: `item-live-${liveTurns}`, threadId: params.threadId, turnId: turn.id, ordinal: 1, kind: "assistant_message", status: "completed", summary: reply, payload: { text: reply }, createdAt: NOW, updatedAt: NOW };
          return { turn, items: [item], approvals: [] };
        }
        case "git/status": return { status: scenario.gitStatus };
        case "git/diff": return { files: scenario.diffs };
        default: { try { return await base.request(method, params); } catch (error) { unknownMethods.push(String(method)); throw error; } }
      }
    },
    async pickContextFiles() { return [`${WORKSPACE}/notes.txt`]; },
    async checkForUpdate() { return scenario.update; },
    async onNotification() { return () => {}; },
  };
  if (typeof window !== "undefined") window.__captureRuntime = { calls, approvalDecisions, unknownMethods, scenario: scenarioName, modelBase, status: readyStatus.phase };
  return runtime;
}
