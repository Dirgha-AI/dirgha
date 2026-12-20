/**
 * /review [focus] — run a reviewer-role pass over the current transcript.
 *
 * Uses `roleModels.reviewer` when configured, otherwise falls back to the
 * session's current model. The writer role is whatever model ran the agent
 * turns, so setting writer and reviewer to different models gives a real
 * writer/reviewer pair. Each call records one row in the per-step cost ledger.
 */

import type { SlashCommand } from "./types.js";
import type { Message } from "../../kernel/types.js";
import { resolveRoleModel } from "../../intelligence/role-models.js";
import { appendStepCost } from "../../intelligence/cost-ledger.js";

const REVIEW_SYSTEM = `You are a precise code and work reviewer. Review the transcript for correctness, missing tests, unsafe assumptions, and unverified claims. Cite concrete evidence from the transcript, separate blocking issues from suggestions, and say plainly when something was not inspected. Do not invent files, commands, or results.`;

function transcriptText(messages: readonly Message[]): string {
  const lines: string[] = [];
  for (const msg of messages) {
    if (msg.role === "system") continue;
    const text =
      typeof msg.content === "string"
        ? msg.content
        : msg.content
            .map((part) => {
              if (part.type === "text") return part.text;
              if (part.type === "tool_use") return `[tool_use ${part.name}]`;
              if (part.type === "tool_result") return `[tool_result] ${part.content}`;
              return "";
            })
            .join("\n");
    if (!text.trim()) continue;
    lines.push(`${msg.role.toUpperCase()}: ${text.trim()}`);
  }
  const joined = lines.join("\n\n");
  return joined.length > 60_000 ? `${joined.slice(0, 60_000)}\n[transcript truncated]` : joined;
}

export const reviewCommand: SlashCommand = {
  name: "review",
  description: "Run a reviewer-role pass over the current transcript",
  async execute(args, ctx) {
    const providerForModel = ctx.getProviderForModel;
    if (!providerForModel) {
      return "Review needs an interactive session with provider routing (getProviderForModel is unavailable).";
    }
    const resolution = resolveRoleModel(
      ctx.getRoleModels?.(),
      ctx.model,
      "reviewer",
    );
    let provider;
    try {
      provider = providerForModel(resolution.model);
    } catch (err) {
      return `Review unavailable for ${resolution.model}: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (!provider) {
      return `Review unavailable: no provider for ${resolution.model}.`;
    }

    const session = ctx.getSession();
    const transcript = session ? await session.messages().catch(() => []) : [];
    const focus = args.join(" ").trim();
    const messages: Message[] = [
      { role: "system", content: REVIEW_SYSTEM },
      {
        role: "user",
        content: [
          "Review the work transcript below.",
          focus ? `Focus: ${focus}` : "",
          "",
          transcript.length > 0
            ? transcriptText(transcript)
            : "(No transcript messages were recorded for this session.)",
        ]
          .filter((line) => line !== "")
          .join("\n"),
      },
    ];

    let output = "";
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    try {
      for await (const ev of provider.stream({ model: resolution.model, messages, tools: [] })) {
        if (ev.type === "text_delta") output += ev.delta;
        else if (ev.type === "usage") {
          inputTokens += ev.inputTokens ?? 0;
          outputTokens += ev.outputTokens ?? 0;
          cachedTokens += ev.cachedTokens ?? 0;
        }
      }
    } catch (err) {
      return `Review failed (${resolution.model}): ${err instanceof Error ? err.message : String(err)}`;
    }

    const record = await appendStepCost({
      sessionId: ctx.sessionId,
      threadId: ctx.sessionId,
      role: "reviewer",
      provider: provider.id,
      model: resolution.model,
      inputTokens,
      outputTokens,
      cachedTokens,
    }).catch(() => null);

    const costLabel =
      record === null
        ? "cost ledger unavailable"
        : record.costUsd === null
          ? `pricing=${record.pricing} cost=unknown`
          : `pricing=${record.pricing} cost=$${record.costUsd.toFixed(4)}`;
    const header = `Review (${resolution.model}, role=${resolution.source === "role" ? "reviewer" : "fallback"}, in=${inputTokens} out=${outputTokens} ${costLabel}):`;
    return `${header}\n${output.trim() || "(reviewer returned no text)"}`;
  },
};
