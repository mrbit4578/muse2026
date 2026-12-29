'use strict';
/**
 * Shared Strict-JSON parser, canonical serializer, and structured ContractError
 * (I5 & I6). Pure ECMAScript (runs identically in Node, browser, and bare V8 vm).
 *
 * Rejects:
 *  - invalid UTF-8 byte sequences (when given Buffer/Uint8Array) and UTF-8 BOM
 *  - raw or escaped lone UTF-16 surrogates (\uD800..\uDFFF unless valid pair)
 *  - duplicate keys at any depth (including unicode-escaped keys and __proto__)
 *  - trailing data/garbage, comments, single quotes, trailing commas, unquoted keys
 *  - NaN, Infinity, -Infinity, leading +, leading zeros, overflow to non-finite
 *  - unescaped control characters (<= 0x1F) inside strings
 *  - byte length > maxBytes or nesting depth > maxDepth
 *
 * Never echoes raw input text, keys, or values in error messages.
 */

const { JSON_LIMITS } = require('./spec.cjs');

class ContractError extends Error {
  constructor(code, category, field, fixedMessage, offset) {
    super(fixedMessage || `${category}:${code}${field ? '@' + field : ''}`);
    this.name = 'ContractError';
    this.ok = false;
    this.code = code;
    this.category = category;
    this.field = field || null;
    if (typeof offset === 'number') this.offset = offset;
  }

  toJSON() {
    return {
      ok: false,
      code: this.code,
      category: this.category,
      field: this.field,
      ...(typeof this.offset === 'number' ? { offset: this.offset } : {}),
    };
  }
}

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      if (i + 1 >= str.length) return true;
      const low = str.charCodeAt(i + 1);
      if (low < 0xDC00 || low > 0xDFFF) return true;
      i += 1;
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return true;
    }
  }
  return false;
}

function utf8ByteLength(str) {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7F) bytes += 1;
    else if (code <= 0x7FF) bytes += 2;
    else if (code >= 0xD800 && code <= 0xDBFF) {
      if (i + 1 < str.length) {
        const low = str.charCodeAt(i + 1);
        if (low >= 0xDC00 && low <= 0xDFFF) {
          bytes += 4;
          i += 1;
          continue;
        }
      }
      return -1; // lone high surrogate -> invalid UTF-8
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return -1; // lone low surrogate -> invalid UTF-8
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function decodeStrictUtf8Bytes(bytes, maxBytes) {
  if (bytes.length > maxBytes) {
    throw new ContractError('MAX_SIZE_EXCEEDED', 'strict_json', '$', 'JSON payload exceeds maximum byte limit', 0);
  }
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
    throw new ContractError('INVALID_ENCODING_BOM', 'strict_json', '$', 'UTF-8 BOM is not permitted in strict JSON', 0);
  }
  if (typeof TextDecoder !== 'undefined') {
    let decoder;
    try {
      decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      return decoder.decode(bytes);
    } catch (_) {
      throw new ContractError('INVALID_UTF8_ENCODING', 'strict_json', '$', 'Invalid UTF-8 byte sequence', 0);
    }
  }
  // Pure ECMAScript fatal UTF-8 decoder fallback (for bare vm contexts without TextDecoder)
  let out = '';
  let idx = 0;
  while (idx < bytes.length) {
    const b0 = bytes[idx];
    if (b0 <= 0x7F) {
      out += String.fromCharCode(b0);
      idx += 1;
    } else if ((b0 & 0xE0) === 0xC0) {
      if (idx + 1 >= bytes.length) throw new ContractError('INVALID_UTF8_ENCODING', 'strict_json', '$', 'Invalid UTF-8 byte sequence', idx);
      const b1 = bytes[idx + 1];
      if ((b1 & 0xC0) !== 0x80) throw new ContractError('INVALID_UTF8_ENCODING', 'strict_json', '$', 'Invalid UTF-8 byte sequence', idx);
      const cp = ((b0 & 0x1F) << 6) | (b1 & 0x3F);
      if (cp < 0x80) throw new ContractError('INVALID_UTF8_ENCODING', 'strict_json', '$', 'Overlong UTF-8 sequence', idx);
      out += String.fromCharCode(cp);
      idx += 2;
    } else if ((b0 & 0xF0) === 0xE0) {
      if (idx + 2 >= bytes.length) throw new ContractError('INVALID_UTF8_ENCODING', 'strict_json', '$', 'Invalid UTF-8 byte sequence', idx);
      const b1 = bytes[idx + 1];
      const b2 = bytes[idx + 2];
      if ((b1 & 0xC0) !== 0x80 || (b2 & 0xC0) !== 0x80) throw new ContractError('INVALID_UTF8_ENCODING', 'strict_json', '$', 'Invalid UTF-8 byte sequence', idx);
      const cp = ((b0 & 0x0F) << 12) | ((b1 & 0x3F) << 6) | (b2 & 0x3F);
      if (cp < 0x800 || (cp >= 0xD800 && cp <= 0xDFFF)) throw new ContractError('INVALID_UTF8_ENCODING', 'strict_json', '$', 'Invalid UTF-8 code point', idx);
      out += String.fromCharCode(cp);
      idx += 3;
    } else if ((b0 & 0xF8) === 0xF0) {
      if (idx + 3 >= bytes.length) throw new ContractError('INVALID_UTF8_ENCODING', 'strict_json', '$', 'Invalid UTF-8 byte sequence', idx);
      const b1 = bytes[idx + 1];
      const b2 = bytes[idx + 2];
      const b3 = bytes[idx + 3];
      if ((b1 & 0xC0) !== 0x80 || (b2 & 0xC0) !== 0x80 || (b3 & 0xC0) !== 0x80) {
        throw new ContractError('INVALID_UTF8_ENCODING', 'strict_json', '$', 'Invalid UTF-8 byte sequence', idx);
      }
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3F) << 12) | ((b2 & 0x3F) << 6) | (b3 & 0x3F);
      if (cp < 0x10000 || cp > 0x10FFFF) throw new ContractError('INVALID_UTF8_ENCODING', 'strict_json', '$', 'Invalid UTF-8 code point', idx);
      const adj = cp - 0x10000;
      out += String.fromCharCode(0xD800 + (adj >> 10), 0xDC00 + (adj & 0x3FF));
      idx += 4;
    } else {
      throw new ContractError('INVALID_UTF8_ENCODING', 'strict_json', '$', 'Invalid UTF-8 byte sequence', idx);
    }
  }
  return out;
}

