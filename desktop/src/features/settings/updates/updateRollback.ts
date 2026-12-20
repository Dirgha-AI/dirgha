/**
 * Update rollback policy for the desktop Updates card.
 *
 * A failed update must be reported as a failure and, when a valid earlier
 * version is known, offer the user an explicit rollback to it. Rollback is
 * only reported as complete after the injected restore step resolves; a
 * failed restore stays an honest failure instead of claiming success.
 */

import { compareSemver, parseSemver } from "./semver";

export interface UpdateAttempt {
  /** Version that was installed before the update attempt. */
  previousVersion: string;
  /** Version the update was trying to install. */
  attemptedVersion: string;
}

export type RollbackOffer =
  | {
      available: true;
      previousVersion: string;
      attemptedVersion: string;
      message: string;
    }
  | {
      available: false;
      previousVersion: string | null;
      attemptedVersion: string;
      message: string;
    };

export type RollbackOutcome =
  | {
      kind: "rolled-back";
      previousVersion: string;
      attemptedVersion: string;
      message: string;
    }
  | {
      kind: "rollback-failed";
      previousVersion: string;
      attemptedVersion: string;
      message: string;
    }
  | { kind: "unavailable"; message: string; previousVersion: string | null };

function errorMessage(error: unknown): string {
  if (error === undefined) return "";
  if (error instanceof Error) return error.message;
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof (error as { message: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return String(error);
}

/**
 * Describe the state after an update attempt failed. The message always says
 * the update failed; rollback is offered only when the previous version is a
 * valid semantic version strictly older than the attempted version.
 */
export function rollbackOfferAfterFailure(
  attempt: UpdateAttempt,
  error?: unknown,
): RollbackOffer {
  const attemptedVersion = attempt.attemptedVersion.trim();
  const previousVersion = attempt.previousVersion.trim();
  const detail = errorMessage(error);
  const suffix = detail ? `: ${detail}` : "";
  const attemptedValid = parseSemver(attemptedVersion) !== null;
  const previousValid = parseSemver(previousVersion) !== null;

  if (!attemptedValid || !previousValid) {
    return {
      available: false,
      previousVersion: previousValid ? previousVersion : null,
      attemptedVersion,
      message: `The update did not complete${suffix}. The previous version is unknown, so rollback is unavailable.`,
    };
  }
  if (compareSemver(previousVersion, attemptedVersion) >= 0) {
    return {
      available: false,
      previousVersion,
      attemptedVersion,
      message: `The update to ${attemptedVersion} failed${suffix}. There is no earlier version to roll back to.`,
    };
  }
  return {
    available: true,
    previousVersion,
    attemptedVersion,
    message: `The update to ${attemptedVersion} failed${suffix}. You can roll back to ${previousVersion}.`,
  };
}

export type UpdateRestore = (target: {
  previousVersion: string;
  attemptedVersion: string;
}) => Promise<void>;

/**
 * Perform an offered rollback through an injected restore step. Never calls
 * restore for an unavailable offer, and only returns `rolled-back` when the
 * restore resolves.
 */
export async function rollbackUpdate(
  offer: RollbackOffer,
  restore: UpdateRestore,
): Promise<RollbackOutcome> {
  if (!offer.available) {
    return {
      kind: "unavailable",
      message: offer.message,
      previousVersion: offer.previousVersion,
    };
  }
  try {
    await restore({
      previousVersion: offer.previousVersion,
      attemptedVersion: offer.attemptedVersion,
    });
  } catch (cause) {
    const detail = errorMessage(cause);
    return {
      kind: "rollback-failed",
      previousVersion: offer.previousVersion,
      attemptedVersion: offer.attemptedVersion,
      message: `Rollback to ${offer.previousVersion} did not complete${detail ? `: ${detail}` : "."}`,
    };
  }
  return {
    kind: "rolled-back",
    previousVersion: offer.previousVersion,
    attemptedVersion: offer.attemptedVersion,
    message: `Rolled back to ${offer.previousVersion}.`,
  };
}
