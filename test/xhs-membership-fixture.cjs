'use strict';

module.exports = function fixtureMembership() {
  return { userId: 'fixture-account', active: true, expiresAt: new Date(Date.now() + 3600000).toISOString(),
    permissions: { xhsOriginalVideo: true, xhsProfileBatch: true } };
};
