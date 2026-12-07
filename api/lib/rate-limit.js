'use strict';
// In-memory fixed-window rate limiter for the write endpoints.
//
// State lives in the process, so on Vercel each serverless instance enforces
// its own budget (documented; no external store is available here). It is a
// blunt guard against scripted abuse, not a billing boundary.
//
// Environment:
//   MUSE_RATE_LIMIT_DISABLED=1        turn the limiter off entirely
//   MUSE_RATE_LIMIT_WINDOW_MS=60000   window size (default 1 minute)
//   MUSE_RATE_LIMIT_ACCOUNTS_PER_MIN  POST /api/accounts budget (default 60, 0 = off)
//   MUSE_RATE_LIMIT_EXTRACT_PER_MIN   POST /api/auth/extract-session budget (default 10, 0 = off)
//
// Counters are keyed by `${bucket}:${ip}` and pruned lazily, so a forgotten
// bucket does not keep growing the map forever.

const DEFAULTS = {
  windowMs: 60 * 1000,
  limits: {
    accounts: 60,
    extract: 10
  }
};

const buckets = new Map();

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return value;
}

function disabled() {
  const raw = String(process.env.MUSE_RATE_LIMIT_DISABLED || '').toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

function limitFor(bucket) {
  if (bucket === 'accounts') return envInt('MUSE_RATE_LIMIT_ACCOUNTS_PER_MIN', DEFAULTS.limits.accounts);
  if (bucket === 'extract') return envInt('MUSE_RATE_LIMIT_EXTRACT_PER_MIN', DEFAULTS.limits.extract);
  return 0;
}

function windowMs() {
  return envInt('MUSE_RATE_LIMIT_WINDOW_MS', DEFAULTS.windowMs) || DEFAULTS.windowMs;
}

function clientIp(req) {
  const headers = (req && req.headers) || {};
  const forwarded = headers['x-forwarded-for'] || headers['X-Forwarded-For'];
  if (forwarded) {
    const first = String(forwarded).split(',')[0].trim();
    if (first) return first;
  }
  const realIp = headers['x-real-ip'] || headers['X-Real-IP'];
  if (realIp) return String(realIp).trim();
  const socket = req && (req.socket || req.connection);
  return (socket && socket.remoteAddress) || 'unknown';
}

function prune(now) {
  for (const [key, entry] of buckets.entries()) {
    if (entry.resetAt <= now) buckets.delete(key);
  }
}

// Returns { allowed, limit, remaining, retryAfterMs, resetAt }.
// A limit of 0 (or MUSE_RATE_LIMIT_DISABLED) means "no limit".
function consume(bucket, ip, now = Date.now()) {
  const limit = limitFor(bucket);
  if (disabled() || limit <= 0) {
    return { allowed: true, limit: 0, remaining: Infinity, retryAfterMs: 0, resetAt: now };
  }

  const span = windowMs();
  const key = `${bucket}:${ip}`;
  let entry = buckets.get(key);

  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + span };
    buckets.set(key, entry);
    if (buckets.size > 1000) prune(now);
  }

  entry.count += 1;
  const remaining = Math.max(0, limit - entry.count);
  const allowed = entry.count <= limit;
  return {
    allowed,
    limit,
    remaining,
    retryAfterMs: allowed ? 0 : Math.max(0, entry.resetAt - now),
    resetAt: entry.resetAt
  };
}

// Applies the bucket to a request/response pair. Returns true when the request
// may continue; when it returns false the 429 has already been sent and the
// caller must stop before writing anything.
function enforce(req, res, bucket) {
  const result = consume(bucket, clientIp(req));
  if (res && typeof res.setHeader === 'function' && result.limit > 0) {
    res.setHeader('RateLimit-Limit', String(result.limit));
    res.setHeader('RateLimit-Remaining', String(result.remaining));
  }
  if (result.allowed) return true;

  const retryAfter = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
  if (res && typeof res.setHeader === 'function') {
    res.setHeader('Retry-After', String(retryAfter));
  }
  if (res && typeof res.status === 'function') {
    res.status(429).json({
      success: false,
      code: 'RATE_LIMITED',
      error: `Quá nhiều yêu cầu (${bucket}): thử lại sau ${retryAfter} giây.`,
      retryAfter
    });
  }
  return false;
}

function reset() {
  buckets.clear();
}

module.exports = {
  consume,
  enforce,
  clientIp,
  reset,
  _internals: { buckets, limitFor, windowMs, disabled }
};
