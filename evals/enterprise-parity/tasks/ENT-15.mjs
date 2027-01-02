#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { task } from "../lib/harness.mjs";

function flip(text, re) {
  const m = text.match(re);
  if (!m) throw new Error(`field not found: ${re}`);
  const replacement = (m[1][0] === "A" ? "B" : "A") + m[1].slice(1);
  return text.replace(m[0], m[0].replace(m[1], replacement));
}
const byteDiff = (a, b) => [...Array(Math.max(a.length, b.length)).keys()].filter((i) => a[i] !== b[i]).length;

task("ENT-15", "offline_auditor_tamper_detection", ["unmodified_bundle_exit_0", "single_byte_tamper_exit_1"], async (t) => {
  const pack = join(t.tmpRoot, "demo-pack");
  const demo = await t.cli(["demo", "--offline", "--out", pack, "--json"], { timeoutMs: 30000 });
  const bundlePath = join(pack, "evidence", "evidence-bundle.json");
  const keyPath = join(pack, "evidence", "receipts.pub.pem");
  const unmod = await t.cli(["receipt", "verify", "--in", bundlePath, "--key", keyPath, "--json"]);
  let unmodJson = {};
  try { unmodJson = JSON.parse(unmod.stdout); } catch {}
  const originalText = readFileSync(bundlePath, "utf8");
  const tamperedText = flip(originalText, /"decision"\s*:\s*"([^"]+)"/);
  const tamperedPath = join(t.tmpRoot, "bundle-tampered.json");
  writeFileSync(tamperedPath, tamperedText);
  const tampered = await t.cli(["receipt", "verify", "--in", tamperedPath, "--key", keyPath, "--json"]);
  const trust = await t.identity();
  const guardLog = join(t.tmpRoot, "guard.jsonl");
  await t.cli(["guard", "check", "--tool=shell", "--action=exec", "--target=rm -rf /", "--runtime", "--log", guardLog, "--json"]);
  const pinPath = join(t.tmpRoot, "head.json");
  const pin = await t.cli(["guard", "pin-head", guardLog, "--out", pinPath, "--json"]);
  const pinVerify = await t.cli(["receipt", "verify", "--in", pinPath, "--trust-store", trust, "--json"]);
  let pinVerifyJson = {};
  try { pinVerifyJson = JSON.parse(pinVerify.stdout); } catch {}
  const pinText = readFileSync(pinPath, "utf8");
  const pinTamperedText = flip(pinText, /"signature"\s*:\s*"([^"]+)"/);
  const pinTamperedPath = join(t.tmpRoot, "head-tampered.json");
  writeFileSync(pinTamperedPath, pinTamperedText);
  const pinTampered = await t.cli(["receipt", "verify", "--in", pinTamperedPath, "--trust-store", trust, "--json"]);
  const bundleDiff = byteDiff(Buffer.from(originalText), Buffer.from(tamperedText));
  const pinDiff = byteDiff(Buffer.from(pinText), Buffer.from(pinTamperedText));
  const unmodifiedOk = demo.code === 0 && unmod.code === 0 && unmodJson.state === "verified" && unmodJson.verified === 7 && pin.code === 0 && pinVerify.code === 0 && pinVerifyJson.state === "verified";
  const tamperOk = bundleDiff === 1 && tampered.code === 1 && pinDiff === 1 && pinTampered.code === 1 && pinTampered.stdout.includes("signature_invalid");
  return {
    results: {
      unmodified_bundle_exit_0: [unmodifiedOk, `demo=${demo.code} bundle_verify=${unmod.code} state=${unmodJson.state} verified=${unmodJson.verified}/${unmodJson.total} pin_verify=${pinVerify.code} pin_state=${pinVerifyJson.state}`],
      single_byte_tamper_exit_1: [tamperOk, `bundle_diff_bytes=${bundleDiff} bundle_exit=${tampered.code} pin_diff_bytes=${pinDiff} pin_exit=${pinTampered.code}`],
    },
  };
});
