/**
 * Certificate pinning policy for the mobile shell.
 *
 * The adapter is pure: it decides whether a presented certificate chain
 * satisfies a pin set. Native transport code (Capacitor HTTP, URLSession,
 * OkHttp) injects the chain's SPKI hashes; nothing here depends on a specific
 * HTTP stack.
 *
 * Invariants:
 * - A release policy needs at least two pins (primary + backup) so one key can
 *   rotate without bricking installed clients.
 * - A release policy with no pins (or a single pin) fails closed: the adapter
 *   refuses the connection instead of silently falling back to system trust.
 * - Pins are matched against every hash in the presented chain, never only the
 *   leaf, so a certificate renewed from the same key keeps working.
 */

export type PinMode = "release" | "development";

export interface PinPolicyConfig {
  /** Host the pins belong to, e.g. `api.dirgha.ai` (no scheme, no path). */
  readonly host: string;
  /** SPKI hashes in `sha256/<base64>` form. Two or more in release. */
  readonly pins: readonly string[];
  readonly mode: PinMode;
  /**
   * Report-only keeps the connection but marks the decision as a violation.
   * It never relaxes the no-pin fail-closed rule.
   */
  readonly reportOnly?: boolean;
}

export interface PinPolicyValidation {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

export type PinFailureReason =
  | "no-pins"
  | "insufficient-pins"
  | "pin-mismatch"
  | "host-mismatch"
  | "invalid-policy";

export type PinDecision =
  | {
      readonly ok: true;
      readonly host: string;
      /** The pin that matched, or null when a development bypass or report-only path allowed the connection. */
      readonly matchedPin: string | null;
      readonly bypassed: boolean;
      readonly violation: boolean;
    }
  | {
      readonly ok: false;
      readonly host: string;
      readonly reason: PinFailureReason;
      readonly detail: string;
    };

export interface CertificatePinAdapter {
  readonly host: string;
  readonly mode: PinMode;
  readonly pinCount: number;
  validate(): PinPolicyValidation;
  evaluate(
    chainSpkiHashes: readonly string[],
    requestHost?: string,
  ): PinDecision;
}

const PIN_PATTERN = /^sha256\/[A-Za-z0-9+/]{43}=$/;
const HOST_PATTERN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/;

function normalizeHost(host: string): string {
  return host.trim().toLowerCase();
}

function uniquePins(pins: readonly string[]): string[] {
  return [...new Set(pins)];
}

export function validatePinPolicy(
  config: PinPolicyConfig,
): PinPolicyValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const host = normalizeHost(config.host);

  if (host.length === 0 || !HOST_PATTERN.test(host)) {
    errors.push("host must be a lowercase hostname without a scheme or path");
  }

  const pins = uniquePins(config.pins);
  if (pins.length !== config.pins.length) {
    errors.push("duplicate pins are not allowed");
  }
  for (const pin of config.pins) {
    if (!PIN_PATTERN.test(pin)) {
      errors.push(`invalid pin format: ${pin.slice(0, 16)}...`);
    }
  }

  if (config.pins.length === 0) {
    if (config.mode === "release") {
      errors.push(
        "no pins configured: release builds fail closed instead of trusting the system store",
      );
    } else {
      warnings.push(
        "no pins configured: development builds continue without pinning",
      );
    }
  } else if (config.pins.length === 1) {
    if (config.mode === "release") {
      errors.push(
        "at least two pins (primary + backup) are required so a key can rotate without locking out installed clients",
      );
    } else {
      warnings.push(
        "only one pin configured: a key rotation would lock out this client",
      );
    }
  }

