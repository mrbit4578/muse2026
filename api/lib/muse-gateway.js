// Tier 1 of the router: the Muse web session (free) relayed through Muse's own gateway.
//
// The Muse app has no REST chat endpoint. Verified from the web client's route table
// (see https://github.com/nikships/muse-cli docs/PROTOCOL.md, derived from the muse.ai
// bundle and confirmed live):
//   1. POST https://muse.ai/api/auth/check   (cookie)                -> access_token
//   2. GET  https://muse.ai/api/session      (cookie + Bearer)       -> vm_id
//   3. POST https://muse.ai/api/hatch/token  (cookie + Bearer)       -> hatch token
//   4. WSS  wss://hatch.metaaivm.com/v1/noise?vm_id=&auth_token=     Noise_XX_25519_AESGCM_SHA256
//      carrying protobuf ServiceRequest frames (chat.stream, chat.history).
// A plain HTTPS POST to gateway.meta.ai (the previous implementation) never existed.
'use strict';

const crypto = require('crypto');
const fs = require('node:fs');
const nodePath = require('node:path');
const { NoiseXX } = require('./noise-xx');
const { BridgeWebSocket, authViaBridge, wakeViaBridge } = require('./muse-auth-bridge');

const PROTOCOL_NAME = 'Noise_XX_25519_AESGCM_SHA256';
// Same browser identity as the reference client (nikships/muse-cli gateway.py).
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36';
const CACHE_TTL_MS = 5 * 60 * 1000;
const NATIVE_FETCH = globalThis.fetch;

const SESSION_CACHE = new Map();

const FAILED_EVENT_STATUSES = new Set([
  'failed',
  'error',
  'errored',
  'cancelled',
  'canceled',
  'aborted',
  'rejected'
]);

const PENDING_EVENT_STATUSES = new Set([
  '',
  'in_progress',
  'streaming',
  'generating',
  'pending',
  'queued',
  'running',
  'thinking',
  'writing'
]);

const MUSE_CANNED_ERROR_RE = /^Sorry,\s+I ran into a problem while responding\.\s*Please try again\.?$/i;

const REAUTH_RETRYABLE_CODES = new Set([
  'MUSE_WS_ERROR',
  'MUSE_WS_CLOSED',
  'MUSE_WS_TIMEOUT',
  'MUSE_NOISE_HANDSHAKE',
  'MUSE_AUTH_FAILED'
]);

const CACHE_EVICT_CODES = new Set([
  ...REAUTH_RETRYABLE_CODES,
  'MUSE_NO_REPLY',
  'MUSE_UPSTREAM_REPLY_ERROR',
  'MUSE_STREAM_REJECTED',
  'MUSE_GATEWAY_RESET'
]);

class MuseGatewayError extends Error {
  constructor(message, { code = 'MUSE_GATEWAY_ERROR', status = null } = {}) {
    super(message);
    this.name = 'MuseGatewayError';
    this.code = code;
    this.status = status;
  }
}

function env(name, fallback = '') {
  const value = process.env[name];
  return value === undefined || value === null ? fallback : String(value);
}

