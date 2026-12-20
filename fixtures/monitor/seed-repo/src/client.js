'use strict';

function parseBody(res) {
  return res.body.trim();
}

module.exports = { parseBody };
