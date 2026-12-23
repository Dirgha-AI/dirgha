#!/usr/bin/env node
/**
 * Deterministic stand-in for ngspice, used by tests and by the example sweep so
 * the sweep path runs without a SPICE installation.
 *
 * It answers `--version` the way the adapter probes a solver, accepts the
 * ngspice-shaped batch invocation (`-o <log> <netlist>`), reads the netlist the
 * adapter materialized inside the case directory, and writes the declared
 * `wrdata` CSV. The circuit model is a two-resistor divider solved in closed
 * form: it is a test double, not a SPICE engine, and its version banner says so.
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const BANNER = "** fake-ngspice-1.0.0 : deterministic ngspice-shaped test stub (no circuit solver)";
const argv = process.argv.slice(2);

if (argv.includes("--version") || argv.includes("-v")) {
  console.log(BANNER);
  process.exit(0);
}

let logFile = null;
let netlistFile = null;
for (let index = 0; index < argv.length; index += 1) {
  const argument = argv[index];
  if (argument === "-o") {
    logFile = argv[index + 1] ?? null;
    index += 1;
    continue;
  }
  if (argument === "-b" || argument === "-q") continue;
  if (argument.startsWith("-")) {
    console.error(`fake-ngspice: unsupported option ${argument}`);
    process.exit(2);
  }
  netlistFile = argument;
}

if (netlistFile === null) {
  console.error("fake-ngspice: no netlist given");
  process.exit(2);
}

let netlist;
try {
  netlist = readFileSync(netlistFile, "utf8");
} catch (error) {
  console.error(`fake-ngspice: cannot read ${netlistFile}: ${error.message}`);
  process.exit(1);
}

const resistors = {};
let source = null;
let wrdataFile = null;
for (const rawLine of netlist.split(/\r?\n/)) {
  const line = rawLine.trim();
  if (line.length === 0 || line.startsWith("*")) continue;
  const wrdata = /^\.?wrdata\s+(\S+)/.exec(line);
  if (wrdata !== null) {
    wrdataFile = wrdata[1];
    continue;
  }
  if (line.startsWith(".")) continue;
  const tokens = line.split(/\s+/);
  const name = tokens[0];
  if (/^V\d+$/i.test(name)) {
    const dcIndex = tokens.findIndex((token) => token.toUpperCase() === "DC");
    const value = Number(dcIndex === -1 ? tokens[3] : tokens[dcIndex + 1]);
    if (!Number.isFinite(value)) {
      console.error(`fake-ngspice: unsupported source line ${line}`);
      process.exit(2);
    }
    source = value;
  } else if (/^R\d+$/i.test(name)) {
    const value = Number(tokens[3]);
    if (!Number.isFinite(value) || value <= 0) {
      console.error(`fake-ngspice: unsupported resistor line ${line}`);
      process.exit(2);
    }
    resistors[name.toUpperCase()] = value;
  }
}

if (source === null || resistors.R1 === undefined || resistors.R2 === undefined || wrdataFile === null) {
  console.error("fake-ngspice: netlist needs V1, R1, R2 and a wrdata directive");
  process.exit(2);
}

const vout = (source * resistors.R2) / (resistors.R1 + resistors.R2);
const row = `${source.toPrecision(9)} ${vout.toPrecision(9)}\n`;

try {
  writeFileSync(wrdataFile, row);
} catch (error) {
  console.error(`fake-ngspice: cannot write ${wrdataFile}: ${error.message}`);
  process.exit(1);
}
if (logFile !== null) {
  writeFileSync(
    logFile,
    `fake-ngspice 1.0.0 (test stub)\nnetlist: ${path.basename(netlistFile)}\npoint: v1=${source} v(out)=${vout}\n`,
  );
}
console.log(`fake-ngspice: wrote ${wrdataFile}`);
