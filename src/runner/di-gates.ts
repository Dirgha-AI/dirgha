/**
 * DI1–DI9 gate registry for the Runner + Sandbox sprint.
 *
 * Every gate states its status and the evidence behind it. "covered" means
 * the acceptance gate is exercised by automated tests in this repo;
 * "partial" means the automatable part is tested and the rest is listed as
 * a gap; "documented-gap" means nothing in the gate is claimed to pass.
 * This table exists so a gate is never silently reported as done.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export type DiGateId = "DI1" | "DI2" | "DI3" | "DI4" | "DI5" | "DI6" | "DI7" | "DI8" | "DI9";

export type DiGateStatus = "covered" | "partial" | "documented-gap";

export interface DiGate {
  id: DiGateId;
  title: string;
  status: DiGateStatus;
  /** Repo-relative paths of the tests that exercise this gate. */
  evidence: string[];
  /** Parts of the gate that are NOT implemented/verified yet. */
  gaps: string[];
  /** Context that is not a gap (e.g. a sibling sprint owns the surface). */
  note?: string;
}

export const DI_GATES: readonly DiGate[] = [
  {
    id: "DI1",
    title: "Durable wait/signal + approval wait (no attempt burn)",
    status: "covered",
    evidence: ["src/runner/__tests__/durable-runner.test.ts"],
    gaps: [],
    note: "The runner wait/signal primitive is covered; the approval inbox/step-up surface is UN4.",
  },
  {
    id: "DI2",
    title: "Outbox + idempotency keys",
    status: "partial",
    evidence: ["src/runner/__tests__/durable-runner.test.ts", "src/runner/__tests__/journal.test.ts"],
    gaps: [
      "Postgres parity (not implemented): the store conformance suite runs on the memory and file stores only.",
    ],
  },
  {
    id: "DI3",
    title: "Priority/fairness/quota scheduler + runner capability matching",
    status: "partial",
    evidence: ["src/runner/__tests__/durable-runner.test.ts"],
    gaps: [
      "Weighted tenant fairness (±5%) and preemption are not implemented; only strict priority ordering is tested.",
      "Starvation proof under sustained high-priority load is not tested.",
    ],
  },
  {
    id: "DI4",
    title: "RunStore adapter interface + Postgres backend (not implemented)",
    status: "partial",
    evidence: ["src/runner/__tests__/journal.test.ts"],
    gaps: [
      "No Postgres backend; the same conformance suite runs on memory + file stores.",
      "Lease fencing under concurrent claims (N workers, 1 winner) is not implemented in this layer.",
    ],
  },
  {
    id: "DI5",
    title: "Durable timers + deadlines + cron catch-up",
    status: "partial",
    evidence: ["src/runner/__tests__/durable-runner.test.ts"],
    gaps: ["Cron scheduling and missed-cron catch-up are not implemented (retry timers and run deadlines are)."],
  },
  {
    id: "DI6",
    title: "Sandbox adapter v2 + local hardening",
    status: "partial",
    evidence: [
      "src/runner/__tests__/adapter-conformance.test.ts",
      "src/safety/sandbox/__tests__/sandbox-adapters.test.ts",
      "src/safety/sandbox/__tests__/sandbox-policy.test.ts",
    ],
    gaps: [
      "bubblewrap seccomp filter and cgroup v2 memory/CPU/pids caps are not implemented.",
      "Landlock native helper and Windows JobObject containment remain honest unavailable states.",
    ],
  },
  {
    id: "DI7",
    title: "Local microVM tier + snapshot/restore",
    status: "documented-gap",
    evidence: ["src/runner/__tests__/durable-runner.test.ts"],
    gaps: [
      "No microVM/KVM adapter or snapshot/restore tier exists; the capability descriptor reports snapshot:false and a job requiring it is refused, never silently downgraded.",
    ],
  },
  {
    id: "DI8",
    title: "Remote sandbox + browser + secrets",
    status: "documented-gap",
    evidence: ["src/runner/__tests__/materialize.test.ts", "src/runner/__tests__/durable-runner.test.ts"],
    gaps: [
      "No remote sandbox providers, browser sandbox or per-session secret broker.",
      "Secret env values are kept out of the journal and file worktree escapes are refused, but no egress allowlist/proxy or region pinning exists.",
    ],
  },
  {
    id: "DI9",
    title: "Sandbox security test suite (escape/egress/fs/secret/resource)",
    status: "partial",
    evidence: [
      "src/runner/__tests__/materialize.test.ts",
      "src/runner/__tests__/durable-runner.test.ts",
      "src/runner/__tests__/adapter-conformance.test.ts",
    ],
    gaps: [
      "/proc and /sys restriction, fork-bomb/OOM bounding and a 0-bypass bwrap tier cannot be proven on this host (no cgroups/seccomp tier; bwrap may be absent).",
      "Network exfiltration is proven only at the policy level (deny-by-default), not against a live network namespace.",
    ],
  },
];

export function diGate(id: DiGateId): DiGate | undefined {
  return DI_GATES.find((gate) => gate.id === id);
}
