'use strict';

function byteRange(header, total) {
  if (!header) return [0, total - 1];
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
  return Number.isSafeInteger(start) && start <= end ? [start, end] : null;
}

module.exports = { byteRange };
