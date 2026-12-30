/**
 * Human-readable formatting for `dirgha voice --models`, `engines`, `--packs`
 * and `--list`. Shared by the CLI subcommand and the `/voice` slash command.
 */

import type { DeviceListResult } from "./recorder.js";
import type { VoiceModelListing } from "./registry.js";
import type { SpeechPack, SpeechPackStatus } from "./speech-packs.js";

function pad(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

export function formatModelListings(listings: readonly VoiceModelListing[]): string {
  const lines: string[] = [];
  for (const kind of ["asr", "tts"] as const) {
    const group = listings.filter((entry) => entry.kind === kind);
    if (group.length === 0) continue;
    lines.push(kind === "asr" ? "Speech-to-text providers:" : "Text-to-speech providers:");
    for (const entry of group) {
      const mark = entry.available ? "✓" : "—";
      const status = entry.available ? "" : `  (${entry.reason ?? "not configured"})`;
      lines.push(`  ${mark} ${pad(entry.provider, 18)} ${entry.label}${status}`);
      const models = entry.models.map((model) => `${model.id}${model.default ? " (default)" : ""}`).join(", ");
      lines.push(`      models: ${models}`);
      if (entry.licence !== undefined) lines.push(`      licence: ${entry.licence}`);
      if (entry.notes !== undefined) lines.push(`      note: ${entry.notes}`);
    }
  }
  return lines.join("\n");
}

export function formatPackListings(packs: readonly SpeechPack[], statuses: readonly SpeechPackStatus[]): string {
  if (packs.length === 0) return "No speech packs registered.";
  const lines = ["Offline speech packs (downloads are verified against the registered SHA-256 before install):"];
  for (const pack of packs) {
    const status = statuses.find((entry) => entry.packId === pack.id);
    const state = status?.state ?? "not_installed";
    lines.push(`  ${pack.id}  [${state}]`);
    lines.push(`      ${pack.name}`);
    lines.push(`      languages: ${pack.languages.join(", ")} · size: ${(pack.sizeBytes / 1_000_000).toFixed(1)} MB · licence: ${pack.licence}`);
    lines.push(`      sha256: ${pack.sha256}`);
    lines.push(`      runtime: ${pack.runtime}`);
    lines.push(`      review: ${pack.review} · weightsVerified: ${pack.weightsVerified ? "yes" : "no"}`);
  }
  return lines.join("\n");
}

export function formatDeviceList(result: DeviceListResult): string {
  if (result.recorder === null) return "No audio recorder found.";
  if (result.devices.length === 0) {
    return `Recorder: ${result.recorder}\nNo input devices reported by ${result.recorder}.`;
  }
  const lines = [`Recorder: ${result.recorder}`, "Audio input devices:"];
  for (const device of result.devices) {
    lines.push(`  ${device.id}  ${device.name}`);
  }
  return lines.join("\n");
}

export function formatEngineLicence(
  listing: VoiceModelListing | undefined,
  pack: SpeechPack | undefined,
): string | null {
  if (listing !== undefined) {
    const lines = [
      `${listing.provider} — ${listing.label}`,
      `kind: ${listing.kind}${listing.local ? " (local)" : ""}${listing.streaming ? " (streaming)" : ""}`,
      `licence: ${listing.licence ?? "see provider terms"}`,
    ];
    if (listing.requires !== undefined) lines.push(`requires: ${listing.requires}`);
    if (listing.notes !== undefined) lines.push(`note: ${listing.notes}`);
    return lines.join("\n");
  }
  if (pack !== undefined) {
    return [
      `${pack.id} — ${pack.name}`,
      `licence: ${pack.licence} (${pack.licenceUrl})`,
      `provenance: ${pack.provenance}`,
      `source: ${pack.sourceUrl}`,
      `sha256: ${pack.sha256}`,
      `runtime: ${pack.runtime}`,
      `review: ${pack.review} · weightsVerified: ${pack.weightsVerified ? "yes" : "no"}`,
    ].join("\n");
  }
  return null;
}