  if (config.reportOnly === true && config.mode === "release") {
    warnings.push(
      "report-only weakens enforcement; keep it only for a bounded rotation drill",
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

function decide(
  config: PinPolicyConfig,
  chainSpkiHashes: readonly string[],
  requestHost: string,
): PinDecision {
  const host = normalizeHost(config.host);
  const target = normalizeHost(requestHost);

  if (target !== host) {
    return {
      ok: false,
      host,
      reason: "host-mismatch",
      detail: `request for ${target || "(empty host)"} cannot use pins configured for ${host || "(empty host)"}`,
    };
  }

  if (config.pins.length === 0) {
    if (config.mode === "release") {
      return {
        ok: false,
        host,
        reason: "no-pins",
        detail:
          "release mode requires at least two pins; refusing to fall back to the system trust store",
      };
    }
    return {
      ok: true,
      host,
      matchedPin: null,
      bypassed: true,
      violation: false,
    };
  }

  if (config.mode === "release" && uniquePins(config.pins).length < 2) {
    return {
      ok: false,
      host,
      reason: "insufficient-pins",
      detail:
        "release mode requires a primary and a backup pin; a single pin cannot survive rotation",
    };
  }

  const matched = chainSpkiHashes.find((hash) => config.pins.includes(hash));
  if (matched !== undefined) {
    return {
      ok: true,
      host,
      matchedPin: matched,
      bypassed: false,
      violation: false,
    };
  }

  if (config.reportOnly === true) {
    return {
      ok: true,
      host,
      matchedPin: null,
      bypassed: false,
      violation: true,
    };
  }

  return {
    ok: false,
    host,
    reason: "pin-mismatch",
    detail:
      chainSpkiHashes.length === 0
        ? "presented chain had no SPKI hashes"
        : "no SPKI hash in the presented chain matched the configured pin set",
  };
}

export function createCertificatePinAdapter(
  config: PinPolicyConfig,
): CertificatePinAdapter {
  const validation = validatePinPolicy(config);
  const host = normalizeHost(config.host);
  return Object.freeze({
    host,
    mode: config.mode,
    pinCount: uniquePins(config.pins).length,
    validate: () => validation,
    evaluate: (chainSpkiHashes: readonly string[], requestHost = host) =>
      decide(config, chainSpkiHashes, requestHost),
  });
}

export interface RotationDrillInput {
  readonly host: string;
  /** Pin set shipped in the current release. */
  readonly currentPins: readonly string[];
  /** Pin set intended for the next release. */
  readonly nextPins: readonly string[];
  /** Chain the server presents before rotation. */
  readonly beforeChain: readonly string[];
  /** Chain the server presents after the new key is live. */
  readonly rotatedChain: readonly string[];
  /** Optional chain that must match neither set. */
  readonly unknownChain?: readonly string[];
}

export interface RotationDrillStep {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface RotationDrillReport {
  readonly passed: boolean;
  readonly steps: readonly RotationDrillStep[];
}

function syntheticUnknownPin(excluded: readonly string[]): string {
  const candidates = [
    `sha256/${"A".repeat(43)}=`,
    `sha256/${"B".repeat(43)}=`,
    `sha256/${"C".repeat(43)}=`,
  ];
  const pin = candidates.find((candidate) => !excluded.includes(candidate));
  return pin ?? `sha256/${"Z".repeat(43)}=`;
}

/**
 * Proves a rotation keeps clients connected: during the overlap the deployed
 * policy is the union of the old and new sets, so either chain is accepted.
 * After the overlap the new set alone accepts the rotated chain.
 */
export function runPinRotationDrill(
  input: RotationDrillInput,
): RotationDrillReport {
  const steps: RotationDrillStep[] = [];
  const current = createCertificatePinAdapter({
    host: input.host,
    pins: input.currentPins,
    mode: "release",
  });
  const next = createCertificatePinAdapter({
    host: input.host,
    pins: input.nextPins,
    mode: "release",
  });
  const overlap = createCertificatePinAdapter({
    host: input.host,
    pins: uniquePins([...input.currentPins, ...input.nextPins]),
    mode: "release",
  });
  const unknownChain =
    input.unknownChain ??
    [syntheticUnknownPin([...input.currentPins, ...input.nextPins])];

  const currentValidation = current.validate();
  steps.push({
    name: "current-policy-valid",
    passed: currentValidation.valid,
    detail: currentValidation.valid
      ? `${current.pinCount} pins configured`
      : currentValidation.errors.join("; "),
  });

  const nextValidation = next.validate();
  steps.push({
    name: "next-policy-valid",
    passed: nextValidation.valid,
    detail: nextValidation.valid
      ? `${next.pinCount} pins configured`
      : nextValidation.errors.join("; "),
  });

  const introduced = input.nextPins.filter(
    (pin) => !input.currentPins.includes(pin),
  );
  steps.push({
    name: "new-pin-introduced",
    passed: introduced.length > 0,
    detail:
      introduced.length > 0
        ? `${introduced.length} new pin(s) in the next set`
        : "next set is identical to the current set; nothing rotates",
  });

  const beforeUnderCurrent = current.evaluate(input.beforeChain);
  steps.push({
    name: "before-chain-accepted-by-current",
    passed: beforeUnderCurrent.ok,
    detail: beforeUnderCurrent.ok
      ? "current chain matches the shipped set"
      : `${beforeUnderCurrent.reason}: ${beforeUnderCurrent.detail}`,
  });

  const beforeUnderOverlap = overlap.evaluate(input.beforeChain);
  steps.push({
    name: "overlap-accepts-old-chain",
    passed: beforeUnderOverlap.ok,
    detail: beforeUnderOverlap.ok
      ? "old chain stays connected during the overlap window"
      : `${beforeUnderOverlap.reason}: ${beforeUnderOverlap.detail}`,
  });

  const rotatedUnderOverlap = overlap.evaluate(input.rotatedChain);
  steps.push({
    name: "overlap-accepts-new-chain",
    passed: rotatedUnderOverlap.ok,
    detail: rotatedUnderOverlap.ok
      ? "new chain connects during the overlap window"
      : `${rotatedUnderOverlap.reason}: ${rotatedUnderOverlap.detail}`,
  });

  const rotatedUnderNext = next.evaluate(input.rotatedChain);
  steps.push({
    name: "rotated-chain-accepted-by-next",
    passed: rotatedUnderNext.ok,
    detail: rotatedUnderNext.ok
      ? "next set accepts the rotated chain after the overlap"
      : `${rotatedUnderNext.reason}: ${rotatedUnderNext.detail}`,
  });

  const unknownUnderOverlap = overlap.evaluate(unknownChain);
  steps.push({
    name: "unknown-chain-rejected",
    passed: !unknownUnderOverlap.ok,
    detail: unknownUnderOverlap.ok
      ? "an unpinned chain was accepted; the drill is not proving pinning"
      : `rejected with ${unknownUnderOverlap.reason}`,
  });

  const noPins = createCertificatePinAdapter({
    host: input.host,
    pins: [],
    mode: "release",
  }).evaluate(input.beforeChain);
  steps.push({
    name: "no-pins-fails-closed",
    passed: !noPins.ok && noPins.reason === "no-pins",
    detail: noPins.ok
      ? "a release policy without pins accepted a connection"
      : "release policy without pins refuses the connection",
  });

  const singlePin = createCertificatePinAdapter({
    host: input.host,
    pins: [input.currentPins[0] ?? syntheticUnknownPin([])],
    mode: "release",
  }).evaluate(input.beforeChain);
  steps.push({
    name: "single-pin-fails-closed",
    passed: !singlePin.ok && singlePin.reason === "insufficient-pins",
    detail: singlePin.ok
      ? "a release policy with one pin accepted a connection"
      : "release policy with one pin refuses the connection",
  });

  return {
    passed: steps.every((step) => step.passed),
    steps,
  };
}
