import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { BROWSER_CONSOLE_LIMIT, useBrowserRun } from "./useBrowserRun";
import type { BrowserRunOptions } from "./useBrowserRun";
import styles from "./BrowserUsePanel.module.css";

export type BrowserLayout = "narrow" | "medium" | "wide";

/** Editor-pane widths: beside a thread on a laptop, the inspector is narrow. */
export function browserLayout(width: number): BrowserLayout {
  if (width < 640) return "narrow";
  if (width < 1080) return "medium";
  return "wide";
}

/** The window width, updated on resize; jsdom tests set innerWidth directly. */
export function useViewportWidth(): number {
  const [width, setWidth] = useState(() =>
    typeof window === "undefined" ? 1280 : window.innerWidth,
  );
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return width;
}

export interface BrowserPreviewRendererProps {
  url: string;
  title: string;
  agentDriving: boolean;
}

export type BrowserPreviewRenderer = (
  props: BrowserPreviewRendererProps,
) => ReactNode;

/**
 * The web-build renderer: a sandboxed iframe. `allow-same-origin` is kept
 * because local dev pages rely on their own storage; it is only a hazard
 * when the framed document shares the parent's origin, which the loopback
 * policy already keeps out of the app's own origin.
 */
export function IframePreview({
  url,
  title,
  agentDriving,
}: BrowserPreviewRendererProps) {
  return (
    <iframe
      className={styles.frame}
      src={url}
      title={title || "Embedded browser preview"}
      sandbox="allow-scripts allow-forms allow-same-origin allow-popups"
      referrerPolicy="no-referrer"
      data-agent-driving={agentDriving}
    />
  );
}

export interface BrowserUsePanelProps extends BrowserRunOptions {
  /** Tests inject a fake page; the app renders the iframe above. */
  renderer?: BrowserPreviewRenderer;
}

