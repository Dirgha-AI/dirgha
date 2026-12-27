/**
 * Models — one-click local model setup, provider connections (the directory +
 * editor), and the default agent model. All three share one connection-catalog
 * controller so a provider edit is immediately visible to the model picker.
 *
 * The local setup card is lazy-loaded so its copy and logic stay out of the
 * SettingsDialog chunk (the bundle budget gates that chunk at +10%).
 */

import { Suspense, lazy } from "react";

import { ConnectionSettings } from "../ConnectionSettings";
import { useConnectionCatalog } from "../useConnectionCatalog";
import { SETTINGS_ANCHORS } from "../settingsAnchors";
import type { SettingsSectionProps } from "../settingsSections";
import { AgentModelCard } from "./AgentModelCard";
import styles from "../../management/ManagementWorkspace.module.css";

const LocalModelSetup = lazy(() =>
  import("../../localModels/LocalModelSetup").then((module) => ({
    default: module.LocalModelSetup,
  })),
);

export function ModelsSection({
  runtime,
  project,
  settings,
  busy,
  scope,
  onUpdate,
}: SettingsSectionProps) {
  const connections = useConnectionCatalog(runtime, project?.id ?? null);
  const focusCloudProviderPicker = () => {
    const section = document.getElementById(SETTINGS_ANCHORS.providers);
    section?.scrollIntoView?.({ block: "start", behavior: "smooth" });
    section
      ?.querySelector<HTMLSelectElement>("select[aria-label]")
      ?.focus();
  };
  return (
    <div className={styles.settingsGrid}>
      <Suspense fallback={null}>
        <LocalModelSetup
          controller={connections}
          onSetDefaultModel={(connectionId, modelId) =>
            onUpdate(
              {
                agents: {
                  defaults: {
                    connection: connectionId,
                    provider: "auto",
                    model: modelId,
                  },
                },
              },
              scope,
            )
          }
          onUseCloudKey={focusCloudProviderPicker}
        />
      </Suspense>
      <ConnectionSettings controller={connections} busy={busy} scope={scope} />
      <AgentModelCard
        settings={settings}
        busy={busy}
        scope={scope}
        connections={connections}
        onUpdate={onUpdate}
      />
    </div>
  );
}
