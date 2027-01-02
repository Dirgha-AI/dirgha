/**
 * dirgha.export-envelope/v1 — the shared export envelope and redaction rules.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXPORT_ENVELOPE_SCHEMA, SECRET_PATTERN_SOURCES } from '../session-export.js';

const load = (file: string) => JSON.parse(readFileSync(join(process.cwd(), file), 'utf8'));

describe('dirgha.export-envelope/v1', () => {
  it('names the schema id in both the contract and the code', () => {
    const schema = load('src/observability/export-envelope.schema.json');
    expect(EXPORT_ENVELOPE_SCHEMA).toBe('dirgha.export-envelope/v1');
    expect(schema.properties.schema.const).toBe('dirgha.export-envelope/v1');
    expect(schema.required).toEqual(['schema', 'source', 'format', 'exportedAt', 'redacted']);
  });

  it('keeps the shared redaction patterns identical to the exporter rules', () => {
    const contract = load('src/observability/redaction-patterns.json');
    expect(contract.redacted).toBe('[REDACTED]');
    expect(SECRET_PATTERN_SOURCES).toEqual(contract.patterns);
    expect(contract.opaqueToken.minLength).toBe(32);
    expect(contract.opaqueToken.minEntropy).toBe(3.5);
  });
});