function defineOwnField(obj, key, value) {
  Object.defineProperty(obj, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function parseJsonStrict(input, options) {
  const opts = options || {};
  const maxBytes = Number.isInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : JSON_LIMITS.maxBytes;
  const maxDepth = Number.isInteger(opts.maxDepth) && opts.maxDepth > 0 ? opts.maxDepth : JSON_LIMITS.maxDepth;

  let raw;
  if (typeof input === 'string') {
    if (input.length > 0 && input.charCodeAt(0) === 0xFEFF) {
      throw new ContractError('INVALID_ENCODING_BOM', 'strict_json', '$', 'UTF-8 BOM is not permitted in strict JSON', 0);
    }
    const byteLen = utf8ByteLength(input);
    if (byteLen < 0) {
      throw new ContractError('INVALID_SURROGATE_ENCODING', 'strict_json', '$', 'String contains unpaired UTF-16 surrogate', 0);
    }
    if (byteLen > maxBytes) {
      throw new ContractError('MAX_SIZE_EXCEEDED', 'strict_json', '$', 'JSON payload exceeds maximum byte limit', 0);
    }
    raw = input;
  } else if (input instanceof Uint8Array || (typeof Buffer !== 'undefined' && Buffer.isBuffer(input))) {
    raw = decodeStrictUtf8Bytes(input, maxBytes);
  } else {
    throw new ContractError('INVALID_INPUT_TYPE', 'strict_json', '$', 'Strict JSON input must be a string or UTF-8 byte buffer', 0);
  }

  let i = 0;
  const len = raw.length;
  const fail = (code, msg, at) => {
    throw new ContractError(code, 'strict_json', '$', msg, typeof at === 'number' ? at : i);
  };

  const skipWs = () => {
    while (i < len) {
      const c = raw.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0A || c === 0x0D) i += 1;
      else break;
    }
  };

  function parseHex4(pos) {
    if (pos + 4 > len) fail('INVALID_UNICODE_ESCAPE', 'Incomplete unicode escape in JSON string', pos);
    let val = 0;
    for (let k = 0; k < 4; k += 1) {
      const ch = raw.charCodeAt(pos + k);
      let digit;
      if (ch >= 0x30 && ch <= 0x39) digit = ch - 0x30;
      else if (ch >= 0x41 && ch <= 0x46) digit = ch - 0x41 + 10;
      else if (ch >= 0x61 && ch <= 0x66) digit = ch - 0x61 + 10;
      else fail('INVALID_UNICODE_ESCAPE', 'Invalid hex digit in unicode escape', pos + k);
      val = (val << 4) | digit;
    }
    return val;
  }

  function parseString() {
    if (raw.charCodeAt(i) !== 0x22) fail('EXPECTED_STRING', 'Expected JSON string opening quote');
    const start = i;
    i += 1;
    let out = '';
    while (i < len) {
      const code = raw.charCodeAt(i);
      if (code === 0x22) {
        i += 1;
        return out;
      }
      if (code === 0x5C) {
        if (i + 1 >= len) fail('UNTERMINATED_ESCAPE', 'Unterminated escape sequence in JSON string');
        const esc = raw.charCodeAt(i + 1);
        if (esc === 0x22) { out += '"'; i += 2; }
        else if (esc === 0x5C) { out += '\\'; i += 2; }
        else if (esc === 0x2F) { out += '/'; i += 2; }
        else if (esc === 0x62) { out += '\b'; i += 2; }
        else if (esc === 0x66) { out += '\f'; i += 2; }
        else if (esc === 0x6E) { out += '\n'; i += 2; }
        else if (esc === 0x72) { out += '\r'; i += 2; }
        else if (esc === 0x74) { out += '\t'; i += 2; }
        else if (esc === 0x75) {
          const unit = parseHex4(i + 2);
          if (unit >= 0xD800 && unit <= 0xDBFF) {
            if (i + 11 >= len || raw.charCodeAt(i + 6) !== 0x5C || raw.charCodeAt(i + 7) !== 0x75) {
              fail('INVALID_SURROGATE_ESCAPE', 'Unpaired high surrogate escape in JSON string', i);
            }
            const low = parseHex4(i + 8);
            if (low < 0xDC00 || low > 0xDFFF) {
              fail('INVALID_SURROGATE_ESCAPE', 'Invalid low surrogate escape in JSON string', i + 6);
            }
            out += String.fromCharCode(unit, low);
            i += 12;
          } else if (unit >= 0xDC00 && unit <= 0xDFFF) {
            fail('INVALID_SURROGATE_ESCAPE', 'Unpaired low surrogate escape in JSON string', i);
          } else {
            out += String.fromCharCode(unit);
            i += 6;
          }
        } else {
          fail('INVALID_ESCAPE', 'Invalid escape character in JSON string', i + 1);
        }
      } else if (code <= 0x1F) {
        fail('UNESCAPED_CONTROL_CHAR', 'Unescaped control character in JSON string');
      } else {
        out += raw[i];
        i += 1;
      }
    }
    fail('UNTERMINATED_STRING', 'Unterminated JSON string', start);
    return out;
  }

  function parseNumber() {
    const start = i;
    if (raw.charCodeAt(i) === 0x2D) i += 1;
    if (i >= len) fail('INVALID_NUMBER', 'Incomplete JSON number', start);
    const first = raw.charCodeAt(i);
    if (first === 0x30) {
      i += 1;
      if (i < len) {
        const next = raw.charCodeAt(i);
        if (next >= 0x30 && next <= 0x39) fail('LEADING_ZERO', 'Leading zeros are not permitted in strict JSON', start);
      }
    } else if (first >= 0x31 && first <= 0x39) {
      i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x39) i += 1;
    } else {
      fail('INVALID_TOKEN', 'Unexpected non-JSON token', start);
    }

    if (i < len && raw.charCodeAt(i) === 0x2E) {
      i += 1;
      if (i >= len || raw.charCodeAt(i) < 0x30 || raw.charCodeAt(i) > 0x39) {
        fail('INVALID_NUMBER', 'Invalid fractional part in JSON number', start);
      }
      while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x39) i += 1;
    }

    if (i < len && (raw.charCodeAt(i) === 0x65 || raw.charCodeAt(i) === 0x45)) {
      i += 1;
      if (i < len && (raw.charCodeAt(i) === 0x2B || raw.charCodeAt(i) === 0x2D)) i += 1;
      if (i >= len || raw.charCodeAt(i) < 0x30 || raw.charCodeAt(i) > 0x39) {
        fail('INVALID_NUMBER', 'Invalid exponent in JSON number', start);
      }
      while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x39) i += 1;
    }

    const slice = raw.slice(start, i);
    const num = Number(slice);
    if (!Number.isFinite(num)) {
      fail('NON_FINITE_NUMBER', 'Non-finite number rejected in strict JSON', start);
    }
    return num;
  }

  function parseValue(depth) {
    skipWs();
    if (i >= len) fail('UNEXPECTED_EOF', 'Unexpected end of JSON input');
    const ch = raw.charCodeAt(i);

    if (ch === 0x7B) { // '{'
      if (depth + 1 > maxDepth) fail('MAX_DEPTH_EXCEEDED', 'JSON nesting exceeds maximum depth');
      i += 1;
      const obj = {};
      const seenKeys = new Set();
      skipWs();
      if (i < len && raw.charCodeAt(i) === 0x7D) {
        i += 1;
        return obj;
      }
      for (;;) {
        skipWs();
        if (i >= len || raw.charCodeAt(i) !== 0x22) fail('EXPECTED_KEY', 'Expected double-quoted object key');
        const keyPos = i;
        const key = parseString();
        if (seenKeys.has(key)) {
          fail('DUPLICATE_KEY', 'Duplicate object key rejected in strict JSON', keyPos);
        }
        seenKeys.add(key);
        skipWs();
        if (i >= len || raw.charCodeAt(i) !== 0x3A) fail('EXPECTED_COLON', 'Expected colon after object key');
        i += 1;
        const val = parseValue(depth + 1);
        defineOwnField(obj, key, val);
        skipWs();
        if (i < len && raw.charCodeAt(i) === 0x2C) {
          i += 1;
          skipWs();
          if (i < len && raw.charCodeAt(i) === 0x7D) fail('TRAILING_COMMA', 'Trailing comma in JSON object');
          continue;
        }
        if (i < len && raw.charCodeAt(i) === 0x7D) {
          i += 1;
          return obj;
        }
        fail('EXPECTED_COMMA_OR_END', 'Expected comma or closing brace in JSON object');
      }
    }

    if (ch === 0x5B) { // '['
      if (depth + 1 > maxDepth) fail('MAX_DEPTH_EXCEEDED', 'JSON nesting exceeds maximum depth');
      i += 1;
      const arr = [];
      skipWs();
      if (i < len && raw.charCodeAt(i) === 0x5D) {
        i += 1;
        return arr;
      }
      for (;;) {
        arr.push(parseValue(depth + 1));
        skipWs();
        if (i < len && raw.charCodeAt(i) === 0x2C) {
          i += 1;
          skipWs();
          if (i < len && raw.charCodeAt(i) === 0x5D) fail('TRAILING_COMMA', 'Trailing comma in JSON array');
          continue;
        }
        if (i < len && raw.charCodeAt(i) === 0x5D) {
          i += 1;
          return arr;
        }
        fail('EXPECTED_COMMA_OR_END', 'Expected comma or closing bracket in JSON array');
      }
    }

    if (ch === 0x22) return parseString();
    if (raw.startsWith('true', i)) { i += 4; return true; }
    if (raw.startsWith('false', i)) { i += 5; return false; }
    if (raw.startsWith('null', i)) { i += 4; return null; }
    if (ch === 0x2D || (ch >= 0x30 && ch <= 0x39)) return parseNumber();

    fail('INVALID_TOKEN', 'Invalid non-JSON token at boundary');
    return undefined;
  }

  const root = parseValue(0);
  skipWs();
  if (i !== len) {
    fail('TRAILING_DATA', 'Trailing non-whitespace data after root JSON value');
  }
  return root;
}

