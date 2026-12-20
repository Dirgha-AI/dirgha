/**
 * Deterministic in-memory job queue with atomic single-winner claims.
 *
 * Claiming is synchronous and fail-closed: once a job leaves `queued`, every
 * other worker attempting to claim it receives `JOB_ALREADY_CLAIMED` (or
 * `JOB_NOT_QUEUED` after completion/failure). This gives callers a simple
 * single-process concurrency primitive that is safe across awaited worker
 * races without locks or external dependencies.
 */
export type JobState = "queued" | "claimed" | "completed" | "failed";
export interface JobRecord {
    readonly job_id: string;
    readonly campaign_id: string;
    readonly kind: string;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly state: JobState;
    readonly worker_id: string | null;
    readonly attempts: number;
    readonly result: Readonly<Record<string, unknown>> | null;
    readonly failure_reason: string | null;
}
export interface EnqueueJobInput {
    readonly job_id?: string;
    readonly campaign_id: string;
    readonly kind: string;
    readonly payload?: Readonly<Record<string, unknown>>;
}
export declare class JobScheduler {
    private readonly jobs;
    private readonly order;
    private sequence;
    enqueue(input: EnqueueJobInput): JobRecord;
    /** Atomically claim one queued job. Exactly one caller can win. */
    claim(job_id: string, worker_id: string): JobRecord;
    /** Atomically claim the oldest queued job, or return null when none exist. */
    claimNext(worker_id: string): JobRecord | null;
    complete(job_id: string, worker_id: string, result?: Readonly<Record<string, unknown>>): JobRecord;
    fail(job_id: string, worker_id: string, reason: string): JobRecord;
    /** Return a claimed job to the queue, preserving its attempt count. */
    requeue(job_id: string, worker_id: string): JobRecord;
    get(job_id: string): JobRecord | undefined;
    list(): JobRecord[];
    private requireJob;
    private requireOwned;
    private update;
}
