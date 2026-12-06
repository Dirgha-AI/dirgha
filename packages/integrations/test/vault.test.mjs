import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createVault, parseKey, tokenMatches, VaultError } from '../src/vault.mjs';

const KEY = 'cd'.repeat(32);

describe('vault', () => {
  test('round-trips a secret bound to its AAD', () => {
    const vault = createVault(KEY);
    const record = vault.encrypt('ghp_example_token_value', 'github:conn-1');
    assert.equal(vault.decrypt(record, 'github:conn-1'), 'ghp_example_token_value');
  });

  test('decryption under the wrong binding fails', () => {
    const vault = createVault(KEY);
    const record = vault.encrypt('secret-value', 'github:conn-1');
    assert.throws(() => vault.decrypt(record, 'github:conn-2'), VaultError);
  });

  test('tampered ciphertext fails authentication', () => {
    const vault = createVault(KEY);
    const record = vault.encrypt('secret-value', 'slack:conn-1');
    const tampered = { ...record, data: Buffer.from('tampered-bytes!!').toString('base64') };
    assert.throws(() => vault.decrypt(tampered, 'slack:conn-1'), VaultError);
  });

  test('parseKey rejects short or empty keys', () => {
    assert.throws(() => parseKey(''), VaultError);
    assert.throws(() => parseKey('abcd'), VaultError);
    assert.equal(parseKey(KEY).length, 32);
  });

  test('tokenMatches is exact and length-safe', () => {
    assert.equal(tokenMatches('abc123', 'abc123'), true);
    assert.equal(tokenMatches('abc123', 'abc124'), false);
    assert.equal(tokenMatches('abc', 'abc123'), false);
    assert.equal(tokenMatches('', ''), false);
    assert.equal(tokenMatches(null, 'x'), false);
  });
});
