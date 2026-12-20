/**
 * Enterprise sign-in for the desktop shell.
 *
 * A pure view over an injected `SsoClient`: it never touches the protocol,
 * the vault or the browser. The snapshot it reads carries identity fields
 * only, so no token can reach the DOM. Every control stays in the tree at
 * every width (the 320/768/1440 matrix asserts this); the compact flag only
 * changes how the card is laid out, never what is reachable.
 */

import { useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";

import { NARROW_LAYOUT } from "../../app/layout";
import { useMediaQuery } from "../../app/useMediaQuery";
import type { SsoClient } from "./oidcClient";
import type { SsoSnapshot } from "./snapshot";
import { ssoErrorKey, ssoErrorText } from "./messages";
import styles from "./SignInPanel.module.css";

export function useSsoSnapshot(client: SsoClient): SsoSnapshot {
  return useSyncExternalStore(
    client.subscribe,
    client.snapshot,
    client.snapshot,
  );
}

function whoOf(snapshot: SsoSnapshot): string {
  const identity = snapshot.identity;
  if (!identity) return "";
  return identity.email ?? identity.name ?? identity.subject;
}

export function SignInPanel({
  client,
  showHeading = true,
}: {
  client: SsoClient;
  showHeading?: boolean;
}) {
  const { t } = useTranslation();
  const snapshot = useSsoSnapshot(client);
  const compact = useMediaQuery(NARROW_LAYOUT);
  const [busy, setBusy] = useState(false);

  const pending =
    snapshot.status === "authorizing" || snapshot.status === "exchanging";
  const signedIn = snapshot.status === "signed-in";
  const error = snapshot.error ?? snapshot.notice;

  const run = (action: () => Promise<unknown>) => {
    setBusy(true);
    let inFlight: Promise<unknown>;
    try {
      inFlight = action();
    } catch {
      setBusy(false);
      return;
    }
    // The client publishes failures as snapshot state; the rejection itself
    // is already represented, so it must not escape as an unhandled one.
    void inFlight.catch(() => undefined).finally(() => setBusy(false));
  };

  return (
    <section
      className={styles.panel}
      data-compact={compact ? "true" : "false"}
      aria-labelledby={showHeading ? "sso-title" : undefined}
      aria-label={
        showHeading
          ? undefined
          : t("sso.title", "Sign in with your identity provider")
      }
    >
      <header className={styles.header}>
        <div>
          <p className={styles.eyebrow}>
            {t("sso.eyebrow", "Enterprise sign-in")}
          </p>
          {showHeading ? (
            <h2 id="sso-title" className={styles.title}>
              {t("sso.title", "Sign in with your identity provider")}
            </h2>
          ) : null}
        </div>
        {signedIn ? <span className={styles.badge}>{t("sso.active", "Active")}</span> : null}
      </header>

      <p className={styles.explanation}>
        {signedIn
          ? t(
              "sso.signedInExplanation",
              "This desktop session is bound to your provider account and is refreshed in the background.",
            )
          : t(
              "sso.explanation",
              "Your browser opens the provider's page; nothing is typed into Dirgha, and the authorization code is exchanged on this machine.",
            )}
      </p>

      {snapshot.authorizationHost && pending ? (
        <p className={styles.provider}>
          {t("sso.provider", "Provider")}: {snapshot.authorizationHost}
        </p>
      ) : null}

      <div className={styles.status} aria-live="polite">
        {snapshot.status === "authorizing" ? (
          <p>{t("sso.waiting", "Waiting for your browser to finish signing in…")}</p>
        ) : null}
        {snapshot.status === "exchanging" ? (
          <p>{t("sso.exchanging", "Completing sign-in…")}</p>
        ) : null}
        {signedIn && snapshot.identity ? (
          <>
            <p className={styles.identity}>
              {t("sso.signedInAs", "Signed in as {{who}}", { who: whoOf(snapshot) })}
            </p>
            <p className={styles.meta}>
              {t("sso.sessionExpires", "Session valid until {{when}}", {
                when: new Date(snapshot.identity.expiresAt).toLocaleString(),
              })}
            </p>
          </>
        ) : null}
        {signedIn && snapshot.ephemeral ? (
          <p className={styles.meta}>
            {t(
              "sso.ephemeral",
              "This build keeps the session in memory only, so closing Dirgha signs you out.",
            )}
          </p>
        ) : null}
      </div>

      {error ? (
        <p className={styles.error} role="alert">
          {t(ssoErrorKey(error.code), ssoErrorText(error.code))}
        </p>
      ) : null}

      <div className={styles.actions}>
        {signedIn ? (
          <button
            type="button"
            className={styles.secondary}
            disabled={busy}
            onClick={() => run(() => client.signOut())}
          >
            {t("sso.signOut", "Sign out")}
          </button>
        ) : pending ? (
          <button
            type="button"
            className={styles.secondary}
            onClick={() => client.cancel()}
          >
            {t("sso.cancel", "Cancel")}
          </button>
        ) : (
          <button
            type="button"
            className={styles.primary}
            disabled={busy}
            onClick={() => run(() => client.signIn())}
          >
            {snapshot.status === "error"
              ? t("sso.retry", "Try again")
              : t("sso.signIn", "Sign in")}
          </button>
        )}
      </div>

      <p className={styles.footnote}>
        {t(
          "sso.footnote",
          "Tokens are held in the session store, never in web storage or logs.",
        )}
      </p>
    </section>
  );
}
