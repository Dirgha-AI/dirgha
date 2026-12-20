/**
 * Words for extension capabilities and states.
 *
 * Every capability in the vocabulary has a label and a plain-language
 * description, because the consent prompt is the only place the user sees what
 * an extension may do. A missing entry would silently understate a permission,
 * so the maps are exhaustive over `ExtensionCapability` and the tests check it.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { TFunction } from "i18next";

import type { InstalledExtension } from "./extensionRegistry";
import type { ExtensionCapability } from "./extensionManifest";

export type CapabilityRisk = "low" | "medium" | "high";

const RISK: Record<ExtensionCapability, CapabilityRisk> = {
  "tools:provide": "medium",
  "commands:provide": "low",
  "hooks:listen": "medium",
  "mcp:serve": "high",
  "filesystem:read": "medium",
  "filesystem:write": "high",
  "network:outbound": "high",
  "process:spawn": "high",
  "secrets:read": "high",
};

export function capabilityRisk(capability: ExtensionCapability): CapabilityRisk {
  return RISK[capability];
}

export function capabilityLabel(capability: ExtensionCapability, t: TFunction): string {
  switch (capability) {
    case "tools:provide":
      return t("extensions.capability.tools", "Adds agent tools");
    case "commands:provide":
      return t("extensions.capability.commands", "Adds commands");
    case "hooks:listen":
      return t("extensions.capability.hooks", "Observes agent events");
    case "mcp:serve":
      return t("extensions.capability.mcp", "Registers MCP servers");
    case "filesystem:read":
      return t("extensions.capability.fsRead", "Reads workspace files");
    case "filesystem:write":
      return t("extensions.capability.fsWrite", "Writes workspace files");
    case "network:outbound":
      return t("extensions.capability.network", "Makes network requests");
    case "process:spawn":
      return t("extensions.capability.process", "Starts local processes");
    case "secrets:read":
      return t("extensions.capability.secrets", "Reads saved credentials");
  }
}

export function capabilityDescription(
  capability: ExtensionCapability,
  t: TFunction,
): string {
  switch (capability) {
    case "tools:provide":
      return t(
        "extensions.capability.toolsDetail",
        "The agent can call tools this extension contributes.",
      );
    case "commands:provide":
      return t(
        "extensions.capability.commandsDetail",
        "Slash commands and CLI subcommands this extension contributes become available.",
      );
    case "hooks:listen":
      return t(
        "extensions.capability.hooksDetail",
        "It is notified about turns, tool calls and errors as they happen.",
      );
    case "mcp:serve":
      return t(
        "extensions.capability.mcpDetail",
        "It adds MCP servers whose tools join the shared tool runtime.",
      );
    case "filesystem:read":
      return t(
        "extensions.capability.fsReadDetail",
        "It can read files in the folders you have open.",
      );
    case "filesystem:write":
      return t(
        "extensions.capability.fsWriteDetail",
        "It can create, change and delete files in the folders you have open.",
      );
    case "network:outbound":
      return t(
        "extensions.capability.networkDetail",
        "It can contact servers outside this machine.",
      );
    case "process:spawn":
      return t(
        "extensions.capability.processDetail",
        "It can start local programs alongside Dirgha.",
      );
    case "secrets:read":
      return t(
        "extensions.capability.secretsDetail",
        "It can read credentials saved on this machine.",
      );
  }
}

export function capabilityRiskLabel(risk: CapabilityRisk, t: TFunction): string {
  switch (risk) {
    case "low":
      return t("extensions.risk.low", "Low risk");
    case "medium":
      return t("extensions.risk.medium", "Medium risk");
    case "high":
      return t("extensions.risk.high", "High risk");
  }
}

export function extensionStateLabel(
  extension: InstalledExtension,
  t: TFunction,
): string {
  if (extension.error) return t("extensions.state.failed", "Activation failed");
  return extension.enabled
    ? t("extensions.state.enabled", "Enabled")
    : t("extensions.state.disabled", "Disabled");
}

export function extensionUpdateLabel(
  extension: InstalledExtension,
  t: TFunction,
): string | null {
  if (!extension.updateAvailable) return null;
  return t("extensions.updateAvailable", "Update {{version}} is available", {
    version: extension.updateAvailable.version,
  });
}