function envInt(name, fallback) {
  const value = Number.parseInt(env(name, ''), 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// Step log for diagnosing tier 1 on the VPS: `MUSE_GATEWAY_DEBUG=1 journalctl -u muse-router -f`.
// Only ids, counts, seqs and status codes go out — never a cookie, access token, hatch token
// or API key, so the log stays safe to paste into a bug report.
function debugEnabled() {
  const value = env('MUSE_GATEWAY_DEBUG', '').trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

function debugLog(message) {
  if (debugEnabled()) console.log(`[muse-gateway] ${message}`);
}

// Debug previews of gateway bodies. Never let a cookie or token reach the log:
// scrub the shapes that carry one before the first 300 characters are printed.
function bodyPreview(raw, limit = 300) {
  if (!raw || !raw.length) return '';
  return String(raw)
    .replace(/((?:hatch_[a-z]+|access_token|refresh_token|token|cookie|api[_-]?key)"?\s*[:=]\s*"?)[^\s",;}]+/gi, '$1<redacted>')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer <redacted>')
    .slice(0, limit);
}

// The gateway answers tunnel calls with {ok, result} (nikships/muse-cli
// gateway.py call_json): ok:false is an API error and the payload lives under
// result. Reading chat_events off the raw envelope is why every history read
// looked empty on the VPS.
function unwrapApiResponse(payload, label = 'gateway') {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  if (payload.ok === false) {
    const detail = payload.error && typeof payload.error === 'object'
      ? payload.error.message || JSON.stringify(payload.error)
      : payload.error;
    throw new MuseGatewayError(`${label} báo lỗi: ${String(detail || 'ok=false').slice(0, 160)}`, {
      code: 'MUSE_GATEWAY_API_ERROR'
    });
  }
  if (payload.result && typeof payload.result === 'object' && !Array.isArray(payload.result)) {
    return payload.result;
  }
  return payload;
}

const museApiBase = () => env('MUSE_API_BASE_URL', 'https://muse.ai').replace(/\/+$/, '');
const gatewayWsBase = () => env('MUSE_GATEWAY_WS_BASE', 'wss://hatch.metaaivm.com').replace(/\/+$/, '');

// ---------------------------------------------------------------------------
// protobuf (minimal encoder/decoder for the fixed envelope schema)
// ---------------------------------------------------------------------------

function varint(value) {
  let n = BigInt(value);
  if (n < 0n) throw new Error('varint cannot be negative');
  const bytes = [];
  while (n > 0x7fn) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function key(fieldNumber, wireType) {
  return varint((fieldNumber << 3) | wireType);
}

function pbVarint(fieldNumber, value) {
  return Buffer.concat([key(fieldNumber, 0), varint(value)]);
}

function pbBool(fieldNumber, value) {
  return pbVarint(fieldNumber, value ? 1 : 0);
}

function pbBytes(fieldNumber, value) {
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([key(fieldNumber, 2), varint(buf.length), buf]);
}

function pbString(fieldNumber, value) {
  return pbBytes(fieldNumber, Buffer.from(String(value), 'utf8'));
}

function decodeFields(buffer) {
  const fields = new Map();
  let offset = 0;
  const readVarint = () => {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      if (offset >= buffer.length) throw new Error('protobuf varint truncated');
      const byte = buffer[offset++];
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 63n) throw new Error('protobuf varint too long');
    }
  };

  while (offset < buffer.length) {
    const tag = Number(readVarint());
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x7;
    let value;
    if (wireType === 0) {
      value = Number(readVarint());
    } else if (wireType === 2) {
      const length = Number(readVarint());
      value = buffer.subarray(offset, offset + length);
      offset += length;
    } else if (wireType === 1) {
      offset += 8;
      value = null;
    } else if (wireType === 5) {
      offset += 4;
      value = null;
    } else {
      throw new Error(`protobuf wire type ${wireType} is not supported`);
    }
    if (!fields.has(fieldNumber)) fields.set(fieldNumber, []);
    fields.get(fieldNumber).push(value);
  }
  return fields;
}

const firstBytes = (fields, n) => (fields.get(n) ? fields.get(n)[0] : undefined);
const firstNumber = (fields, n) => (fields.get(n) ? fields.get(n)[0] : undefined);

function encodeHeader(headerKey, headerValue) {
  return Buffer.concat([pbString(1, headerKey), pbString(2, headerValue)]);
}

function encodeApplicationRequest({ verb, path, body, headers }) {
  const parts = [pbString(1, verb), pbString(2, path)];
  for (const header of headers || []) parts.push(pbBytes(3, encodeHeader(header.key, header.value)));
  if (body && body.length) parts.push(pbBytes(4, body));
  parts.push(pbBool(5, true));
  return Buffer.concat(parts);
}

function encodeServiceFrame({ streamId, request }) {
  return Buffer.concat([pbVarint(1, streamId), pbBytes(2, request)]);
}

function encodeServiceRequest({ service, payload }) {
  return Buffer.concat([pbVarint(1, service), pbBytes(2, payload)]);
}

function encodeTransportFrame({ payload, chunkId, chunkIndex, totalChunks }) {
  const parts = [pbBytes(4, payload)];
  if (totalChunks > 1) {
    parts.push(pbVarint(1, chunkId), pbVarint(2, chunkIndex), pbVarint(3, totalChunks));
  }
  return Buffer.concat(parts);
}

function decodeServiceFrame(buffer) {
  const fields = decodeFields(buffer);
  const frame = { streamId: firstNumber(fields, 1) || 0 };
  const request = firstBytes(fields, 2);
  const response = firstBytes(fields, 3);
  const bodyChunk = firstBytes(fields, 4);
  const reset = firstBytes(fields, 5);
  if (request) {
    const r = decodeFields(request);
    frame.request = {
      verb: firstBytes(r, 1)?.toString('utf8'),
      path: firstBytes(r, 2)?.toString('utf8')
    };
  } else if (response) {
    const r = decodeFields(response);
    frame.response = {
      status: firstNumber(r, 1) || 0,
      body: firstBytes(r, 3) || Buffer.alloc(0),
      endBody: Boolean(firstNumber(r, 4))
    };
  } else if (bodyChunk) {
    const r = decodeFields(bodyChunk);
    frame.bodyChunk = {
      data: firstBytes(r, 1) || Buffer.alloc(0),
      endBody: Boolean(firstNumber(r, 2))
    };
  } else if (reset) {
    const r = decodeFields(reset);
    frame.reset = {
      code: firstNumber(r, 1) || 0,
      reason: firstBytes(r, 2)?.toString('utf8') || ''
    };
  }
  return frame;
}

// ---------------------------------------------------------------------------
// HTTPS session resolution (cookie -> access token -> VM -> hatch token)
// ---------------------------------------------------------------------------

function cookieHeader(account) {
  if (account.cookieString) return account.cookieString;
  const cookies = account.cookies || {};
  return Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join('; ');
}

function museHeaders(cookieString, accessToken) {
  const headers = {
    'User-Agent': USER_AGENT,
    'Referer': 'https://muse.ai/',
    'Origin': 'https://muse.ai',
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'Cookie': cookieString
  };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  return headers;
}

async function museFetch(path, { cookieString, accessToken, method = 'GET', body, timeoutMs }) {
  const headers = museHeaders(cookieString, accessToken);
  if (globalThis.fetch === NATIVE_FETCH) {
    headers.Connection = 'close';
  }
  const serializedBody = method === 'GET' ? undefined : (body === undefined ? '' : JSON.stringify(body));

  let response;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      response = await fetch(`${museApiBase()}${path}`, {
        method,
        headers,
        body: serializedBody,
        signal: AbortSignal.timeout(timeoutMs)
      });
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      const isTimeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
      if (isTimeout || attempt >= 1) {
        throw new MuseGatewayError(`${path} không gọi được: ${err.message}`, { code: 'MUSE_AUTH_UNREACHABLE' });
      }
    }
  }
  if (lastErr || !response) {
    throw new MuseGatewayError(`${path} không gọi được: ${lastErr ? lastErr.message : 'unknown'}`, { code: 'MUSE_AUTH_UNREACHABLE' });
  }
  const text = await response.text();
  if (!response.ok) {
    throw new MuseGatewayError(`${path} trả HTTP ${response.status}${text ? ` — ${text.slice(0, 160)}` : ''}`, {
      code: 'MUSE_AUTH_FAILED',
      status: response.status
    });
  }
  try {
    return text ? JSON.parse(text) : {};
  } catch (err) {
    throw new MuseGatewayError(`${path} trả JSON không hợp lệ`, { code: 'MUSE_AUTH_BAD_JSON' });
  }
}

const AUTH_TRANSPORTS = new Set(['auto', 'node', 'curlcffi']);

function authTransportMode() {
  const mode = env('MUSE_AUTH_TRANSPORT', 'auto').toLowerCase();
  return AUTH_TRANSPORTS.has(mode) ? mode : 'auto';
}

function shouldFallbackToBridge(err) {
  return Boolean(err) && (err.status === 403 || err.code === 'MUSE_AUTH_UNREACHABLE');
}

async function authViaNode(cookieString, authTimeout) {
  const auth = await museFetch('/api/auth/check', {
    cookieString, method: 'POST', timeoutMs: authTimeout
  });
  const accessToken = auth.access_token || auth.accessToken;
  if (!accessToken) {
    throw new MuseGatewayError('auth/check không trả access_token (cookie hết hạn?)', { code: 'MUSE_AUTH_NO_TOKEN' });
  }

  // gateway.py sends only the cookie here; the Bearer token goes to hatch/token.
  const session = await museFetch('/api/session', {
    cookieString, timeoutMs: authTimeout
  });
  const vmId = session.vm_id || session.vmId || session.vm_name;
  if (!vmId) {
    throw new MuseGatewayError('api/session không trả vm_id (VM đang tắt?)', { code: 'MUSE_NO_VM' });
  }

  const hatch = await museFetch('/api/hatch/token', {
    cookieString,
    accessToken,
    method: 'POST',
    body: { vmAddress: `wss://${vmId}.metaaivm.com/`, vmName: vmId },
    timeoutMs: authTimeout
  });
  if (!hatch.token) {
    throw new MuseGatewayError('hatch/token không trả token', { code: 'MUSE_NO_HATCH_TOKEN' });
  }
  return { accessToken, vmId, hatchToken: hatch.token, transport: 'node' };
}

async function authWithBridge(cookieString, authTimeout) {
  try {
    return await authViaBridge({ cookieString, apiBase: museApiBase(), timeoutMs: authTimeout });
  } catch (err) {
    if (err instanceof MuseGatewayError) throw err;
    throw new MuseGatewayError(err.message, { code: err.code || 'BRIDGE_FAILED', status: err.status || null });
  }
}

function sessionCacheKey(cookieString) {
  return crypto.createHash('sha256').update(cookieString).digest('hex');
}

function invalidateSessionCache(accountOrKey) {
  if (!accountOrKey) return;
  if (typeof accountOrKey === 'string') {
    SESSION_CACHE.delete(accountOrKey);
    return;
  }
  const cs = cookieHeader(accountOrKey);
  if (cs) SESSION_CACHE.delete(sessionCacheKey(cs));
}

async function resolveSession(account, { timeoutMs, log, forceRefresh = false } = {}) {
  const cookieString = cookieHeader(account);
  if (!cookieString) throw new MuseGatewayError('Account không có cookie', { code: 'MUSE_NO_COOKIES' });

  const cacheKey = sessionCacheKey(cookieString);
  if (forceRefresh) {
    SESSION_CACHE.delete(cacheKey);
  } else {
    const cached = SESSION_CACHE.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return { ...cached.session, cacheKey, fromCache: true };
    }
  }

  const authTimeout = timeoutMs || envInt('MUSE_GATEWAY_AUTH_TIMEOUT_MS', 15000);
  const mode = authTransportMode();
  let resolved;

  if (mode === 'curlcffi') {
    resolved = await authWithBridge(cookieString, authTimeout);
  } else if (mode === 'node') {
    resolved = await authViaNode(cookieString, authTimeout);
  } else {
    try {
      resolved = await authViaNode(cookieString, authTimeout);
    } catch (err) {
      if (!shouldFallbackToBridge(err)) throw err;
      log?.(`tier1: auth qua Node bị ${err.status || err.code}; thử lại qua curl_cffi (Chrome TLS fingerprint)`);
      resolved = await authWithBridge(cookieString, authTimeout);
    }
  }

  resolved.cookieString = cookieString;
  SESSION_CACHE.set(cacheKey, { session: resolved, expiresAt: Date.now() + CACHE_TTL_MS });
  return { ...resolved, cacheKey, fromCache: false };
}

// ---------------------------------------------------------------------------
// WebSocket + Noise transport
// ---------------------------------------------------------------------------

class GatewayConnection {
  constructor(ws, noise) {
    this.ws = ws;
    this.noise = noise;
    this.buffer = [];
    this.pending = [];
    this.chunks = new Map();
    // Streams whose frames nobody awaits (chat.stream is fire-and-forget): their
    // response/reset is recorded so a silently ignored send leaves a trace.
    this.watched = new Map();
    this.nextStreamId = 1;
    this.closed = false;
    this.error = null;
  }

  push(payload) {
    const waiter = this.pending.shift();
    if (waiter) waiter.resolve(payload);
    else this.buffer.push(payload);
  }

  fail(err) {
    this.error = err;
    while (this.pending.length) this.pending.shift().reject(err);
  }

  async readRaw(timeoutMs) {
    if (this.buffer.length) return this.buffer.shift();
    if (this.error) throw this.error;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.pending.findIndex(entry => entry.resolve === resolve);
        if (index >= 0) this.pending.splice(index, 1);
        reject(new MuseGatewayError('Hết thời gian chờ gateway', { code: 'MUSE_GATEWAY_TIMEOUT' }));
      }, timeoutMs);
      this.pending.push({
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: err => { clearTimeout(timer); reject(err); }
      });
    });
  }

  async readTransportFrame(timeoutMs) {
    const raw = await this.readRaw(timeoutMs);
    return this.noise.decrypt(Buffer.from(raw));
  }

  async readServiceFrame(timeoutMs) {
    for (;;) {
      const transportFrame = await this.readTransportFrame(timeoutMs);
      const fields = decodeFields(transportFrame);
      const payload = firstBytes(fields, 4);
      if (!payload) continue;
      const total = firstNumber(fields, 3) || 1;
      let assembled = payload;
      if (total > 1) {
        const chunkId = String(firstNumber(fields, 1) || 0);
        const index = firstNumber(fields, 2) || 0;
        const parts = this.chunks.get(chunkId) || {};
        parts[index] = payload;
        this.chunks.set(chunkId, parts);
        if (Object.keys(parts).length < total) continue;
        this.chunks.delete(chunkId);
        assembled = Buffer.concat(Array.from({ length: total }, (_, i) => parts[i]));
      }
      const serviceResponse = decodeFields(assembled);
      const inner = firstBytes(serviceResponse, 1);
      if (inner) return decodeServiceFrame(inner);
    }
  }

  send(serviceFrameBuffer) {
    const envelope = encodeServiceRequest({ service: 0, payload: serviceFrameBuffer });
    const max = 60000;
    const total = Math.ceil(envelope.length / max) || 1;
    const chunkId = crypto.randomInt(1, 2 ** 30);
    for (let index = 0; index < total; index += 1) {
      const slice = envelope.subarray(index * max, (index + 1) * max);
      const frame = encodeTransportFrame({ payload: slice, chunkId, chunkIndex: index, totalChunks: total });
      this.ws.send(this.noise.encrypt(frame));
    }
  }

  openStream({ verb, path, body }) {
    const streamId = this.nextStreamId++;
    const headers = [{ key: 'x-request-id', value: crypto.randomUUID() }];
    const rawBody = body === undefined || body === null ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8');
    if (rawBody.length) headers.push({ key: 'content-type', value: 'application/json' });
    const request = encodeApplicationRequest({ verb, path, body: rawBody, headers });
    this.send(encodeServiceFrame({ streamId, request }));
    return streamId;
  }

  // chat.stream is fire-and-forget: its frames come back while we poll history.
  // Without this the server's "HTTP 400 unknown node" or a reset just vanishes.
  watchStream(streamId, label) {
    const watch = { label, status: null, reset: null, frames: 0, bytes: 0, ended: false };
    this.watched.set(streamId, watch);
    return watch;
  }

  noteOtherFrame(frame) {
    const watch = this.watched.get(frame.streamId);
    if (!watch) return;
    watch.frames += 1;
    if (frame.reset) {
      watch.reset = `${frame.reset.code}: ${frame.reset.reason}`;
      debugLog(`${watch.label}: server reset stream ${frame.reset.code}: ${frame.reset.reason}`);
    } else if (frame.response) {
      watch.status = frame.response.status;
      watch.bytes += frame.response.body.length;
      watch.ended = frame.response.endBody;
      debugLog(`${watch.label}: response HTTP ${frame.response.status}, ${frame.response.body.length}B, end=${frame.response.endBody}`
        + (frame.response.body.length ? ` body[:300]=${bodyPreview(frame.response.body)}` : ''));
    } else if (frame.bodyChunk) {
      watch.bytes += frame.bodyChunk.data.length;
      watch.ended = frame.bodyChunk.endBody;
      debugLog(`${watch.label}: chunk ${frame.bodyChunk.data.length}B, end=${frame.bodyChunk.endBody}`
        + (frame.bodyChunk.data.length ? ` body[:300]=${bodyPreview(frame.bodyChunk.data)}` : ''));
    }
  }

  describeWatch(streamId) {
    const watch = this.watched.get(streamId);
    if (!watch) return 'không theo dõi';
    if (watch.reset) return `reset ${watch.reset}`;
    if (watch.frames === 0) return 'không có phản hồi nào';
    return `HTTP ${watch.status ?? '?'}, ${watch.bytes}B, ${watch.frames} frame${watch.ended ? ', đã kết thúc' : ', chưa kết thúc'}`;
  }

  streamFailure(streamId) {
    const watch = this.watched.get(streamId);
    if (!watch) return null;
    if (watch.reset) {
      return new MuseGatewayError(`chat.stream bị reset (${watch.reset})`, {
        code: 'MUSE_GATEWAY_RESET'
      });
    }
    if (watch.status !== null && (watch.status < 200 || watch.status >= 300)) {
      return new MuseGatewayError(`chat.stream trả HTTP ${watch.status}`, {
        code: 'MUSE_STREAM_REJECTED',
        status: watch.status
      });
    }
    return null;
  }

  async request(verb, path, body, timeoutMs) {
    const streamId = this.openStream({ verb, path, body });
    const deadline = Date.now() + timeoutMs;
    let status = null;
    const chunks = [];
    for (;;) {
      if (Date.now() > deadline) {
        throw new MuseGatewayError(`${verb} ${path} quá thời gian chờ`, { code: 'MUSE_GATEWAY_TIMEOUT' });
      }
      const frame = await this.readServiceFrame(Math.max(deadline - Date.now(), 1));
      if (frame.streamId !== streamId) {
        this.noteOtherFrame(frame);
        continue;
      }
      if (frame.reset) {
        throw new MuseGatewayError(`gateway reset stream ${frame.reset.code}: ${frame.reset.reason}`, {
          code: 'MUSE_GATEWAY_RESET'
        });
      }
      if (frame.response) {
        status = frame.response.status;
        if (frame.response.body.length) chunks.push(frame.response.body);
        if (frame.response.endBody) break;
      } else if (frame.bodyChunk && status !== null) {
        if (frame.bodyChunk.data.length) chunks.push(frame.bodyChunk.data);
        if (frame.bodyChunk.endBody) break;
      }
    }
    const raw = Buffer.concat(chunks);
    if (status < 200 || status >= 300) {
      throw new MuseGatewayError(`${verb} ${path} trả HTTP ${status}${raw.length ? ` — ${raw.toString('utf8').slice(0, 160)}` : ''}`, {
        code: 'MUSE_GATEWAY_HTTP',
        status
      });
    }
    if (!raw.length) return {};
    try {
      return JSON.parse(raw.toString('utf8'));
    } catch (err) {
      throw new MuseGatewayError(`${verb} ${path} trả JSON không hợp lệ`, { code: 'MUSE_GATEWAY_BAD_JSON' });
    }
  }

  close() {
    this.closed = true;
    try { this.ws.close(); } catch (err) { /* already closed */ }
  }
}

