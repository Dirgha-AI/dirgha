'use strict';

const assert = require('node:assert');
const { loadRetryConfig } = require('../src/retry.js');

assert.strictEqual(loadRetryConfig({}), 1000);
assert.strictEqual(loadRetryConfig({ retry: { delayMs: 250 } }), 250);
console.log('retry ok');
