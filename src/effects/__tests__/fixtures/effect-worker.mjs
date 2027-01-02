// Fault-injection victim: argv = journalPath ledgerPath key mode.
// modes: dispatch_crash (SIGKILL after external write, before ACK), begin_crash
// (SIGKILL after journal intent, before dispatch), resume (reconcile), repeat (replay).
import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import { EffectJournal } from "./effect-journal.js";
import { EffectReconciler, executeEffect } from "./reconciler.js";

const [journalPath, ledgerPath, key, mode] = process.argv.slice(2);
const journal = EffectJournal.open(journalPath);
const effectType = "payment.charge";
const payload = { account: "acct-1", amountCents: 4200 };
const line = `${key}:${JSON.stringify(payload)}`;

function appendLedger(text) {
  const fd = openSync(ledgerPath, "a");
  try {
    writeSync(fd, `${text}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const definition = {
  effectType,
  probe(record) {
    let text;
    try {
      text = readFileSync(ledgerPath, "utf8");
    } catch {
      return "not_applied";
    }
    return text.split("\n").includes(`${record.idempotencyKey}:${JSON.stringify(record.payload)}`) ? "applied" : "not_applied";
  },
  dispatch({ key: dispatchKey }) {
    appendLedger(`${dispatchKey}:${JSON.stringify(payload)}`);
    if (mode === "dispatch_crash") process.kill(process.pid, "SIGKILL");
    return { receipt: `rcpt-${dispatchKey}` };
  },
};

let output;
if (mode === "begin_crash") {
  journal.begin(key, effectType, payload);
  process.kill(process.pid, "SIGKILL");
} else if (mode === "resume") {
  output = await new EffectReconciler(journal).reconcile(definition);
} else {
  output = await executeEffect(journal, key, payload, definition);
}
journal.close();
process.stdout.write(`${JSON.stringify({ mode, key, line, output })}\n`);