function connectBridgeSocket(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const ws = new BridgeWebSocket(url, { timeoutMs });
    let settled = false;
    const fail = err => {
      if (settled) return;
      settled = true;
      ws.close();
      reject(err instanceof MuseGatewayError
        ? err
        : new MuseGatewayError(err && err.message ? err.message : 'Không mở được WebSocket qua curl_cffi', {
          code: (err && err.code) || 'MUSE_WS_ERROR'
        }));
    };
    ws.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      resolve(ws);
    });
    ws.addEventListener('error', fail);
    ws.addEventListener('close', event => fail(new MuseGatewayError(
      `Bridge WebSocket đóng trước khi mở${event && event.reason ? `: ${event.reason}` : ''}`,
      { code: 'MUSE_WS_CLOSED' }
    )));
  });
}

function connectSocket(url, timeoutMs, transport) {
  if (transport === 'curlcffi') return connectBridgeSocket(url, timeoutMs);
  if (typeof WebSocket === 'undefined') {
    return Promise.reject(new MuseGatewayError('Runtime không có WebSocket (cần Node 22+)', { code: 'MUSE_NO_WEBSOCKET' }));
  }
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    let settled = false;
    const failOnce = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch (_) { /* ignore */ }
      reject(err);
    };
    const timer = setTimeout(() => {
      failOnce(new MuseGatewayError('Kết nối WebSocket quá thời gian chờ', { code: 'MUSE_WS_TIMEOUT' }));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    ws.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ws);
    }, { once: true });
    ws.addEventListener('error', () => {
      failOnce(new MuseGatewayError('Không mở được WebSocket tới gateway', { code: 'MUSE_WS_ERROR' }));
    }, { once: true });
    ws.addEventListener('close', event => {
      failOnce(new MuseGatewayError(
        `WebSocket đóng trước khi mở${event && event.reason ? `: ${event.reason}` : ''}`,
        { code: 'MUSE_WS_CLOSED' }
      ));
    }, { once: true });
  });
}

