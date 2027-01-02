// SIGKILL victim: argv = dbPath phase count sentinel. Drives the real compiled DurableJobKernel.
import { writeFileSync } from "node:fs";
import { DurableJobKernel } from "./job-kernel.mjs";

const [dbPath, phase, countRaw, sentinel] = process.argv.slice(2);
const count = Number(countRaw);
const CRASH_AT = 250;
const SESSION = "crash";
const kernel = DurableJobKernel.open(dbPath);

function finish(job) {
  let cur = job;
  for (let step = Number(cur.checkpoint.step ?? 0) + 1; step <= 5; step += 1) {
    const steps = [...cur.checkpoint.steps, step];
    cur = kernel.checkpoint(job.id, { step, steps });
  }
  return kernel.checkpoint(job.id, {}, {
    status: "completed", result: { data: `result:${job.id}`, steps: cur.checkpoint.steps },
  });
}

let resumedNow = 0;
kernel.recoverInterrupted();
for (const job of kernel.listJobs({ sessionId: SESSION, status: "interrupted" })) {
  finish(kernel.resume(job.id));
  resumedNow += 1;
}
const existing = kernel.listJobs({ sessionId: SESSION });
const next = existing.length === 0 ? 0 : Number(existing.at(-1).id.slice(4)) + 1;
let completedNow = 0;
for (let i = next; i < count; i += 1) {
  const id = `job-${i}`;
  const job = kernel.createJob({
    id, parentId: i === 0 ? null : `job-${i - 1}`, sessionId: SESSION, kind: "unit", status: "running",
    goal: i === 0 ? "genesis goal" : `subtask ${i}`, checkpoint: { step: 0, steps: [] },
  });
  if (i === CRASH_AT) {
    kernel.checkpoint(id, { step: 1, steps: [1] });
    kernel.checkpoint(id, { step: 2, steps: [1, 2] });
    writeFileSync(sentinel, JSON.stringify({ pid: process.pid, job: id, step: 2 }));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
  finish(job);
  completedNow += 1;
}
const all = kernel.listJobs({ sessionId: SESSION });
kernel.close();
process.stdout.write(`${JSON.stringify({ phase, completedNow, resumedNow, total: all.length,
  completed: all.filter((job) => job.status === "completed").length })}\n`);
