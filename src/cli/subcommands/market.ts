/**
 * `dirgha market` — worker directory, GPU provider compatibility projection
 * and contextual reputation.
 *
 * Commands: workers, providers, worker show <id>, reputation <id>.
 * Hard filters are deterministic and every refusal carries a named reason;
 * reputation is contextual counts, never a universal trust score.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import {
  backendNote,
  emitFailure,
  emitSuccess,
  flagBool,
  flagString,
  handleServiceError,
  parseCliArgs,
  resolveService,
  type ParsedCliArgs,
  type ResolvedService,
} from "./jobs-cli-common.js";
import {
  AMOUNT_MINOR_RE,
  CURRENCIES,
  PARTY_TYPES,
  filterProviders,
  formatMinorUnits,
  projectGpuProviders,
  type Currency,
  type PartyType,
  type WorkerFilter,
} from "../../jobs/index.js";
import { listProviderMetadata } from "../../gpu/provider-spec.js";

const HELP = `Usage: dirgha market <command> [options]

Commands:
  workers [--party <type>] [--capability <cap>] [--jurisdiction <code>]
          [--max-price-minor <n>] [--currency <currency>]
          [--include-unavailable] [--json]
      Candidate directory with signed credentials, freshness, fixed
      price/unit basis, region, availability and hard-filter reasons.
  providers [--kind compute] [--jurisdiction <code>] [--json]
      Compatibility projection of certified GPU provider manifests, not
      another registry.
  worker show <id> [--json]
      Profile, responsible principal, credentials and outcome history.
  reputation <id> [--json]
      Contextual counts and dispute outcomes; no universal trust score.

Options:
  --party <type>          agent | human | robot | guild | factory
  --capability <cap>      Required capability vocabulary ref or digest
  --jurisdiction <code>   Region/jurisdiction code (e.g. NL, EU)
  --max-price-minor <n>   Price ceiling in minor units
  --currency <currency>   usd_cents | eur_cents | sats | micro_usdc
  --state <path>          Local simulated state file
  --service-url <url>     Abundance service base URL (or DIRGHA_ABUNDANCE_URL)
  --json                  One machine-readable JSON envelope line
  --help, -h              Show this help
`;

function parse(argv: string[]): ParsedCliArgs {
  return parseCliArgs(argv, {
    booleans: ["include-unavailable"],
    values: [
      "mock-state",
      "service-url",
      "actor",
      "party",
      "capability",
      "jurisdiction",
      "max-price-minor",
      "currency",
      "kind",
    ],
  });
}

async function runWorkers(parsed: ParsedCliArgs, resolved: ResolvedService): Promise<number> {
  const json = flagBool(parsed, "json");
  const party = flagString(parsed, "party");
  if (party && !(PARTY_TYPES as readonly string[]).includes(party)) {
    return emitFailure(
      json,
      "INVALID_ARGUMENT",
      `--party must be one of ${PARTY_TYPES.join("|")}`,
      2,
    );
  }
  const currency = flagString(parsed, "currency");
  if (currency && !(CURRENCIES as readonly string[]).includes(currency)) {
    return emitFailure(
      json,
      "INVALID_ARGUMENT",
      `--currency must be one of ${CURRENCIES.join("|")}`,
      2,
    );
  }
  const maxPriceMinor = flagString(parsed, "max-price-minor");
  if (maxPriceMinor && !AMOUNT_MINOR_RE.test(maxPriceMinor)) {
    return emitFailure(
      json,
      "INVALID_ARGUMENT",
      "--max-price-minor must be a non-negative integer string",
      2,
    );
  }
  const filter: WorkerFilter = {
    ...(party ? { party: party as PartyType } : {}),
    ...(flagString(parsed, "capability")
      ? { capability: flagString(parsed, "capability") as string }
      : {}),
    ...(flagString(parsed, "jurisdiction")
      ? { jurisdiction: flagString(parsed, "jurisdiction")!.toUpperCase() }
      : {}),
    ...(maxPriceMinor ? { maxPriceMinor } : {}),
    ...(currency ? { currency: currency as Currency } : {}),
    ...(flagBool(parsed, "include-unavailable") ? { includeUnavailable: true } : {}),
  };
  try {
    const result = await resolved.service.listWorkers(filter);
    const data = { ...result, backend: resolved.backend };
    const human =
      result.workers.length === 0
        ? `No workers in the directory.\n${backendNote(resolved)}`
        : [
            ...result.workers.map((match) => {
              const worker = match.worker;
              const price = `${formatMinorUnits(worker.price.amount_minor, worker.price.currency)} ${worker.price.currency} ${worker.price.unit_basis} (${worker.price.basis})`;
              return `${match.eligible ? "ELIGIBLE" : "FILTERED"}  ${worker.worker_id}  party=${worker.party_type}  jurisdictions=${worker.jurisdictions.join(",")}  price=${price}  availability=${worker.availability}${match.reasons.length ? `  reasons=${match.reasons.join(",")}` : ""}`;
            }),
            `eligible: ${result.eligible_count}/${result.count}`,
            backendNote(resolved),
          ].join("\n");
    emitSuccess(json, data, human);
    return 0;
  } catch (error) {
    return handleServiceError(error, json);
  }
}

function runProviders(parsed: ParsedCliArgs): number {
  const json = flagBool(parsed, "json");
  const kind = flagString(parsed, "kind") ?? "compute";
  if (kind !== "compute") {
    return emitFailure(
      json,
      "INVALID_ARGUMENT",
      `unsupported provider kind: ${kind} (only compute is projected in v1)`,
      2,
    );
  }
  const jurisdiction = flagString(parsed, "jurisdiction")?.toUpperCase();
  const metadata = listProviderMetadata();
  const providers = filterProviders(projectGpuProviders(metadata), {
    kind,
    ...(jurisdiction ? { jurisdiction } : {}),
  });
  const data = {
    kind,
    providers,
    count: providers.length,
    source: "gpu-provider-registry",
    simulated: false,
  };
  const human =
    providers.length === 0
      ? "No compute providers matched the filter."
      : [
          ...providers.map(
            (provider) =>
              `${provider.provider_id}  ${provider.display_name}  jurisdictions=${provider.jurisdictions.join(",")}  certification=${provider.certification.status}  configured=${provider.certification.configured}`,
          ),
          "Source: existing GPU provider registry (compatibility projection).",
        ].join("\n");
  emitSuccess(json, data, human);
  return 0;
}

async function runWorkerShow(
  parsed: ParsedCliArgs,
  resolved: ResolvedService,
): Promise<number> {
  const json = flagBool(parsed, "json");
  if (parsed.positionals[1] !== "show" || !parsed.positionals[2]) {
    return emitFailure(
      json,
      "INVALID_ARGUMENT",
      "usage: dirgha market worker show <id>",
      2,
    );
  }
  try {
    const profile = await resolved.service.getWorker(parsed.positionals[2]);
    const data = { ...profile, backend: resolved.backend };
    const human = [
      `worker: ${profile.worker.worker_id}  party=${profile.worker.party_type}`,
      `responsible_principal: ${profile.responsible_principal_id}`,
      `capabilities: ${profile.worker.capabilities.join(",")}`,
      `jurisdictions: ${profile.worker.jurisdictions.join(",")}`,
      `availability: ${profile.worker.availability}  scope=${profile.publication_scope}`,
      `credentials: ${profile.credentials.map((credential) => `${credential.credential_id}(${credential.capability},${credential.status},expires=${credential.expires_at})`).join("; ") || "none"}`,
      backendNote(resolved),
    ].join("\n");
    emitSuccess(json, data, human);
    return 0;
  } catch (error) {
    return handleServiceError(error, json);
  }
}

async function runReputation(
  parsed: ParsedCliArgs,
  resolved: ResolvedService,
): Promise<number> {
  const json = flagBool(parsed, "json");
  const workerId = parsed.positionals[1];
  if (!workerId) {
    return emitFailure(json, "INVALID_ARGUMENT", "usage: dirgha market reputation <id>", 2);
  }
  try {
    const reputation = await resolved.service.getReputation(workerId);
    const data = { ...reputation, backend: resolved.backend };
    const human = [
      `worker: ${reputation.worker_id}`,
      ...reputation.capabilities.map(
        (capability) =>
          `${capability.capability}: completed=${capability.completed} cancelled=${capability.cancelled} disputed=${capability.disputed} outcomes=${JSON.stringify(capability.dispute_outcomes)}`,
      ),
      reputation.note,
      backendNote(resolved),
    ].join("\n");
    emitSuccess(json, data, human);
    return 0;
  } catch (error) {
    return handleServiceError(error, json);
  }
}

export const marketSubcommand: Subcommand = {
  name: "market",
  description: "Worker directory, GPU provider projection and contextual reputation",
  async run(argv: string[], _ctx: SubcommandCtx): Promise<number> {
    const parsed = parse(argv);
    if (parsed.errors.length > 0) {
      stderr.write(`${parsed.errors.join("; ")}\n`);
      return 2;
    }
    const command = parsed.positionals[0];
    if (!command || command === "help" || flagBool(parsed, "help")) {
      stdout.write(HELP);
      return 0;
    }
    if (command === "providers") return runProviders(parsed);
    const resolved = resolveService(parsed);
    switch (command) {
      case "workers":
        return runWorkers(parsed, resolved);
      case "worker":
        return runWorkerShow(parsed, resolved);
      case "reputation":
        return runReputation(parsed, resolved);
      default:
        return emitFailure(
          flagBool(parsed, "json"),
          "INVALID_ARGUMENT",
          `unknown market command: ${command}`,
          2,
        );
    }
  },
};