async function openGateway(session, { timeoutMs } = {}) {
  const handshakeTimeout = timeoutMs || envInt('MUSE_GATEWAY_HANDSHAKE_TIMEOUT_MS', 20000);
  const url = `${gatewayWsBase()}/v1/noise?vm_id=${encodeURIComponent(session.vmId)}` +
    `&auth_token=${encodeURIComponent(session.hatchToken)}`;
  const ws = await connectSocket(url, handshakeTimeout, session.transport);
  const noise = new NoiseXX({ initiator: true });
  const connection = new GatewayConnection(ws, noise);

  ws.addEventListener('message', event => {
    const data = event.data;
    if (data instanceof ArrayBuffer) connection.push(Buffer.from(data));
    else if (Buffer.isBuffer(data)) connection.push(data);
    else connection.push(Buffer.from(data));
  });
  ws.addEventListener('close', () => connection.fail(new MuseGatewayError('Gateway đóng kết nối', { code: 'MUSE_WS_CLOSED' })));
  ws.addEventListener('error', () => connection.fail(new MuseGatewayError('Gateway gặp lỗi WebSocket', { code: 'MUSE_WS_ERROR' })));

  try {
    ws.send(noise.writeFirst());
    const second = await connection.readRaw(handshakeTimeout);
    noise.readSecond(second);
    ws.send(noise.writeThird());
    noise.split();
  } catch (err) {
    connection.close();
    throw err instanceof MuseGatewayError
      ? err
      : new MuseGatewayError(`Bắt tay Noise thất bại: ${err.message}`, { code: 'MUSE_NOISE_HANDSHAKE' });
  }
  return connection;
}

