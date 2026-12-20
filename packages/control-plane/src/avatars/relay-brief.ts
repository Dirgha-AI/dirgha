/**
 * Relay leg brief builder.
 *
 * Pure functions: the brief is derived only from the relay leg context (goal,
 * direction, one numeric target, current best score and the current best
 * artifact) plus, when an Avatar is bound, its frozen instructions snapshot.
 * There are deliberately no queries against memories, team chat, prior leg
 * outputs, reviewer notes or evaluator configuration here.
 */

export type RelayDirection = "minimize" | "maximize";

export interface RelayBriefArtifact {
  filename: string;
  content: string;
  sha256: string;
}

export interface RelayBriefLeg {
  goalPrompt: string;
  direction: RelayDirection;
  targetScore: number | null;
  baseScore: number | null;
  baseArtifact: RelayBriefArtifact | null;
  artifactPath: string;
  /** Swarm lane metadata; omitted for single-slot P0 legs. */
  slotIndex?: number;
  tier?: string | null;
}

export interface RelayHttpMessages {
  system: string;
  user: string;
}

export const HTTP_ARTIFACT_BEGIN = "<<<ARTIFACT>>>";
export const HTTP_ARTIFACT_END = "<<<END_ARTIFACT>>>";

function directionPhrase(direction: RelayDirection): string {
  return direction === "minimize" ? "lower is better" : "higher is better";
}

function targetPhrase(targetScore: number | null): string {
  return targetScore === null ? "none" : String(targetScore);
}

/** Static envelope frozen for the loop: objective, current score, one target. */
export function buildRelayEnvelope(leg: RelayBriefLeg): string {
  const lines = [
    "You are improving a candidate artifact against a numeric score.",
    "A host evaluator scores the candidate; you cannot see the evaluator or how it works.",
    "Return the complete improved artifact only. Do not add commentary outside the artifact.",
    `Objective direction: ${leg.direction} (${directionPhrase(leg.direction)}).`,
    `Current best score: ${leg.baseScore === null ? "unknown" : String(leg.baseScore)}.`,
    `Target score: ${targetPhrase(leg.targetScore)}.`,
    `Artifact path: ${leg.artifactPath}.`,
  ];
  if (leg.tier || (leg.slotIndex ?? 0) > 0) {
    lines.push(`Lane: slot ${leg.slotIndex ?? 0}${leg.tier ? ` (${leg.tier})` : ""}.`);
  }
  return lines.join("\n");
}

function artifactBlock(leg: RelayBriefLeg): string {
  if (!leg.baseArtifact) {
    return [`Current best artifact: none yet.`, `Create the artifact at \`${leg.artifactPath}\`.`].join("\n");
  }
  return [
    `Current best artifact (${leg.baseArtifact.filename}, sha256 ${leg.baseArtifact.sha256}):`,
    "----- BEGIN ARTIFACT -----",
    leg.baseArtifact.content,
    "----- END ARTIFACT -----",
  ].join("\n");
}

function avatarSection(instructions: string | null | undefined): string {
  const text = typeof instructions === "string" ? instructions.trim() : "";
  if (text.length === 0) return "";
  return `\n\nAvatar instructions:\n${text}`;
}

/**
 * Command-executor brief: the leg starts in a clean workspace whose only file
 * is the base artifact at `artifactPath`. The contract asks the agent to replace
 * that file in place; the host evaluates it after the process exits.
 */
export function buildCommandBrief(leg: RelayBriefLeg, instructions?: string | null): string {
  return [
    buildRelayEnvelope(leg),
    avatarSection(instructions),
    "",
    "Goal:",
    leg.goalPrompt,
    "",
    artifactBlock(leg),
    "",
    "Output contract:",
    `Work only inside the current workspace. Replace \`${leg.artifactPath}\` with the complete improved artifact and finish.`,
    `The host evaluator scores \`${leg.artifactPath}\` after you exit.`,
  ].join("\n");
}

/** HTTP system prompt: static relay envelope plus the Avatar instructions snapshot. */
export function buildRelayHttpSystemPrompt(leg: RelayBriefLeg, instructions?: string | null): string {
  return `${buildRelayEnvelope(leg)}${avatarSection(instructions)}`;
}

/** HTTP user message: goal, current best artifact and fenced output contract. */
export function buildRelayHttpUserBrief(leg: RelayBriefLeg): string {
  return [
    "Goal:",
    leg.goalPrompt,
    "",
    artifactBlock(leg),
    "",
    "Output contract:",
    "Improve the artifact above to beat the current best score and meet the target if one is given.",
    "Return the complete improved artifact wrapped exactly as:",
    HTTP_ARTIFACT_BEGIN,
    "<complete improved artifact>",
    HTTP_ARTIFACT_END,
  ].join("\n");
}

export function buildRelayHttpMessages(leg: RelayBriefLeg, instructions?: string | null): RelayHttpMessages {
  return {
    system: buildRelayHttpSystemPrompt(leg, instructions),
    user: buildRelayHttpUserBrief(leg),
  };
}

function stripOneEdgeNewline(text: string): string {
  let result = text;
  if (result.startsWith("\r\n")) result = result.slice(2);
  else if (result.startsWith("\n")) result = result.slice(1);
  if (result.endsWith("\r\n")) result = result.slice(0, -2);
  else if (result.endsWith("\n")) result = result.slice(0, -1);
  return result;
}

/**
 * Extract the candidate artifact from an HTTP executor response. A fenced
 * `<<<ARTIFACT>>> ... <<<END_ARTIFACT>>>` block wins; otherwise the whole
 * response is treated as the artifact.
 */
export function extractRelayHttpArtifact(content: string): string {
  const begin = content.indexOf(HTTP_ARTIFACT_BEGIN);
  if (begin >= 0) {
    const afterBegin = begin + HTTP_ARTIFACT_BEGIN.length;
    const end = content.indexOf(HTTP_ARTIFACT_END, afterBegin);
    if (end >= 0) {
      return stripOneEdgeNewline(content.slice(afterBegin, end));
    }
  }
  return content.trim();
}
