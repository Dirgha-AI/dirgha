/**
 * Reference protocol entries for the Dirgha Lab protocol library.
 *
 * Every protocol is a frozen `dirgha.lab.protocol/1` contract with simulated,
 * offline instrument actions. Capability requirements are derived from the
 * steps so an entry cannot drift from the protocol it describes.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import type { ProtocolCatalogEntry } from "./types.js";
export declare const REFERENCE_PROTOCOL_ENTRIES: readonly ProtocolCatalogEntry[];