async function connectWithWake(session, options, log) {
  try {
    return await openGateway(session, options);
  } catch (firstError) {
    if (firstError.code === 'MUSE_WS_ERROR' || firstError.code === 'MUSE_WS_TIMEOUT') {
      log?.('tier1: gateway unreachable, asking muse.ai to wake the VM');
      const wakeBody = { vm_id: session.vmId, retry_count: 0 };
      const wakeTimeout = envInt('MUSE_GATEWAY_WAKE_TIMEOUT_MS', 30000);
      try {
        if (session.transport === 'curlcffi') {
          const wake = await wakeViaBridge({
            cookieString: session.cookieString,
            apiBase: museApiBase(),
            accessToken: session.accessToken,
            vmId: session.vmId,
            retryCount: 0,
            timeoutMs: wakeTimeout
          });
          debugLog(`wake qua bridge: HTTP ${wake.status ?? '?'}`);
          log?.(`tier1: wake qua bridge → HTTP ${wake.status ?? '?'}`);
        } else {
          await museFetch('/api/hatch/vm/wake', {
            cookieString: session.cookieString,
            accessToken: session.accessToken,
            method: 'POST',
            body: wakeBody,
            timeoutMs: wakeTimeout
          });
          debugLog('wake qua Node fetch: OK');
        }
      } catch (wakeError) {
        debugLog(`wake lỗi ${wakeError.code || '?'}: ${wakeError.message}`);
        log?.(`tier1: wake failed: ${wakeError.message}`);
      }
      return openGateway(session, options);
    }
    throw firstError;
  }
}

