/**
 * One-step setup card for the Computer Use panel.
 *
 * Shown whenever the Savvy engine is unavailable: the user picks a model
 * profile (and optionally the model server URL), runs the setup, and sees
 * each step — install engine, model, enable, smoke test — with its reason.
 * The work is the CLI's `dirgha computer setup` through the `savvy/setup`
 * RPC; when no runtime is attached (browser-only build) the card shows the
 * command to run instead of pretending to install anything.
 */

import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import {
  DEFAULT_SAVVY_BASE_URL,
  DEFAULT_SAVVY_MODEL,
  SAVVY_MODEL_OPTIONS,
  type SavvySetupResult,
  type SavvySetupRunner,
  type SavvySetupStep,
} from "./savvySetup";
import styles from "./ComputerUseSetup.module.css";

export interface ComputerUseSetupProps {
  /** Null when no runtime is attached: the card shows the CLI command. */
  runner: SavvySetupRunner | null;
  /** Called after a successful setup so the panel can re-check the engine. */
  onComplete?: () => void | Promise<void>;
}

const STEP_LABEL: Record<SavvySetupStep["id"], string> = {
  engine: "Install engine",
  model: "Model",
  enable: "Enable",
  smoke: "Smoke test",
};

const STATUS_LABEL: Record<SavvySetupStep["status"], string> = {
  pass: "Passed",
  warn: "Warning",
  fail: "Failed",
  skipped: "Skipped",
};

export function ComputerUseSetup({ runner, onComplete }: ComputerUseSetupProps) {
  const { t } = useTranslation();
  const headingId = useId();
  const modelId = useId();
  const baseUrlId = useId();
  const apiKeyEnvId = useId();
  const [model, setModel] = useState<string>(DEFAULT_SAVVY_MODEL);
  const [baseUrl, setBaseUrl] = useState<string>("");
  const [apiKeyEnv, setApiKeyEnv] = useState<string>("");
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<SavvySetupResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!runner || running) return;
    setRunning(true);
    setError(null);
    try {
      const trimmed = baseUrl.trim();
      const keyEnv = apiKeyEnv.trim();
      const result = await runner.run({
        model,
        ...(trimmed ? { baseUrl: trimmed } : {}),
        ...(keyEnv ? { apiKeyEnv: keyEnv } : {}),
      });
      setReport(result);
      if (result.ok && onComplete) await onComplete();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRunning(false);
    }
  };

  return (
    <section
      className={styles.setup}
      aria-labelledby={headingId}
      data-setup-state={report ? (report.ok ? "complete" : "incomplete") : "idle"}
    >
      <h3 id={headingId} className={styles.title}>
        {t("computer.setup.title", "Set up Dirgha Computer Use")}
      </h3>
      <p className={styles.intro}>
        {t(
          "computer.setup.intro",
          "One step installs the Savvy engine, records the model profile, enables computer use in your Dirgha config, and runs the offline smoke test.",
        )}
      </p>
      {runner ? (
        <form className={styles.form} onSubmit={(event) => void submit(event)}>
          <label className={styles.label} htmlFor={modelId}>
            {t("computer.setup.model", "Model profile")}
          </label>
          <select
            id={modelId}
            className={styles.control}
            value={model}
            onChange={(event) => setModel(event.target.value)}
            disabled={running}
          >
            {SAVVY_MODEL_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
          <label className={styles.label} htmlFor={baseUrlId}>
            {t("computer.setup.baseUrl", "Model server URL (optional)")}
          </label>
          <input
            id={baseUrlId}
            className={styles.control}
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            placeholder={DEFAULT_SAVVY_BASE_URL}
            disabled={running}
            spellCheck={false}
          />
          <label className={styles.label} htmlFor={apiKeyEnvId}>
            {t("computer.setup.apiKeyEnv", "API key env var (optional)")}
          </label>
          <input
            id={apiKeyEnvId}
            className={styles.control}
            value={apiKeyEnv}
            onChange={(event) => setApiKeyEnv(event.target.value)}
            placeholder="SAVVY_API_KEY"
            disabled={running}
            spellCheck={false}
          />
          <button type="submit" className={styles.run} disabled={running}>
            {running
              ? t("computer.setup.running", "Setting up…")
              : t("computer.setup.run", "Set up computer use")}
          </button>
        </form>
      ) : (
        <p className={styles.cliOnly} role="note">
          {t(
            "computer.setup.cliOnly",
            "Run this command in a terminal to install, enable and smoke test the engine:",
          )}{" "}
          <code>dirgha computer setup</code>
        </p>
      )}
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
      {report ? (
        <div
          className={styles.report}
          role="status"
          aria-live="polite"
          data-ok={report.ok ? "true" : "false"}
        >
          <p className={styles.summary}>
            {!report.ok
              ? t(
                  "computer.setup.incomplete",
                  "Setup incomplete — fix the failed step and run it again.",
                )
              : report.steps.some((step) => step.status === "warn")
                ? t(
                    "computer.setup.completeWithWarnings",
                    "Setup complete with warnings: engine, enable and smoke test finished; check the model step.",
                  )
                : t(
                    "computer.setup.complete",
                    "Setup complete: engine, model, enable and smoke test finished.",
                  )}
          </p>
          <ol className={styles.steps}>
            {report.steps.map((step) => (
              <li key={step.id} className={styles.step} data-status={step.status}>
                <span className={styles.stepName}>{STEP_LABEL[step.id]}</span>
                <span className={styles.stepStatus}>{STATUS_LABEL[step.status]}</span>
                <span className={styles.stepDetail}>{step.detail}</span>
                {step.hint && step.status !== "pass" ? (
                  <span className={styles.stepHint}>{step.hint}</span>
                ) : null}
              </li>
            ))}
          </ol>
          {report.nextSteps.length > 0 ? (
            <>
              <p className={styles.nextTitle}>
                {t("computer.setup.next", "Next steps")}
              </p>
              <ul className={styles.nextSteps}>
                {report.nextSteps.map((next) => (
                  <li key={next}>{next}</li>
                ))}
              </ul>
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
