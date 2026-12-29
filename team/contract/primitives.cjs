'use strict';
/**
 * Shared pure primitives for RFC3339 timestamps and canonical file scopes
 * (I2 & I3). Zero dependencies outside spec.cjs; browser-, vm-, and Node-safe.
 */

const MAX_DATE_MS = 8640000000000000;

/**
 * Canonical form of one scope entry, preserving case for display (I2).
 * Uses NFC only (no NFKC / no ß->ss fold so distinct files like straße.md
 * and strasse.md do not false-collide). Rejects empty, control chars,
 * wildcards/ADS (*?[]{}:), leading /, drive letters, .. segments, and
 * Windows trailing dot/space per segment.
 */
function canonicalScopeEntry(entry) {
  if (typeof entry !== 'string') return null;
  let s = entry.normalize('NFC').trim().replace(/\\/g, '/');
  if (!s || /[\0-\x1f\x7f]/.test(s) || /[*?[\]{}:]/.test(s)) return null;
  if (s.startsWith('/') || /^[a-zA-Z]:/.test(s)) return null;
  s = s.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  if (!s || s === '.') return null;
  const rawSegments = s.split('/');
  if (rawSegments.some((seg) => seg === '..')) return null;
  const segments = rawSegments.filter((seg) => seg !== '' && seg !== '.');
  if (segments.length === 0) return null;
  if (segments.some((seg) => /[. ]$/.test(seg))) return null;
  return segments.join('/');
}

/** Case-insensitive comparison key on canonical NFC path (I2). */
function scopeKey(entry) {
  const c = canonicalScopeEntry(entry);
  return c === null ? null : c.toLowerCase();
}

function scopeKeys(scope) {
  if (!Array.isArray(scope) || scope.length === 0) return null;
  const keys = scope.map(scopeKey);
  return keys.includes(null) ? null : keys;
}

/**
 * Fail-closed scope overlap predicate (I2):
 * An empty, non-array, or invalid scope overlaps everything (returns true).
 */
function scopeOverlap(a, b) {
  const keysA = scopeKeys(a);
  const keysB = scopeKeys(b);
  if (keysA === null || keysB === null) return true;
  return keysA.some((p) => keysB.some((q) => p === q || p.startsWith(q + '/') || q.startsWith(p + '/')));
}

/**
 * Timezone-independent strict RFC3339 date-time parser (I3).
 * Requires explicit Z or ±HH:MM offset and valid Gregorian leap-year/calendar bounds.
 */
function parseRfc3339(value) {
  if (typeof value !== 'string') return NaN;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!m) return NaN;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (
    month < 1 || month > 12 ||
    day < 1 || day > days[month - 1] ||
    hour > 23 || minute > 59 || second > 59
  ) {
    return NaN;
  }
  const offset = m[7];
  if (offset !== 'Z') {
    const offHour = Number(offset.slice(1, 3));
    const offMin = Number(offset.slice(4, 6));
    if (offHour > 23 || offMin > 59) return NaN;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) && Math.abs(time) <= MAX_DATE_MS ? time : NaN;
}

function parseNow(value) {
  const time = typeof value === 'number' ? value : parseRfc3339(value);
  return Number.isFinite(time) && Math.abs(time) <= MAX_DATE_MS ? time : NaN;
}

function validNow(now) {
  return Number.isFinite(parseNow(now));
}

function validLeaseMinutes(leaseMinutes) {
  return typeof leaseMinutes === 'number' && Number.isFinite(leaseMinutes) && leaseMinutes > 0;
}

module.exports = {
  MAX_DATE_MS,
  canonicalScopeEntry,
  scopeKey,
  scopeKeys,
  scopeOverlap,
  parseRfc3339,
  parseNow,
  validNow,
  validLeaseMinutes,
};