// ---------------------------------------------------------------------------
// chat
// ---------------------------------------------------------------------------

function flattenMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const lines = [];
  for (let index = 0; index < list.length; index += 1) {
    const message = list[index];
    const content = typeof message.content === 'string'
      ? message.content
      : Array.isArray(message.content)
        ? message.content.map(part => (typeof part === 'string' ? part : part?.text || '')).join('')
        : '';
    if (!content) continue;
    const isLast = index === list.length - 1;
    if (message.role === 'system') lines.push(`[Hướng dẫn hệ thống] ${content}`);
    else if (message.role === 'assistant') lines.push(`[Trợ lý trước đó] ${content}`);
    else if (message.role === 'tool') lines.push(`[Kết quả công cụ] ${content}`);
    else lines.push(isLast ? content : `[Người dùng trước đó] ${content}`);
  }
  return lines.join('\n\n');
}

// Mirrors cli.py reply_relation/is_reply: a proactive push points at its own
// message id, while a genuine reply may quote a *different* message and must
// still count. Dropping every event that has reply_to_message_id lost real
// replies that quoted one.
function replyRelation(event, inner) {
  const target = event.reply_to_message_id || inner.reply_to_message_id || null;
  const messageId = inner.message_id || event.message_id || null;
  return { target, selfReference: Boolean(target && messageId && target === messageId) };
}

function historyEvents(payload) {
  const page = unwrapApiResponse(payload, 'chat.history');
  if (Array.isArray(page.chat_events)) return page.chat_events;
  if (Array.isArray(page.items)) return page.items;
  return [];
}

function extractEventTextValue(event) {
  const inner = (event && typeof event.payload === 'object' && event.payload) || {};
  const raw = inner.display_text || inner.content || event.display_text || event.content || '';
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw.map(part => (typeof part === 'string' ? part : part?.text || '')).join('');
  }
  return String(raw || '');
}

function isMuseErrorReplyText(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return false;
  return MUSE_CANNED_ERROR_RE.test(trimmed);
}

function findAssistantFailure(payload, baselineSeq) {
  for (const event of historyEvents(payload)) {
    const inner = event && typeof event.payload === 'object' && event.payload ? event.payload : {};
    if (event.event_name !== 'message.assistant') continue;
    if (!(Number(event.seq) > baselineSeq)) continue;
    if (replyRelation(event, inner).selfReference) continue;

    const statusRaw = String(inner.status || event.status || '').trim();
    const statusLower = statusRaw.toLowerCase();
    const errField = inner.error || event.error || null;
    const text = extractEventTextValue(event);

    if (FAILED_EVENT_STATUSES.has(statusLower) || errField) {
      const detail = (errField && typeof errField === 'object')
        ? (errField.message || JSON.stringify(errField))
        : (errField || text || statusRaw || 'failed');
      return new MuseGatewayError(
        `Muse trả trạng thái lỗi (${statusRaw || 'error'}): ${String(detail).slice(0, 160)}`,
        { code: 'MUSE_UPSTREAM_REPLY_ERROR' }
      );
    }

    if (!PENDING_EVENT_STATUSES.has(statusLower) && isMuseErrorReplyText(text)) {
      return new MuseGatewayError(
        `Muse trả thông báo lỗi hệ thống: ${text.trim().slice(0, 160)}`,
        { code: 'MUSE_UPSTREAM_REPLY_ERROR' }
      );
    }
  }
  return null;
}

function assistantReplies(payload, baselineSeq) {
  return historyEvents(payload)
    .filter(event => {
      const inner = event && typeof event.payload === 'object' && event.payload ? event.payload : {};
      if (event.event_name !== 'message.assistant') return false;
      if (!(Number(event.seq) > baselineSeq)) return false;
      if (replyRelation(event, inner).selfReference) return false;
      const statusLower = String(inner.status || event.status || '').trim().toLowerCase();
      if (PENDING_EVENT_STATUSES.has(statusLower) || FAILED_EVENT_STATUSES.has(statusLower)) return false;
      if (inner.error || event.error) return false;
      const text = extractEventTextValue(event);
      if (isMuseErrorReplyText(text)) return false;
      return inner.display_text || inner.content || event.display_text || event.content;
    })
    .sort((a, b) => Number(a.seq) - Number(b.seq));
}