export function BrowserUsePanel({
  renderer,
  ...options
}: BrowserUsePanelProps) {
  const { t } = useTranslation();
  const run = useBrowserRun(options);
  const layout = browserLayout(useViewportWidth());
  const Preview = renderer ?? IframePreview;
  const activeStep = run.stepIndex >= 0 ? run.steps[run.stepIndex] : null;
  const agentActive = run.phase === "agent" || run.phase === "paused";
  const canStart =
    run.bridgeReady &&
    run.steps.length > 0 &&
    ["ready", "stopped", "done"].includes(run.phase);

  return (
    <div className={styles.panel} data-layout={layout}>
      <header className={styles.heading}>
        <div>
          <p className={styles.eyebrow}>
            {t("browser.eyebrow", "Browser use")}
          </p>
          <h2>{t("browser.title", "Embedded preview")}</h2>
        </div>
      </header>

      <form
        className={styles.addressBar}
        onSubmit={(event) => {
          event.preventDefault();
          void run.open();
        }}
      >
        <input
          aria-label={t("browser.address", "Preview address")}
          value={run.draftUrl}
          onChange={(event) => run.setDraftUrl(event.target.value)}
          placeholder="http://localhost:3000/"
          spellCheck={false}
        />
        <button type="submit" disabled={run.phase === "loading"}>
          {run.phase === "loading"
            ? t("browser.opening", "Opening…")
            : t("browser.open", "Open")}
        </button>
      </form>
      <p className={styles.originNote}>
        {t(
          "browser.originPolicy",
          "Only localhost pages and allowlisted origins can be previewed.",
        )}
      </p>

      {run.blockedMessage ? (
        <p className={styles.blocked} role="alert">
          {run.blockedMessage}
        </p>
      ) : null}
      {run.errorMessage ? (
        <p className={styles.error} role="alert">
          {run.errorMessage}
        </p>
      ) : null}

      <section className={styles.stage} aria-label={t("browser.preview", "Preview")}>
        <div className={styles.stageBar}>
          <span
            className={styles.dot}
            data-live={run.url ? "true" : "false"}
            aria-hidden="true"
          />
          <span className={styles.stageUrl}>
            {run.url || t("browser.noTarget", "No page loaded")}
          </span>
          {run.title ? (
            <span className={styles.stageTitle}>{run.title}</span>
          ) : null}
        </div>
        <div className={styles.stageBody} data-agent-driving={agentActive}>
          {run.url ? (
            <Preview
              url={run.url}
              title={run.title}
              agentDriving={run.phase === "agent"}
            />
          ) : (
            <p className={styles.muted}>
              {t(
                "browser.emptyPreview",
                "Open a localhost page to preview it here.",
              )}
            </p>
          )}
        </div>
      </section>

      {agentActive ? (
        <div
          className={styles.control}
          data-phase={run.phase}
          role="status"
          aria-live="polite"
        >
          <div className={styles.controlText}>
            <strong>
              {run.phase === "agent"
                ? t("browser.agentDriving", "Agent is driving")
                : t("browser.agentPaused", "Agent paused")}
            </strong>
            <span>{run.url}</span>
            {activeStep ? (
              <small>
                {t("browser.step", "Step {{current}} of {{total}}: {{label}}", {
                  current: run.stepIndex + 1,
                  total: run.steps.length,
                  label: activeStep.label,
                })}
              </small>
            ) : null}
            {run.phase === "paused" ? (
              <small>
                {t("browser.youControl", "You have control of the page.")}
              </small>
            ) : null}
          </div>
          <div className={styles.controlActions}>
            {run.phase === "agent" ? (
              <button type="button" onClick={run.takeOver}>
                {t("browser.takeOver", "Take over")}
              </button>
            ) : (
              <button type="button" onClick={run.resumeAgent}>
                {t("browser.resume", "Resume agent")}
              </button>
            )}
            <button
              type="button"
              className={styles.stop}
              onClick={() => void run.stop()}
            >
              {t("browser.stop", "Stop")}
            </button>
          </div>
        </div>
      ) : null}

      {run.phase === "stopped" ? (
        <p className={styles.notice} role="status">
          {t("browser.stopped", "Agent stopped. The page is still loaded.")}
        </p>
      ) : null}
      {run.phase === "done" ? (
        <p className={styles.notice} role="status">
          {t("browser.done", "Agent finished its steps.")}
        </p>
      ) : null}

      <div className={styles.actions}>
        <button type="button" disabled={!canStart} onClick={run.startAgent}>
          {t("browser.runAgent", "Run agent")}
        </button>
        <button
          type="button"
          disabled={!run.bridgeReady || !run.url}
          onClick={() => void run.capture()}
        >
          {t("browser.capture", "Capture screenshot")}
        </button>
        {run.steps.length > 0 ? (
          <span className={styles.stepCount}>
            {t("browser.queued", "{{count}} steps queued", {
              count: run.steps.length,
            })}
          </span>
        ) : null}
      </div>
      {!run.bridgeReady ? (
        <p className={styles.notice}>
          {t(
            "browser.bridgeMissing",
            "The browser bridge is not connected, so agent control, console capture and screenshots are unavailable. The preview still opens the page.",
          )}
        </p>
      ) : null}

      <section className={styles.console} aria-label={t("browser.console", "Page console")}>
        <header>
          <h3>{t("browser.console", "Page console")}</h3>
          <span>{run.console.length}</span>
        </header>
        {run.console.length === 0 ? (
          <p className={styles.muted}>
            {t("browser.consoleEmpty", "No console messages yet.")}
          </p>
        ) : (
          <ol>
            {run.console.slice(-BROWSER_CONSOLE_LIMIT).map((entry) => (
              <li key={entry.id} data-level={entry.level}>
                <span className={styles.level}>{entry.level}</span>
                <code>{entry.text}</code>
                {entry.source || entry.timestamp ? (
                  <small>
                    {[entry.source, entry.timestamp]
                      .filter(Boolean)
                      .join(" · ")}
                  </small>
                ) : null}
              </li>
            ))}
          </ol>
        )}
      </section>

      <section
        className={styles.artifacts}
        aria-label={t("browser.artifacts", "Browser artifacts")}
      >
        <h3>{t("browser.artifacts", "Browser artifacts")}</h3>
        {run.artifacts.length === 0 ? (
          <p className={styles.muted}>
            {t(
              "browser.artifactsEmpty",
              "Stopping a run or capturing a screenshot saves an artifact here.",
            )}
          </p>
        ) : (
          run.artifacts.map((artifact) => (
            <article key={artifact.id} className={styles.artifact}>
              <header>
                <strong>{artifact.title || artifact.url}</strong>
                <span>{artifact.stopReason}</span>
              </header>
              {artifact.screenshotBase64 && artifact.mediaType ? (
                <img
                  src={`data:${artifact.mediaType};base64,${artifact.screenshotBase64}`}
                  alt={t("browser.screenshotAlt", "Screenshot of {{url}}", {
                    url: artifact.url,
                  })}
                />
              ) : (
                <p className={styles.muted}>
                  {artifact.screenshotError
                    ? t(
                        "browser.screenshotFailed",
                        "Screenshot unavailable: {{message}}",
                        { message: artifact.screenshotError },
                      )
                    : t(
                        "browser.noScreenshot",
                        "No screenshot was captured.",
                      )}
                </p>
              )}
              <dl>
                <div>
                  <dt>{t("browser.artifact.url", "URL")}</dt>
                  <dd>{artifact.url}</dd>
                </div>
                <div>
                  <dt>{t("browser.artifact.capturedAt", "Captured")}</dt>
                  <dd>
                    <time dateTime={artifact.createdAt}>
                      {new Date(artifact.createdAt).toLocaleString()}
                    </time>
                  </dd>
                </div>
                <div>
                  <dt>{t("browser.artifact.screenshot", "Screenshot")}</dt>
                  <dd>
                    {artifact.mediaType
                      ? `${artifact.screenshotBytes} B · ${artifact.width}×${artifact.height}`
                      : "—"}
                  </dd>
                </div>
                <div>
                  <dt>{t("browser.artifact.steps", "Steps run")}</dt>
                  <dd>{artifact.stepsRun}</dd>
                </div>
                <div>
                  <dt>{t("browser.artifact.duration", "Duration")}</dt>
                  <dd>{artifact.durationMs} ms</dd>
                </div>
                <div>
                  <dt>{t("browser.artifact.console", "Console entries")}</dt>
                  <dd>{artifact.console.length}</dd>
                </div>
              </dl>
              {artifact.lastError ? (
                <p className={styles.lastError} role="alert">
                  {t("browser.lastError", "Last error: {{text}}", {
                    text: artifact.lastError.text,
                  })}
                </p>
              ) : null}
            </article>
          ))
        )}
      </section>
    </div>
  );
}
