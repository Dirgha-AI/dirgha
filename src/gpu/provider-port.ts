/**
 * gpu/provider-port.ts — one provider behind one port.
 *
 * `GpuJobProvider` is the only way routing can reach capacity. Two
 * implementations exist:
 *
 *   - `FakeProvider` is used by every test. It is offline, deterministic and
 *     scripted, and it records the submissions it received so a test can prove
 *     a refused job never reached a provider.
 *   - `RunPodJobProvider` wraps the existing `src/gpu/runpod.ts` adapter and is
 *     constructed only when `DIRGHA_GPU_RUNPOD_LIVE=1` and `RUNPOD_API_KEY` are
 *     both present. In this milestone its `run()` refuses before any request is
 *     made: the live spend path is a seam, not a feature.
 *
 * The router never constructs a live provider itself; it only accepts an
 * injected port. That is what makes "no spend path" testable.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export const RUNPOD_LIVE_ENV_FLAG = "DIRGHA_GPU_RUNPOD_LIVE" as const;

export interface GpuSubmission {
  jobId: string;
  specDigest: string;
  offerId: string;
  providerId: string;
  sku: string;
  model: string;
  inputRef: string;
  region: string;
  deadline: string;
  /** Offer price, so a live adapter can compute cost without a second call. */
  priceUsdPerGpuHour: number;
  /** Caller estimate; used for the quote, never presented as a measurement. */
  estimatedGpuSeconds: number;
  maxSpendUsd: number;
}

export type GpuRunOutcome = "completed" | "preempted" | "failed";

export interface GpuRunResult {
  providerJobId: string;
  outcome: GpuRunOutcome;
  startedAt: string;
  endedAt: string;
  /** Total GPU-seconds metered by the provider. */
  gpuSeconds: number;
  /** The portion attributable to completed work; never greater than metered. */
  billableGpuSeconds: number;
  tokensProcessed: number;
  /** Labels of input shards that finished. */
  completedUnits: string[];
  /** Labels of input shards lost to preemption or failure. */
  lostUnits: string[];
  /** `sha256:<64 hex>` of the output, if the provider produced one. */
  outputDigest?: string;
  interruptionNoticeS: number;
  failureReason?: string;
}

export interface GpuJobProvider {
  readonly id: string;
  /** True only for a provider that could spend money if run. */
  readonly live: boolean;
  run(submission: GpuSubmission): Promise<GpuRunResult>;
}

/**
 * Brief spelling of the job-level port. The instance-level `GPUProvider` in
 * `./providers.ts` is a different interface (provision a pod, not run a job).
 */
export type GpuProvider = GpuJobProvider;

export interface FakeProviderPlan {
  outcome?: GpuRunOutcome;
  gpuSeconds?: number;
  billableGpuSeconds?: number;
  tokensProcessed?: number;
  completedUnits?: string[];
  lostUnits?: string[];
  outputDigest?: string;
  interruptionNoticeS?: number;
  failureReason?: string;
}

/**
 * Deterministic offline provider for tests. It never touches the network, and
 * it does not share state between instances.
 */
export class FakeProvider implements GpuJobProvider {
  readonly id = "fake";
  readonly live = false;
  readonly submissions: GpuSubmission[] = [];

  constructor(
    private readonly plan: FakeProviderPlan = {},
    private readonly now: () => Date = () => new Date(),
  ) {}

  async run(submission: GpuSubmission): Promise<GpuRunResult> {
    this.submissions.push(submission);
    const outcome = this.plan.outcome ?? "completed";
    const gpuSeconds = this.plan.gpuSeconds ?? 600;

    const defaultCompleted =
      outcome === "completed" ? ["input:0"] : outcome === "preempted" ? ["input:0"] : [];
    const defaultLost =
      outcome === "completed" ? [] : outcome === "preempted" ? ["input:1"] : ["input:0"];
    const defaultBillable =
      outcome === "completed" ? gpuSeconds : outcome === "preempted" ? Math.floor(gpuSeconds / 2) : 0;

    const completedUnits = this.plan.completedUnits ?? defaultCompleted;
    const lostUnits = this.plan.lostUnits ?? defaultLost;
    const billableGpuSeconds = this.plan.billableGpuSeconds ?? defaultBillable;

    const endedAtMs = this.now().getTime();
    const startedAt = new Date(endedAtMs - gpuSeconds * 1000).toISOString();

    return {
      providerJobId: `fake-${submission.jobId}`,
      outcome,
      startedAt,
      endedAt: new Date(endedAtMs).toISOString(),
      gpuSeconds,
      billableGpuSeconds,
      tokensProcessed: this.plan.tokensProcessed ?? (outcome === "completed" ? 1000 : 400),
      completedUnits,
      lostUnits,
      interruptionNoticeS:
        this.plan.interruptionNoticeS ?? (outcome === "preempted" ? 30 : 0),
      ...(this.plan.outputDigest ? { outputDigest: this.plan.outputDigest } : {}),
      ...(this.plan.failureReason ? { failureReason: this.plan.failureReason } : {}),
    };
  }
}

/**
 * Live RunPod seam. Construction is gated by an explicit flag *and* a key;
 * `run()` refuses before any request, so this milestone cannot spend.
 *
 * The next milestone wires `provision`/`getStatus` from `./runpod.ts` into
 * `run()`. That wiring is deliberately not present here.
 */
export class RunPodJobProvider implements GpuJobProvider {
  readonly id = "runpod";
  readonly live = true;
  private readonly apiKey: string;

  private constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  static create(env: NodeJS.ProcessEnv = process.env): RunPodJobProvider {
    if (env[RUNPOD_LIVE_ENV_FLAG] !== "1") {
      throw new Error(
        `runpod_live_disabled: set ${RUNPOD_LIVE_ENV_FLAG}=1 to construct the live provider`,
      );
    }
    const apiKey = env.RUNPOD_API_KEY?.trim();
    if (!apiKey) {
      throw new Error("runpod_api_key_missing: RUNPOD_API_KEY is required when the live flag is set");
    }
    return new RunPodJobProvider(apiKey);
  }

  async run(_submission: GpuSubmission): Promise<GpuRunResult> {
    // Fail closed even if construction was somehow bypassed.
    if (!this.apiKey) {
      throw new Error("runpod_api_key_missing");
    }
    throw new Error(
      "runpod_live_not_implemented: the live spend path is disabled in this milestone; inject FakeProvider",
    );
  }
}
