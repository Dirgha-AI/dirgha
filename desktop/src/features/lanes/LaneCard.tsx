/**
 * One worktree lane: branch facts, its sessions, and the branch's pull request
 * stack in bottom-to-top order.
 *
 * Everything shown here is a reported value or an explicit unknown. The only
 * actions are switching to a session and opening a reported http(s) PR link;
 * stack order is read-only because the app server has no reorder method.
 */

import { ArrowRight, GitBranch, GitPullRequest } from "lucide-react";
import { useTranslation } from "react-i18next";

import { primarySession } from "./lanesModel";
import {
  aheadBehindLabel,
  laneBase,
  laneHeading,
  reviewLabel,
  reviewTone,
  stateLabel,
} from "./lanePresentation";
import type { Lane } from "./lanesTypes";
import styles from "./LanesPage.module.css";

export interface LaneCardProps {
  lane: Lane;
  /** Opens the lane's most recent session in the threads view. */
  onSwitchLane?(threadId: string): void;
}

export function LaneCard({ lane, onSwitchLane }: LaneCardProps) {
  const { t } = useTranslation();
  const session = primarySession(lane);
  const base = laneBase(lane);
  const heading = laneHeading(lane);
  const facts = [
    {
      term: t("lanes.branch", "Branch"),
      value: lane.branch ?? (lane.detached ? "Detached" : "Unknown"),
    },
    {
      term: t("lanes.base", "Base"),
      value: base
        ? base.source === "stack"
          ? `${base.value} (from the stack)`
          : base.value
        : "Unknown",
    },
    { term: t("lanes.aheadBehind", "Ahead/behind"), value: aheadBehindLabel(lane) },
  ];

  return (
    <li className={styles.lane} data-lane-key={lane.key}>
      <article aria-label={t("lanes.lane", "Lane {{name}}", { name: heading })}>
        <header className={styles.laneHeader}>
          <div className={styles.laneIdentity}>
            <h2 className={styles.laneTitle}>
              <GitBranch aria-hidden="true" size={16} />
              {heading}
            </h2>
            <p className={styles.lanePath} title={lane.worktreePath ?? undefined}>
              {lane.worktreePath ??
                lane.workspacePath ??
                t("lanes.workspaceUnknown", "Workspace unknown")}
            </p>
          </div>
          <button
            type="button"
            className={styles.switchButton}
            disabled={!onSwitchLane || !session}
            onClick={() => {
              if (session) onSwitchLane?.(session.id);
            }}
            aria-label={t("lanes.switchTo", "Switch to {{name}}", {
              name: heading,
            })}
          >
            {t("lanes.switch", "Switch lane")}
            <ArrowRight aria-hidden="true" size={14} />
          </button>
        </header>

        {lane.unattached ? (
          <p className={styles.note}>
            {t(
              "lanes.unattached",
              "These sessions run in the project checkout, not a worktree.",
            )}
          </p>
        ) : null}
        {lane.missingWorktree ? (
          <p className={styles.warning} role="note">
            {t(
              "lanes.missingWorktree",
              "Worktree not found in the worktree list. Branch, base and ahead/behind are unknown.",
            )}
          </p>
        ) : null}
        {!lane.missingWorktree && lane.statusUnavailable ? (
          <p className={styles.warning} role="note">
            {t(
              "lanes.statusUnknown",
              "Git status could not be read for this worktree. Branch, base and ahead/behind are unknown.",
            )}
          </p>
        ) : null}
        {lane.detached ? (
          <p className={styles.warning} role="note">
            {t("lanes.detached", "Detached HEAD: this worktree has no branch.")}
          </p>
        ) : null}

        <dl className={styles.facts}>
          {facts.map((fact) => (
            <div key={fact.term} className={styles.fact}>
              <dt>{fact.term}</dt>
              <dd>{fact.value}</dd>
            </div>
          ))}
        </dl>

        {lane.conflicts.length > 0 ? (
          <ul className={styles.conflicts} role="note">
            {lane.conflicts.map((conflict) => (
              <li key={conflict}>{conflict}</li>
            ))}
          </ul>
        ) : null}

        <section className={styles.section} aria-label={t("lanes.sessions", "Sessions")}>
          <h3 className={styles.sectionTitle}>
            {t("lanes.sessions", "Sessions")} ({lane.sessions.length})
          </h3>
          {lane.sessions.length === 0 ? (
            <p className={styles.note}>
              {t("lanes.noSessions", "No sessions in this worktree yet.")}
            </p>
          ) : (
            <ul className={styles.sessions}>
              {lane.sessions.map((item) => (
                <li key={item.id} className={styles.session}>
                  <span className={styles.sessionTitle}>{item.title}</span>
                  <span className={styles.sessionStatus}>{item.status}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section
          className={styles.section}
          aria-label={t("lanes.pullRequests", "Pull requests")}
        >
          <h3 className={styles.sectionTitle}>
            <GitPullRequest aria-hidden="true" size={14} />
            {t("lanes.stack", "Pull requests (bottom to top)")}
          </h3>
          {lane.stackSource === "unavailable" ? (
            <p className={styles.note}>
              {t(
                "lanes.stackUnavailable",
                "Pull request data is unavailable from this host: the app server has no pull request method in this build.",
              )}
            </p>
          ) : lane.pullRequests.length === 0 ? (
            <p className={styles.note}>
              {t(
                "lanes.stackEmpty",
                "No pull requests reported for this branch.",
              )}
            </p>
          ) : (
            <>
              <ol className={styles.stack}>
                {lane.pullRequests.map((pullRequest, index) => (
                  <li key={pullRequest.number} className={styles.pullRequest}>
                    <span className={styles.stackIndex} aria-hidden="true">
                      {index + 1}
                    </span>
                    <span className={styles.pullRequestNumber}>
                      #{pullRequest.number}
                    </span>
                    <span className={styles.pullRequestTitle}>
                      {pullRequest.title}
                    </span>
                    <span className={styles.stateChip} data-state={pullRequest.state}>
                      {stateLabel(pullRequest.state)}
                    </span>
                    <span
                      className={styles.reviewChip}
                      data-review={pullRequest.review}
                      data-tone={reviewTone(pullRequest.review)}
                    >
                      {reviewLabel(pullRequest.review)}
                    </span>
                    {pullRequest.url ? (
                      <a
                        className={styles.prLink}
                        href={pullRequest.url}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={t("lanes.openPr", "Open PR #{{number}}", {
                          number: pullRequest.number,
                        })}
                      >
                        {t("lanes.openPrShort", "Open PR")}
                      </a>
                    ) : (
                      <span className={styles.note}>
                        {t("lanes.noLink", "No link reported")}
                      </span>
                    )}
                  </li>
                ))}
              </ol>
              {lane.stackIncomplete ? (
                <p className={styles.warning} role="note">
                  {t(
                    "lanes.stackIncomplete",
                    "Stack order is incomplete: the reported base/head chain has a cycle or duplicate head, so unreachable pull requests are listed after the chain.",
                  )}
                </p>
              ) : null}
              <p className={styles.note}>
                {t(
                  "lanes.readOnlyStack",
                  "Stack order is read-only in this build: the app server exposes no reorder method.",
                )}
              </p>
            </>
          )}
        </section>
      </article>
    </li>
  );
}
