'use strict';

function loadRetryConfig(cfg) {
  const delay = cfg.retry.delayMs;
  return delay;
}

module.exports = { loadRetryConfig };
