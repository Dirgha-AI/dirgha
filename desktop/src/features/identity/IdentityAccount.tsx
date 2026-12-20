/**
 * The ready half of Identity & access: the signed-in account, organization
 * memberships, and the device/access-token list. Presentation and copy only;
 * the panel above owns loading, errors and action prompts.
 */

import { useTranslation } from "react-i18next";

import page from "../management/ManagementWorkspace.module.css";
import type {
  IdentityMembership,
  IdentitySession,
  IdentitySessionKind,
  IdentitySnapshot,
} from "./identityContract";
import styles from "./IdentityPanel.module.css";

export interface IdentityAccountProps {
  snapshot: IdentitySnapshot;
  /** Action currently running, e.g. `switch:wsp_2` or `revoke:atk_1`. */
  busy: string | null;
  onSwitch(membership: IdentityMembership): void;
  onSignOut(): void;
  onRevoke(session: IdentitySession): void;
}

function formatLastUsed(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function IdentityAccount({
  snapshot,
  busy,
  onSwitch,
  onSignOut,
  onRevoke,
}: IdentityAccountProps) {
  const { t } = useTranslation();
  const kindLabel = (kind: IdentitySessionKind): string =>
    kind === "device"
      ? t("identity.sessions.device", "Device")
      : t("identity.sessions.accessToken", "Access token");

  return (
    <div className={styles.grid}>
      <div className={page.card}>
        <div className={styles.cardHeader}>
          <div className={styles.account}>
            <p className={page.eyebrow}>
              {t("identity.signedInAs", "Signed in as")}
            </p>
            <strong className={styles.userName}>{snapshot.user.name}</strong>
            <span className={styles.userEmail}>{snapshot.user.email}</span>
          </div>
          <button
            type="button"
            className={page.secondaryButton}
            disabled={busy !== null}
            onClick={onSignOut}
          >
            {busy === "signout"
              ? t("identity.signingOut", "Signing out…")
              : t("identity.signOut", "Sign out")}
          </button>
        </div>
      </div>

      <div className={page.card}>
        <h3>{t("identity.organizations", "Organizations")}</h3>
        {snapshot.memberships.length === 0 ? (
          <p className={page.note}>
            {t(
              "identity.organizations.empty",
              "No organizations are attached to this account.",
            )}
          </p>
        ) : (
          <ul className={styles.memberships}>
            {snapshot.memberships.map((membership) => {
              const current = membership.id === snapshot.activeMembershipId;
              const switching = busy === `switch:${membership.id}`;
              return (
                <li
                  key={membership.id}
                  className={styles.membership}
                  data-current={current ? "true" : "false"}
                >
                  <div className={styles.membershipText}>
                    <strong>{membership.name}</strong>
                    <span className={styles.membershipMeta}>
                      {membership.role
                        ? `${membership.slug} · ${membership.role}`
                        : membership.slug}
                    </span>
                  </div>
                  <div className={styles.membershipActions}>
                    {current ? (
                      <span className={page.badge} data-status="connected">
                        {t("identity.current", "Current")}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      className={page.secondaryButton}
                      disabled={current || busy !== null}
                      aria-label={t("identity.switchTo", "Switch to {{name}}", {
                        name: membership.name,
                      })}
                      onClick={() => onSwitch(membership)}
                    >
                      {switching
                        ? t("identity.switching", "Switching…")
                        : t("identity.switch", "Switch account")}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className={`${page.card} ${styles.sessionsCard}`}>
        <h3>{t("identity.sessions.title", "Devices & sessions")}</h3>
        <p className={page.note}>
          {t(
            "identity.sessions.body",
            "Devices paired to the active organization and the access tokens issued to them. Only access tokens can be revoked here.",
          )}
        </p>
        {snapshot.sessions.status === "unavailable" ? (
          <p className={page.note} data-status="unavailable">
            {t(
              "identity.sessions.unavailable",
              "The device and session list is unavailable — {{reason}}",
              { reason: snapshot.sessions.reason },
            )}
          </p>
        ) : snapshot.sessions.items.length === 0 ? (
          <p className={page.note}>
            {t(
              "identity.sessions.empty",
              "No devices or access tokens are registered for this organization.",
            )}
          </p>
        ) : (
          <>
            <div className={styles.tableWrap}>
              <table className={page.usageTable}>
                <caption className={styles.caption}>
                  {t(
                    "identity.sessions.caption",
                    "Devices and access tokens for the active organization",
                  )}
                </caption>
                <thead>
                  <tr>
                    <th scope="col">
                      {t("identity.sessions.name", "Device or credential")}
                    </th>
                    <th scope="col">{t("identity.sessions.kind", "Kind")}</th>
                    <th scope="col">
                      {t("identity.sessions.lastUsed", "Last used")}
                    </th>
                    <th scope="col">
                      {t("identity.sessions.action", "Action")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {snapshot.sessions.items.map((session) => {
                    const revoking = busy === `revoke:${session.id}`;
                    return (
                      <tr key={`${session.kind}:${session.id}`}>
                        <td>
                          <strong>{session.label}</strong>
                          {session.detail ? (
                            <span className={styles.detail}>
                              {session.detail}
                            </span>
                          ) : null}
                        </td>
                        <td>{kindLabel(session.kind)}</td>
                        <td>
                          {session.lastSeenAt
                            ? formatLastUsed(session.lastSeenAt)
                            : t("identity.sessions.never", "Never")}
                        </td>
                        <td>
                          {session.revocable ? (
                            <button
                              type="button"
                              className={page.secondaryButton}
                              disabled={busy !== null}
                              aria-label={t(
                                "identity.revokeLabel",
                                "Revoke {{label}}",
                                { label: session.label },
                              )}
                              onClick={() => onRevoke(session)}
                            >
                              {revoking
                                ? t("identity.revoking", "Revoking…")
                                : t("identity.revoke", "Revoke")}
                            </button>
                          ) : (
                            <span className={page.note}>
                              {t("identity.sessions.readOnly", "Read-only")}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {snapshot.sessions.omitted ? (
              <p className={page.note}>{snapshot.sessions.omitted}</p>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
