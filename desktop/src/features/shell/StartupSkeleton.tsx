import { useTranslation } from "react-i18next";

import "../../styles/startup.css";

/**
 * Non-blank first paint while the runtime connects (W73). It fills the
 * workspace section with the same row structure as the real shell — chrome
 * row, thread header, conversation viewport, composer — so replacing it with
 * the real shell does not shift layout. Decorative bars only: no fake
 * projects, sessions, or messages. The connecting label is screen-reader
 * only, so it adds no height the real shell does not have.
 */
export function StartupSkeleton({ label }: { label?: string }) {
  const { t } = useTranslation();
  const text =
    label ?? t("app.startup.connecting", "Connecting to the local App Server…");

  return (
    <div
      className="dirgha-startup"
      role="status"
      aria-busy="true"
      aria-label={text}
      data-startup-skeleton
    >
      <span className="dirgha-startup-label" aria-hidden="true">
        {text}
      </span>
      <div className="dirgha-startup-chrome" aria-hidden="true">
        <span className="dirgha-startup-bar dirgha-startup-bar-tab" />
        <span className="dirgha-startup-bar dirgha-startup-bar-tab-short" />
        <span className="dirgha-startup-bar dirgha-startup-bar-pane" />
      </div>
      <div className="dirgha-startup-header" aria-hidden="true">
        <span className="dirgha-startup-bar dirgha-startup-bar-title" />
      </div>
      <div className="dirgha-startup-viewport" aria-hidden="true">
        <span className="dirgha-startup-bar dirgha-startup-bar-line" />
        <span className="dirgha-startup-bar dirgha-startup-bar-line-indent" />
        <span className="dirgha-startup-bar dirgha-startup-bar-line-short" />
      </div>
      <div className="dirgha-startup-composer" aria-hidden="true">
        <span className="dirgha-startup-bar dirgha-startup-bar-composer" />
      </div>
    </div>
  );
}
