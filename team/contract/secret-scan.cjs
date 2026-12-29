'use strict';
/**
 * Shared Secret Scanner & Safe Label Redactor (I6).
 * Single source of truth for secret pattern detection, escape decoding,
 * recursive JSON AST secret inspection (including __proto__ and nested arrays),
 * and diagnostic redaction. Never echoes or returns matched secret values.
 */

const {
  SECRET_TEXT_PATTERN_SPECS,
  SECRET_KEY_REGEX_SOURCE,
  PLACEHOLDER_REGEX_SOURCE,
} = require('./spec.cjs');
const { parseJsonStrict } = require('./strict-json.cjs');

const TEXT_PATTERNS = SECRET_TEXT_PATTERN_SPECS.map((entry) => ({
  id: entry.id,
  re: new RegExp(entry.source, entry.flags),
}));
const SECRET_KEY_RE = new RegExp(SECRET_KEY_REGEX_SOURCE, 'i');
const PLACEHOLDER_RE = new RegExp(PLACEHOLDER_REGEX_SOURCE, 'i');
const SAFE_SHORT_ID_RE = /^[A-Za-z0-9._-]{1,16}$/;
const SENSITIVE_HINT_RE = /(?:secret|token|key|pass|pwd|cookie|pat|canary|auth|sess|csrf|xsrf|bearer|cred|akia|aiza)/i;

function decodeEscapes(str) {
  if (typeof str !== 'string') return '';
  return str
    .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (_m, hex) => {
      const cp = parseInt(hex, 16);
      return cp <= 0x10FFFF ? String.fromCodePoint(cp) : '';
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function scanTextDetailed(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { detected: false, reasonCode: null };
  }
  for (const pat of TEXT_PATTERNS) {
    if (pat.re.test(text)) {
      return { detected: true, reasonCode: 'TEXT_PATTERN_' + pat.id };
    }
  }
  const decoded = decodeEscapes(text);
  if (decoded !== text) {
    for (const pat of TEXT_PATTERNS) {
      if (pat.re.test(decoded)) {
        return { detected: true, reasonCode: 'ESCAPED_PATTERN_' + pat.id };
      }
    }
  }
  return { detected: false, reasonCode: null };
}

function scanText(text) {
  return scanTextDetailed(text).detected;
}

function scanJsonValueDetailed(rootNode) {
  const seen = new Set();

  function walk(node, underSensitiveKey) {
    if (node === null || node === undefined) return null;
    const t = typeof node;
    if (t === 'string') {
      if (underSensitiveKey && !PLACEHOLDER_RE.test(node.trim())) {
        return { detected: true, reasonCode: 'SENSITIVE_JSON_KEY_STRING' };
      }
      const textHit = scanTextDetailed(node);
      if (textHit.detected) return textHit;
      return null;
    }
    if (t === 'number') {
      if (underSensitiveKey) {
        return { detected: true, reasonCode: 'SENSITIVE_JSON_KEY_NUMBER' };
      }
      return null;
    }
    if (t !== 'object') return null;
    if (seen.has(node)) return null;
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        const hit = walk(node[i], underSensitiveKey);
        if (hit) return hit;
      }
      return null;
    }

    // Object.getOwnPropertyNames inspects own '__proto__' property safely as well.
    const keys = Object.getOwnPropertyNames(node);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      const keyTextHit = scanTextDetailed(k);
      if (keyTextHit.detected) return keyTextHit;
      const sensitive = underSensitiveKey || SECRET_KEY_RE.test(k) || SECRET_KEY_RE.test(decodeEscapes(k));
      const hit = walk(node[k], sensitive);
      if (hit) return hit;
    }
    return null;
  }

  return walk(rootNode, false) || { detected: false, reasonCode: null };
}

function scanJsonValue(node) {
  return scanJsonValueDetailed(node).detected;
}

function scanRawContentDetailed(rawTextOrBytes, isJsonFile, options) {
  let text;
  if (typeof rawTextOrBytes === 'string') {
    text = rawTextOrBytes;
  } else if (rawTextOrBytes instanceof Uint8Array || (typeof Buffer !== 'undefined' && Buffer.isBuffer(rawTextOrBytes))) {
    try {
      if (typeof TextDecoder !== 'undefined') {
        text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(rawTextOrBytes);
      } else {
        text = String(rawTextOrBytes);
      }
    } catch (_) {
      return { detected: true, reasonCode: 'INVALID_UTF8_FILE' };
    }
  } else {
    return { detected: true, reasonCode: 'INVALID_SCAN_INPUT' };
  }

  const textHit = scanTextDetailed(text);
  if (textHit.detected) return textHit;

  if (isJsonFile) {
    let parsed;
    try {
      parsed = parseJsonStrict(rawTextOrBytes, options);
    } catch (_) {
      return { detected: true, reasonCode: 'INVALID_STRICT_JSON' };
    }
    const astHit = scanJsonValueDetailed(parsed);
    if (astHit.detected) return astHit;
  }

  return { detected: false, reasonCode: null };
}

/**
 * Safe identifier sanitizer for diagnostic messages (I6):
 * Only short, benign identifier tokens (e.g. 'muse.h', 'ghost', 'T1') pass
 * through; anything long, non-identifier, secret-shaped, or matching any
 * sensitive hint is replaced with '[redacted]'.
 */
function safeDiagnosticId(value) {
  if (typeof value !== 'string') return '[redacted]';
  if (!SAFE_SHORT_ID_RE.test(value)) return '[redacted]';
  if (SENSITIVE_HINT_RE.test(value)) return '[redacted]';
  if (scanText(value)) return '[redacted]';
  return value;
}

module.exports = {
  SECRET_KEY_RE,
  PLACEHOLDER_RE,
  decodeEscapes,
  scanTextDetailed,
  scanText,
  scanJsonValueDetailed,
  scanJsonValue,
  scanRawContentDetailed,
  safeDiagnosticId,
};
