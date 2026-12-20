/**
 * Identity & access — the signed-in account, its organization memberships,
 * account switching, sign-out, and the devices/access tokens issued to the
 * active organization.
 *
 * Everything comes from the injected `IdentityClient`; this component never
 * invents a user, a session or a revoke result. It also never persists
 * anything: storage and credential clearing belong to the caller's client.
 * The four honest states are loading, not-signed-in, ready and unavailable
 * (with `unconfigured` called out separately), and an action that fails keeps
 * the last real snapshot on screen beside a `role="alert"` message.
 */

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { NARROW_LAYOUT } from "../../app/layout";
import { useMediaQuery } from "../../app/useMediaQuery";
import { confirmAction } from "../../platform/confirmAction";
import page from "../management/ManagementWorkspace.module.css";
import { IdentityAccount } from "./IdentityAccount";
import {
  identityErrorKind,
  identityErrorMessage,
  type IdentityErrorKind,
  type IdentityMembership,
  type IdentitySession,
  type IdentitySnapshot,
} from "./identityContract";
import type { IdentityClient } from "./identityClient";
import styles from "./IdentityPanel.module.css";

export interface IdentityPanelProps {
  client: IdentityClient;
}

type View =
  | { phase: "loading" }
  | { phase: "signed_out" }
  | { phase: "ready"; snapshot: IdentitySnapshot }
  | { phase: "error"; kind: IdentityErrorKind; message: string };

export function IdentityPanel({ client }: IdentityPanelProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const errorTitleId = useId();
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const narrow = useMediaQuery(NARROW_LAYOUT);
  const [view, setView] = useState<View>({ phase: "loading" });
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setBusy("load");
    setActionError(null);
    try {
      const next = await client.load();
      setView(
        next.status === "signed_out"
          ? { phase: "signed_out" }
          : { phase: "ready", snapshot: next.snapshot },
      );
    } catch (error) {
      setView({
        phase: "error",
        kind: identityErrorKind(error),
        message: identityErrorMessage(error),
      });
    } finally {
      setBusy(null);
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = useCallback(
    async (label: string, action: () => Promise<void>) => {
      setBusy(label);
      setActionError(null);
      try {
        await action();
      } catch (error) {
        setActionError(identityErrorMessage(error));
      } finally {
        setBusy(null);
      }
    },
    [],
  );

  const switchTo = (membership: IdentityMembership) => {
    void run(`switch:${membership.id}`, async () => {
      await client.switchAccount(membership.id);
      const next = await client.load();
      if (next.status !== "ready") {
        setView({ phase: "signed_out" });
        return;
      }
      setView({ phase: "ready", snapshot: next.snapshot });
      setNotice(
        t("identity.notice.switched", "Switched to {{name}}.", {
          name: membership.name,
        }),
      );
    });
  };

  const signOut = () => {
    void (async () => {
      const confirmed = await confirmAction(
        t(
          "identity.confirm.signOut",
          "Sign out of this device? Tokens already issued to other devices stay valid until you revoke them below.",
        ),
        {
          title: t("identity.confirm.signOutTitle", "Sign out"),
          confirmLabel: t("identity.signOut", "Sign out"),
          cancelLabel: t("identity.cancel", "Cancel"),
          destructive: true,
        },
      ).catch(() => false);
      if (!confirmed) return;
      await run("signout", async () => {
        await client.signOut();
        setView({ phase: "signed_out" });
        setNotice(t("identity.notice.signedOut", "Signed out on this device."));
      });
    })();
  };

  const revoke = (session: IdentitySession) => {
    void (async () => {
      const confirmed = await confirmAction(
        t(
          "identity.confirm.revoke",
          "Revoke {{label}}? Any app or device using it stops working immediately.",
          { label: session.label },
        ),
        {
          title: t("identity.confirm.revokeTitle", "Revoke access"),
          confirmLabel: t("identity.revoke", "Revoke"),
          cancelLabel: t("identity.cancel", "Cancel"),
          destructive: true,
        },
      ).catch(() => false);
      if (!confirmed) return;
      await run(`revoke:${session.id}`, async () => {
        await client.revokeSession(session.id);
        const next = await client.load();
        if (next.status !== "ready") {
          setView({ phase: "signed_out" });
          return;
        }
        setView({ phase: "ready", snapshot: next.snapshot });
        setNotice(
          t("identity.notice.revoked", "Revoked {{label}}.", {
            label: session.label,
          }),
        );
        headingRef.current?.focus();
      });
    })();
  };

  const snapshot = view.phase === "ready" ? view.snapshot : null;

  return (
    <section
      className={`${page.section} ${styles.panel}`}
      aria-labelledby={titleId}
      aria-busy={busy !== null}
      data-layout={narrow ? "narrow" : "wide"}
    >
      <header className={page.sectionHeader}>
        <div>
          <h2 id={titleId} ref={headingRef} tabIndex={-1}>
            {t("settings.section.identityAccess", "Identity & access")}
          </h2>
          <p>{client.description}</p>
        </div>
      </header>

      {notice ? (
        <p role="status" className={styles.notice}>
          {notice}
        </p>
      ) : null}
      {actionError ? (
        <p role="alert" className={styles.error}>
          {actionError}
        </p>
      ) : null}

      {view.phase === "loading" ? (
        <p role="status" className={page.note}>
          {t("identity.loading", "Loading the account…")}
        </p>
      ) : null}

      {view.phase === "signed_out" ? (
        <div className={page.card} data-state="signed-out">
          <h3>{t("identity.signedOut.title", "Not signed in")}</h3>
          <p>
            {t(
              "identity.signedOut.body",
              "This device has no signed-in account. Sign in through the Control plane workspace, then return here.",
            )}
          </p>
        </div>
      ) : null}

      {view.phase === "error" ? (
        <div
          className={page.card}
          data-state={view.kind}
          aria-labelledby={errorTitleId}
        >
          <h3 id={errorTitleId}>
            {view.kind === "unconfigured"
              ? t(
                  "identity.unconfigured.title",
                  "Identity service is not configured",
                )
              : t(
                  "identity.unavailable.title",
                  "Identity service unavailable",
                )}
          </h3>
          <p>{view.message}</p>
          {view.kind === "unconfigured" ? (
            <p className={page.note}>
              {t(
                "identity.unconfigured.hint",
                "Open the Control plane workspace to connect one; this page will read the account from there.",
              )}
            </p>
          ) : (
            <button
              type="button"
              className={page.secondaryButton}
              disabled={busy !== null}
              onClick={() => void load()}
            >
              {t("identity.retry", "Try again")}
            </button>
          )}
        </div>
      ) : null}

      {snapshot ? (
        <IdentityAccount
          snapshot={snapshot}
          busy={busy}
          onSwitch={switchTo}
          onSignOut={signOut}
          onRevoke={revoke}
        />
      ) : null}
    </section>
  );
}
