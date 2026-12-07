'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { providerResetTime } = require('../desktop/system-proxy-live.cjs');

const now = 1800000000000;
function failedCheck(status, responseHeaders) {
  return { failure: 'update_check_failed_or_release_changed', temporaryFilesCleaned: true,
    requests: [{ status, responseHeaders }] };
}

test('the release gate honors the later GitHub reset or Retry-After deadline', () => {
  const headers = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000010', 'retry-after': '30' };
  assert.equal(providerResetTime(failedCheck(403, headers), now), now + 31000);
  delete headers['retry-after'];
  assert.equal(providerResetTime(failedCheck(403, headers), now), now + 11000);
  assert.equal(providerResetTime(failedCheck(429, { 'retry-after': '20' }), now), now + 21000);
});

test('unrelated release errors do not qualify for a deferred network check', () => {
  const headers = { 'x-ratelimit-remaining': '10', 'x-ratelimit-reset': '1800000010' };
  assert.equal(providerResetTime(failedCheck(403, headers), now), null);
  assert.equal(providerResetTime(failedCheck(403, {}), now), null);
  assert.equal(providerResetTime(failedCheck(503, { 'retry-after': '20' }), now), null);
  const failure = failedCheck(429, { 'retry-after': '5' });
  assert.equal(providerResetTime({ ...failure, failure: 'system_proxy_route_changed' }, now), null);
  assert.equal(providerResetTime({ ...failure, temporaryFilesCleaned: false }, now), null);
});