const eventText = event => extractEventTextValue(event);
const eventSeq = event => Number(event.seq) || 0;

// One line per history event for the debug log: name, seq, status, whether it is a
// reply — never the message text, which is the user's own content.
function sampleEvents(events) {
  if (!Array.isArray(events) || !events.length) return '';
  const sample = events.slice(-3).map(event => {
    const inner = (event && event.payload) || {};
    const status = inner.status || event.status || '-';
    const replyMark = event.reply_to_message_id || inner.reply_to_message_id ? '/reply' : '';
    return `${event.event_name || '?'}#${event.seq ?? '?'}/${status}${replyMark}`;
  });
  return ` mẫu=[${sample.join(', ')}]`;
}

// The reference client keeps node_id in config.json and reuses it for every message
// (cli.py load_config). A fresh random id per call is a device the VM has never seen,
// so persist ours next to the account store and keep it across restarts.
const NODE_ID_CACHE = { value: null };

function nodeIdFile() {
  const dir = env('DATA_DIR', '').trim();
  return dir ? nodePath.join(dir, 'node-id.json') : null;
}

function loadNodeId() {
  const fromEnv = env('MUSE_NODE_ID', '').trim();
  if (fromEnv) return fromEnv;
  if (NODE_ID_CACHE.value) return NODE_ID_CACHE.value;
  const file = nodeIdFile();
  if (file) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved && typeof saved.node_id === 'string' && saved.node_id.trim()) {
        NODE_ID_CACHE.value = saved.node_id.trim();
        debugLog(`node_id: nạp từ ${file}`);
        return NODE_ID_CACHE.value;
      }
    } catch (err) { /* chưa có file — tạo mới bên dưới */ }
  }
  NODE_ID_CACHE.value = crypto.randomBytes(8).toString('hex');
  debugLog(`node_id: tạo mới ${NODE_ID_CACHE.value}`);
  if (file) {
    try {
      fs.mkdirSync(nodePath.dirname(file), { recursive: true, mode: 0o700 });
      const temp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, `${JSON.stringify({ node_id: NODE_ID_CACHE.value })}\n`, { mode: 0o600 });
      fs.renameSync(temp, file);
      debugLog(`node_id: đã lưu vào ${file}`);
    } catch (err) {
      debugLog(`node_id: không ghi được ${file} (${err.message})`);
    }
  }
  return NODE_ID_CACHE.value;
}

// Wake the personal VM before the first stream instead of only after a failed
// WebSocket: on the VPS the sleep state showed up as "stream accepted (200),
// nothing ever processed". Only the Chrome-fingerprinted bridge can do this.
async function prewakeSession(session, log) {
  if (session.transport !== 'curlcffi') return null;
  const wakeTimeout = envInt('MUSE_GATEWAY_WAKE_TIMEOUT_MS', 30000);
  try {
    const wake = await wakeViaBridge({
      cookieString: session.cookieString,
      apiBase: museApiBase(),
      accessToken: session.accessToken,
      vmId: session.vmId,
      retryCount: 0,
      timeoutMs: wakeTimeout
    });
    const status = wake && wake.status !== undefined ? wake.status : '?';
    const state = bodyPreview(wake && wake.body);
    debugLog(`wake trước stream: HTTP ${status}${state ? ` body[:300]=${state}` : ''}`);
    log?.(`tier1: wake trước stream → HTTP ${status}`);
    return status;
  } catch (wakeError) {
    debugLog(`wake trước stream lỗi ${wakeError.code || '?'}: ${wakeError.message}`);
    log?.(`tier1: wake trước stream thất bại: ${wakeError.message}`);
    return null;
  }
}

async function readHistory(connection, limit, timeoutMs) {
  const payload = await connection.request('GET', `/chat/history?limit=${limit}`, undefined, timeoutMs);
  return {
    payload,
    keys: Object.keys(payload && typeof payload === 'object' ? payload : {}).slice(0, 10),
    events: historyEvents(payload)
  };
}

function waitDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      return reject(new MuseGatewayError('Client đã đóng kết nối', { code: 'CLIENT_DISCONNECTED' }));
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new MuseGatewayError('Client đã đóng kết nối', { code: 'CLIENT_DISCONNECTED' }));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function runChatSession(session, { messages, waitMs, pollMs, quietMs, log, started, signal }) {
  await prewakeSession(session, log);

  const connection = await connectWithWake(session, {}, log);
  debugLog(`WebSocket mở + Noise handshake xong (${Date.now() - started}ms)`);
  try {
    const history = await readHistory(connection, 1, envInt('MUSE_GATEWAY_REQUEST_TIMEOUT_MS', 15000));
    const existing = history.events;
    const baselineSeq = existing.reduce((max, event) => Math.max(max, Number(event.seq) || 0), 0);
    debugLog(`history mốc: seq=${baselineSeq} events=${existing.length} keys=[${history.keys.join(',')}]${sampleEvents(existing)}`);

    const prompt = flattenMessages(messages);
    if (!prompt) throw new MuseGatewayError('Không có nội dung để gửi Muse', { code: 'MUSE_EMPTY_PROMPT' });

    const nodeId = loadNodeId();
    const streamBody = {
      items: [{ type: 'text', text: prompt }],
      node_id: nodeId,
      capabilities: {}
    };
    const streamId = connection.openStream({ verb: 'POST', path: '/chat/stream', body: streamBody });
    connection.watchStream(streamId, 'chat.stream');
    debugLog(`chat.stream gửi: stream=${streamId} node_id=${nodeId} prompt=${prompt.length} ký tự fields=${Object.keys(streamBody).join(',')}`);

    // Default 25s (instead of 90s) so a silent/sleeping VM fails over to Tier 2
    // well inside client/reverse-proxy timeouts (20-60s).
    const totalWait = waitMs || envInt('MUSE_GATEWAY_WAIT_MS', 25000);
    const poll = pollMs || envInt('MUSE_GATEWAY_POLL_MS', 1000);
    const quiet = quietMs || envInt('MUSE_GATEWAY_QUIET_MS', 4000);
    const deadline = Date.now() + totalWait;
    let seenSeq = baselineSeq;
    let quietDeadline = null;
    const collected = [];
    let polls = 0;

    while (Date.now() < deadline) {
      await waitDelay(poll, signal);
      polls += 1;
      let page;
      try {
        page = await readHistory(connection, 10, envInt('MUSE_GATEWAY_REQUEST_TIMEOUT_MS', 15000));
      } catch (err) {
        if (err.code === 'MUSE_WS_CLOSED' || err.code === 'CLIENT_DISCONNECTED') throw err;
        const streamErrOnCatch = connection.streamFailure(streamId);
        if (streamErrOnCatch) throw streamErrOnCatch;
        debugLog(`poll #${polls}: history lỗi ${err.code}: ${err.message}`);
        continue;
      }

      const streamErr = connection.streamFailure(streamId);
      if (streamErr) {
        debugLog(`poll #${polls}: ${streamErr.message}`);
        throw streamErr;
      }

      const assistantFailure = findAssistantFailure(page.payload, seenSeq);
      if (assistantFailure) {
        debugLog(`poll #${polls}: phát hiện phản hồi lỗi từ Muse -> ${assistantFailure.message}`);
        throw assistantFailure;
      }

      const events = page.events;
      const newer = events.filter(event => (Number(event.seq) || 0) > seenSeq);
      const fresh = assistantReplies(page.payload, seenSeq);
      debugLog(`poll #${polls}: keys=[${page.keys.join(',')}] raw=${events.length} mới hơn mốc=${newer.length} khớp trả lời=${fresh.length}${sampleEvents(newer)}`);
      for (const event of fresh) {
        collected.push(eventText(event));
        seenSeq = Math.max(seenSeq, eventSeq(event));
      }
      if (fresh.length) quietDeadline = Date.now() + quiet;
      if (quietDeadline && Date.now() >= quietDeadline) break;
    }

    if (!collected.length) {
      const streamErr = connection.streamFailure(streamId);
      if (streamErr) throw streamErr;
      const streamState = connection.describeWatch(streamId);
      debugLog(`hết ${Math.round(totalWait / 1000)}s không có trả lời; chat.stream: ${streamState}`);
      throw new MuseGatewayError(
        `Muse không trả lời trong ${Math.round(totalWait / 1000)}s (chat.stream: ${streamState})`,
        { code: 'MUSE_NO_REPLY' }
      );
    }
    return { text: collected.join('\n\n'), model: PROTOCOL_NAME, transport: 'noise-websocket' };
  } finally {
    connection.close();
  }
}

async function chatWithMuse({ account, messages, waitMs, pollMs, quietMs, log, signal } = {}) {
  if (env('MUSE_GATEWAY_ENABLED', 'true').toLowerCase() === 'false') {
    throw new MuseGatewayError('Tier 1 đang tắt (MUSE_GATEWAY_ENABLED=false)', { code: 'MUSE_DISABLED' });
  }
  const started = Date.now();
  let session = await resolveSession(account, { log });
  debugLog(`session xong: vm_id=${session.vmId} transport=${session.transport} cached=${Boolean(session.fromCache)} (${Date.now() - started}ms)`);

  try {
    return await runChatSession(session, { messages, waitMs, pollMs, quietMs, log, started, signal });
  } catch (err) {
    const code = err && err.code;
    const status = err && err.status;
    if (CACHE_EVICT_CODES.has(code) || status === 401 || status === 403) {
      invalidateSessionCache(session.cacheKey || account);
    }
    const shouldReauthOnce = Boolean(session.fromCache) &&
      !(signal && signal.aborted) &&
      (REAUTH_RETRYABLE_CODES.has(code) || status === 401 || status === 403);
    if (!shouldReauthOnce) {
      throw err;
    }
    debugLog(`cached session thất bại (${code || status}); xóa cache và xin lại hatch token một lần`);
    log?.(`tier1: cached session thất bại (${code || status}); xin lại hatch token`);
    session = await resolveSession(account, { log, forceRefresh: true });
    return runChatSession(session, { messages, waitMs, pollMs, quietMs, log, started, signal });
  }
}

function resetSessionCache() {
  SESSION_CACHE.clear();
}

function resetNodeIdCache() {
  NODE_ID_CACHE.value = null;
}

module.exports = {
  MuseGatewayError,
  chatWithMuse,
  resolveSession,
  flattenMessages,
  assistantReplies,
  historyEvents,
  unwrapApiResponse,
  bodyPreview,
  loadNodeId,
  resetNodeIdCache,
  resetSessionCache,
  debugEnabled,
  encodeServiceFrame,
  encodeServiceRequest,
  encodeApplicationRequest,
  encodeTransportFrame,
  decodeServiceFrame,
  decodeFields,
  museApiBase,
  gatewayWsBase
};
