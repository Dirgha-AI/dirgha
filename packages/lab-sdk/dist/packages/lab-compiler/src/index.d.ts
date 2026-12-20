/**
 * Deterministic, fail-closed Dirgha Lab protocol compiler.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type CompilationResult, type LabProtocol, type LabWorkcell } from "../../lab-contracts/src/index.js";
export * from "./authoring.js";
/**
 * Compile a protocol against a workcell without executing hardware or throwing
 * on invalid input. Every declared parameter is required; `{ min, max }`
 * declarations additionally require a finite numeric value within those
 * inclusive bounds. Instrument omission permits only one exact action match.
 */
export declare function compileProtocol(protocol: LabProtocol, workcell: LabWorkcell): CompilationResult;
