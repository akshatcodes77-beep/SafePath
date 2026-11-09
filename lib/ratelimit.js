'use strict';
// Tiny in-memory sliding-window rate limiter.
const buckets = new Map();

function rateLimited(key, max, windowMs) {
  const now = Date.now();
  const arr = (buckets.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) {
    buckets.set(key, arr);
    return true;
  }
  arr.push(now);
  buckets.set(key, arr);
  return false;
}

// Drop stale keys so the map cannot grow without bound.
setInterval(() => {
  const cutoff = Date.now() - 3600e3;
  for (const [k, arr] of buckets) {
    if (!arr.length || arr[arr.length - 1] < cutoff) buckets.delete(k);
  }
}, 10 * 60e3).unref();

module.exports = { rateLimited, reset: () => buckets.clear() };
