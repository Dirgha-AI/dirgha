'use strict';

const assert = require('node:assert');
const { parseBody } = require('../src/client.js');

assert.strictEqual(parseBody({ body: '  ok  ' }), 'ok');
assert.strictEqual(parseBody({ body: null }), '');
console.log('client ok');
