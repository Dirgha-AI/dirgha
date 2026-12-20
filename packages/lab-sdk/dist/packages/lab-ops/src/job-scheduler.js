/**
 * Deterministic in-memory job queue with atomic single-winner claims.
 *
 * Claiming is synchronous and fail-closed: once a job leaves `queued`, every
 * other worker attempting to claim it receives `JOB_ALREADY_CLAIMED` (or
 * `JOB_NOT_QUEUED` after completion/failure). This gives callers a simple
 * single-process concurrency primitive that is safe across awaited worker
 * races without locks or external dependencies.
 */
import { LabOpsError } from "./errors.js";
import { requireNonEmptyString, snapshot } from "./internal.js";
function requireRecord(value, field) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new LabOpsError("INVALID_INPUT", `${field} must be an object`, { field });
    }
}
export class JobScheduler {
    jobs = new Map();
    order = [];
    sequence = 0;
    enqueue(input) {
        if (typeof input !== "object" || input === null) {
            throw new LabOpsError("INVALID_INPUT", "Job must be an object");
        }
        requireNonEmptyString(input.campaign_id, "campaign_id");
        requireNonEmptyString(input.kind, "kind");
        if (input.job_id !== undefined)
            requireNonEmptyString(input.job_id, "job_id");
        const payload = input.payload ?? {};
        requireRecord(payload, "payload");
        let job_id = input.job_id;
        if (job_id === undefined) {
            do {
                this.sequence += 1;
                job_id = `job-${String(this.sequence).padStart(6, "0")}`;
            } while (this.jobs.has(job_id));
        }
        else {
            this.sequence += 1;
        }
        if (this.jobs.has(job_id)) {
            throw new LabOpsError("JOB_ALREADY_EXISTS", `Job ${job_id} already exists`, { job_id });
        }
        const job = {
            job_id,
            campaign_id: input.campaign_id,
            kind: input.kind,
            payload: snapshot(payload),
            state: "queued",
            worker_id: null,
            attempts: 0,
            result: null,
            failure_reason: null,
        };
        this.jobs.set(job_id, job);
        this.order.push(job_id);
        return snapshot(job);
    }
    /** Atomically claim one queued job. Exactly one caller can win. */
    claim(job_id, worker_id) {
        requireNonEmptyString(job_id, "job_id");
        requireNonEmptyString(worker_id, "worker_id");
        const job = this.requireJob(job_id);
        if (job.state === "claimed") {
            throw new LabOpsError("JOB_ALREADY_CLAIMED", `Job ${job_id} is already claimed`, {
                job_id,
                worker_id: job.worker_id,
            });
        }
        if (job.state !== "queued") {
            throw new LabOpsError("JOB_NOT_QUEUED", `Job ${job_id} is ${job.state}`, { job_id, state: job.state });
        }
        return this.update(job, { state: "claimed", worker_id, attempts: job.attempts + 1 });
    }
    /** Atomically claim the oldest queued job, or return null when none exist. */
    claimNext(worker_id) {
        requireNonEmptyString(worker_id, "worker_id");
        for (const job_id of this.order) {
            if (this.jobs.get(job_id)?.state === "queued")
                return this.claim(job_id, worker_id);
        }
        return null;
    }
    complete(job_id, worker_id, result = {}) {
        const job = this.requireOwned(job_id, worker_id);
        requireRecord(result, "result");
        return this.update(job, { state: "completed", result: snapshot(result) });
    }
    fail(job_id, worker_id, reason) {
        const job = this.requireOwned(job_id, worker_id);
        requireNonEmptyString(reason, "reason");
        return this.update(job, { state: "failed", failure_reason: reason });
    }
    /** Return a claimed job to the queue, preserving its attempt count. */
    requeue(job_id, worker_id) {
        const job = this.requireOwned(job_id, worker_id);
        return this.update(job, { state: "queued", worker_id: null });
    }
    get(job_id) {
        requireNonEmptyString(job_id, "job_id");
        const job = this.jobs.get(job_id);
        return job === undefined ? undefined : snapshot(job);
    }
    list() {
        return this.order.map((job_id) => snapshot(this.jobs.get(job_id)));
    }
    requireJob(job_id) {
        const job = this.jobs.get(job_id);
        if (job === undefined)
            throw new LabOpsError("JOB_NOT_FOUND", `Unknown job ${job_id}`, { job_id });
        return job;
    }
    requireOwned(job_id, worker_id) {
        requireNonEmptyString(job_id, "job_id");
        requireNonEmptyString(worker_id, "worker_id");
        const job = this.requireJob(job_id);
        if (job.state !== "claimed") {
            throw new LabOpsError("JOB_NOT_QUEUED", `Job ${job_id} is ${job.state}`, { job_id, state: job.state });
        }
        if (job.worker_id !== worker_id) {
            throw new LabOpsError("JOB_NOT_OWNED", `Job ${job_id} is claimed by another worker`, {
                job_id,
                worker_id: job.worker_id,
            });
        }
        return job;
    }
    update(job, patch) {
        const updated = { ...job, ...patch };
        this.jobs.set(job.job_id, updated);
        return snapshot(updated);
    }
}