function canonicalJson(value, indent) {
  function normalize(node, depth) {
    if (depth > JSON_LIMITS.maxDepth + 4) {
      throw new ContractError('MAX_DEPTH_EXCEEDED', 'strict_json', '$', 'Value nesting exceeds maximum depth');
    }
    if (node === null) return null;
    const t = typeof node;
    if (t === 'boolean') return node;
    if (t === 'number') {
      if (!Number.isFinite(node)) {
        throw new ContractError('NON_FINITE_NUMBER', 'strict_json', '$', 'Cannot serialize non-finite number');
      }
      return Object.is(node, -0) ? 0 : node;
    }
    if (t === 'string') {
      if (hasLoneSurrogate(node)) {
        throw new ContractError('INVALID_SURROGATE_ENCODING', 'strict_json', '$', 'Cannot serialize unpaired UTF-16 surrogate');
      }
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((item) => normalize(item, depth + 1));
    }
    if (t === 'object') {
      const sorted = {};
      const keys = Object.getOwnPropertyNames(node).sort();
      for (const k of keys) {
        if (hasLoneSurrogate(k)) {
          throw new ContractError('INVALID_SURROGATE_ENCODING', 'strict_json', '$', 'Cannot serialize unpaired UTF-16 surrogate key');
        }
        if (node[k] !== undefined) {
          defineOwnField(sorted, k, normalize(node[k], depth + 1));
        }
      }
      return sorted;
    }
    throw new ContractError('UNSUPPORTED_JSON_TYPE', 'strict_json', '$', 'Unsupported value type for strict JSON');
  }

  const clean = normalize(value, 0);
  return JSON.stringify(clean, null, indent);
}

function cloneJsonValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  const copy = {};
  for (const k of Object.getOwnPropertyNames(value)) {
    defineOwnField(copy, k, cloneJsonValue(value[k]));
  }
  return copy;
}

module.exports = {
  ContractError,
  hasLoneSurrogate,
  utf8ByteLength,
  defineOwnField,
  parseJsonStrict,
  canonicalJson,
  cloneJsonValue,
};
