// Upstream clients for the OpenAI-compatible router behind /v1/chat/completions.
// Tier 1: Muse session relay (cookie, FREE)
// Tier 2: Free OpenAI-compatible provider such as Groq (GROQ_API_KEY, FREE, supports tool_calls)
// Tier 3: Meta Model API (MODEL_API_KEY, PAID fallback with cost guard).
// Only environment variable NAMES are referenced here; never hardcode a key.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { chatWithMuse, MuseGatewayError } = require('./muse-gateway');

const NATIVE_FETCH = globalThis.fetch;
let noKeepAliveDispatcher = undefined;

const DEFAULT_MUSE_MODEL = 'muse-spark-1.3';
const DEFAULT_GROQ_MODEL = 'llama-3.3-70b-versatile';
// Muse reasoning models reject these parameters with HTTP 400.
const REASONING_UNSUPPORTED = ['stop', 'logit_bias', 'logprobs', 'top_logprobs'];
const RETRYABLE_HTTP_STATUSES = new Set([500, 502, 503, 504]);
const PASSTHROUGH = [
  'max_tokens',
  'max_completion_tokens',
  'stop',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'response_format',
  'seed',
  'presence_penalty',
  'frequency_penalty',
  'user',
  'n',
  'stream_options'
];

function env(name, fallback) {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : fallback;
}

function baseUrl(name, fallback) {
  return env(name, fallback).replace(/\/+$/, '');
}

function metaApiBase() {
  return baseUrl('META_API_BASE_URL', 'https://api.meta.ai/v1');
}

function groqApiBase() {
  return baseUrl('GROQ_API_BASE_URL', 'https://api.groq.com/openai/v1');
}

function positiveNumber(name, fallback) {
  const value = Number(env(name, String(fallback)));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || !String(raw).trim()) return fallback;
  const value = Number.parseInt(String(raw).trim(), 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function upstreamTimeoutMs() {
  return positiveNumber('MUSE_UPSTREAM_TIMEOUT_MS', 600000);
}

// Separate connect + response-headers deadline so a half-open socket or wedged
// upstream fails over within client/reverse-proxy timeouts instead of 10 minutes.
function upstreamFirstByteTimeoutMs() {
  return Math.min(
    upstreamTimeoutMs(),
    positiveNumber('MUSE_UPSTREAM_FIRST_BYTE_TIMEOUT_MS', 45000)
  );
}

function upstreamMaxRetries() {
  return Math.min(3, nonNegativeInt('MUSE_UPSTREAM_RETRIES', 1));
}

function upstreamRetryDelayMs() {
  return positiveNumber('MUSE_UPSTREAM_RETRY_DELAY_MS', 150);
}

// ---------------------------------------------------------------------------
// Paid Tier (Meta Model API) Cost Guard & 402 Circuit Breaker
// ---------------------------------------------------------------------------
const paidGuardState = {
  blockedUntil: 0,
  blockReason: '',
  day: '',
  tokensUsed: 0,
  loadedFile: ''
};

function currentUtcDay() {
  return new Date().toISOString().slice(0, 10);
}

function paidUsageFile() {
  const dir = env('DATA_DIR', '');
  return dir ? path.join(dir, 'paid-usage.json') : '';
}

function loadDailyUsage(today) {
  const file = paidUsageFile();
  if (!file) return;
  if (paidGuardState.loadedFile === file && paidGuardState.day === today) return;
  paidGuardState.loadedFile = file;
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved && saved.day === today && Number.isFinite(Number(saved.tokensUsed))) {
      paidGuardState.tokensUsed = Math.max(0, Math.round(Number(saved.tokensUsed)));
    }
  } catch (_) {
    // Missing or unreadable file — keep in-memory counter.
  }
}

function persistDailyUsage() {
  const file = paidUsageFile();
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({
      day: paidGuardState.day,
      tokensUsed: paidGuardState.tokensUsed,
      updatedAt: new Date().toISOString()
    })}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (_) {
    // Non-fatal: in-memory guard still protects the running process.
  }
}

function resetDailyBudgetIfNeeded() {
  const today = currentUtcDay();
  if (paidGuardState.day !== today) {
    paidGuardState.day = today;
    paidGuardState.tokensUsed = 0;
    paidGuardState.loadedFile = '';
  }
  loadDailyUsage(today);
}

function paidFallbackAllowed() {
  const raw = env('MUSE_ALLOW_PAID_FALLBACK', 'false').toLowerCase();
  return raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on';
}

function paidDailyTokenBudget() {
  return nonNegativeInt('MUSE_PAID_DAILY_TOKEN_BUDGET', 0);
}

function paidCooldownMs() {
  return positiveNumber('MUSE_PAID_COOLDOWN_MS', 30 * 60 * 1000);
}

function recordPaidTokens(tokens) {
  const n = Number(tokens);
  if (!Number.isFinite(n) || n <= 0) return;
  resetDailyBudgetIfNeeded();
  paidGuardState.tokensUsed += Math.round(n);
  persistDailyUsage();
}

function resetPaidCostGuard({ clearPersisted = false } = {}) {
  paidGuardState.blockedUntil = 0;
  paidGuardState.blockReason = '';
  paidGuardState.day = '';
  paidGuardState.tokensUsed = 0;
  paidGuardState.loadedFile = '';
  if (clearPersisted) {
    const file = paidUsageFile();
    if (file) {
      try { fs.unlinkSync(file); } catch (_) {}
    }
  }
}

function checkPaidCostGuard() {
  if (!paidFallbackAllowed()) {
    return 'Meta Model API đang khóa bởi MUSE_ALLOW_PAID_FALLBACK=false (chế độ chỉ dùng FREE)';
  }
  if (paidGuardState.blockedUntil > Date.now()) {
    const mins = Math.max(1, Math.ceil((paidGuardState.blockedUntil - Date.now()) / 60000));
    return `Meta Model API đang tạm ngắt mạch (${paidGuardState.blockReason || 'HTTP 402'}; thử lại sau ~${mins} phút)`;
  }
  const budget = paidDailyTokenBudget();
  if (budget > 0) {
    resetDailyBudgetIfNeeded();
    if (paidGuardState.tokensUsed >= budget) {
      return `Meta Model API đã chạm giới hạn ngân sách ngày (${paidGuardState.tokensUsed}/${budget} tokens)`;
    }
  }
  return null;
}

// Obtain a non-pooling Undici Agent when running on Node's built-in fetch so
// server `Keep-Alive: timeout=600` headers never keep sockets across 5-minute
// NAT / L4 LB idle drops. Returns null if global.fetch is stubbed in unit tests.
function resolveNoKeepAliveDispatcher() {
  if (globalThis.fetch !== NATIVE_FETCH) return null;
  if (noKeepAliveDispatcher !== undefined) return noKeepAliveDispatcher;
  try {
    const sym = Object.getOwnPropertySymbols(globalThis)
      .find(s => String(s).includes('undici.globalDispatcher'));
    const globalAgent = sym ? globalThis[sym] : null;
    if (globalAgent && typeof globalAgent.constructor === 'function') {
      noKeepAliveDispatcher = new globalAgent.constructor({
        pipelining: 0,
        keepAliveTimeout: 1,
        keepAliveMaxTimeout: 1
      });
      return noKeepAliveDispatcher;
    }
  } catch (_) {
    // Fall back to Connection: close header below.
  }
  noKeepAliveDispatcher = null;
  return null;
}

function isReasoningModel(model) {
  return /^muse-(spark|wonder)-/i.test(String(model || ''));
}

// Coding clients may send a persona id or a foreign model name (gpt-4o, claude-*).
// Those cannot be resolved by the Muse endpoint, so they map to MUSE_UPSTREAM_MODEL.
function resolveMuseModel(requested) {
  const model = String(requested || '').trim().replace(/^muse\//i, '');
  if (/^muse-(spark|wonder)-[a-z0-9._-]+$/i.test(model)) return model;
  return env('MUSE_UPSTREAM_MODEL', DEFAULT_MUSE_MODEL);
}

function resolveGroqModel() {
  return env('GROQ_MODEL', DEFAULT_GROQ_MODEL);
}

function buildPayload(input, options) {
  const payload = {
    model: options.model,
    messages: input.messages,
    stream: Boolean(options.stream)
  };

  if (typeof input.temperature === 'number') payload.temperature = input.temperature;
  if (typeof input.top_p === 'number') payload.top_p = input.top_p;

  for (const key of PASSTHROUGH) {
    if (input[key] !== undefined) payload[key] = input[key];
  }

  if (isReasoningModel(options.model)) {
    for (const key of REASONING_UNSUPPORTED) delete payload[key];
  }

  return payload;
}

function extractCauseDetail(err) {
  const cause = err && err.cause;
  if (!cause) return '';
  if (typeof cause === 'string') return cause;
  const parts = [];
  if (cause.code) parts.push(cause.code);
  if (cause.syscall) parts.push(cause.syscall);
  if (cause.message && cause.message !== err.message) parts.push(cause.message);
  if (!parts.length && Array.isArray(cause.errors) && cause.errors.length) {
    const first = cause.errors[0];
    if (first && first.code) parts.push(first.code);
    if (first && first.message) parts.push(first.message);
  }
  return parts.join(' ').trim();
}

function isTimeoutOrAbort(err) {
  if (!err) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  if (err.code === 'UPSTREAM_FIRST_BYTE_TIMEOUT' || err.code === 'UPSTREAM_TOTAL_TIMEOUT') return true;
  const causeCode = err.cause && err.cause.code;
  return causeCode === 'UND_ERR_HEADERS_TIMEOUT' || causeCode === 'UND_ERR_BODY_TIMEOUT';
}

function describeError(err) {
  if (!err) return 'lỗi không rõ';
  if (err.code === 'UPSTREAM_FIRST_BYTE_TIMEOUT') {
    return `quá thời gian chờ phản hồi đầu tiên (${err.message || 'first-byte timeout'})`;
  }
  if (err.name === 'TimeoutError' || err.name === 'AbortError') {
    return err.message && err.message !== 'The operation was aborted due to timeout'
      ? `quá thời gian chờ (${err.message})`
      : 'quá thời gian chờ';
  }
  const causeDetail = extractCauseDetail(err);
  const base = `${err.name || 'Error'}: ${err.message || String(err)}`;
  return causeDetail ? `${base} (${causeDetail})` : base;
}

async function readErrorBody(response) {
  try {
    const text = await response.text();
    const compact = String(text || '').replace(/\s+/g, ' ').trim();
    return compact.slice(0, 300);
  } catch (_) {
    try { await response.body?.cancel?.(); } catch (__) {}
    return '';
  }
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise(resolve => {
    if (signal && signal.aborted) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function tryMuseGateway(options) {
  const account = options.account;
  const cookies = account && account.cookies;

  if (!account || !cookies || !cookies.hatch_sess) {
    return { ok: false, skipped: true, reason: 'Chưa có phiên Muse (hatch_sess) trong account pool' };
  }
  if (account.liveVerified === false) {
    return { ok: false, skipped: true, reason: 'Phiên Muse không còn live (cookie hết hạn)' };
  }
  if (Array.isArray(options.tools) && options.tools.length) {
    return { ok: false, skipped: true, reason: 'Yêu cầu có tools — phiên Muse không hỗ trợ tool calling' };
  }

  // Muse has no REST chat endpoint: the session talks to the VM gateway over
  // wss://…/v1/noise (Noise_XX + protobuf). muse-gateway.js owns that transport.
  try {
    const result = await chatWithMuse({
      account,
      messages: options.messages,
      signal: options.signal
    });
    if (!result.text || !result.text.trim()) {
      return { ok: false, reason: 'Muse Gateway không trả nội dung text' };
    }
    return { ok: true, tier: 1, provider: 'muse-gateway', text: result.text };
  } catch (err) {
    const message = err instanceof MuseGatewayError ? err.message : describeError(err);
    return { ok: false, status: err && err.status, reason: `Muse Gateway: ${message}` };
  }
}

async function callOpenAICompatibleOnce(options) {
  const { base, apiKey, tier, provider, payload, stream, signal: externalSignal } = options;
  const totalMs = upstreamTimeoutMs();
  const firstByteMs = upstreamFirstByteTimeoutMs();

  const controller = new AbortController();
  let abortReason = null;
  let streamHandedOff = false;

  const abortWith = reason => {
    if (!controller.signal.aborted) {
      abortReason = reason;
      controller.abort(reason);
    }
  };

  const onExternalAbort = () => {
    const err = new Error('Client đã đóng kết nối');
    err.name = 'AbortError';
    err.code = 'CLIENT_DISCONNECTED';
    abortWith(err);
  };

  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const firstByteTimer = setTimeout(() => {
    const err = new Error(`${firstByteMs}ms`);
    err.name = 'TimeoutError';
    err.code = 'UPSTREAM_FIRST_BYTE_TIMEOUT';
    abortWith(err);
  }, firstByteMs);
  if (typeof firstByteTimer.unref === 'function') firstByteTimer.unref();

  const totalTimer = setTimeout(() => {
    const err = new Error(`${totalMs}ms`);
    err.name = 'TimeoutError';
    err.code = 'UPSTREAM_TOTAL_TIMEOUT';
    abortWith(err);
  }, totalMs);
  if (typeof totalTimer.unref === 'function') totalTimer.unref();

  const cleanupAll = () => {
    clearTimeout(firstByteTimer);
    clearTimeout(totalTimer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  };

  try {
    const isNative = globalThis.fetch === NATIVE_FETCH;
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: stream ? 'text/event-stream' : 'application/json'
    };
    if (isNative) {
      headers.Connection = 'close';
    }

    const fetchInit = {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal
    };
    const dispatcher = resolveNoKeepAliveDispatcher();
    if (dispatcher) {
      fetchInit.dispatcher = dispatcher;
    }

    const response = await fetch(`${base}/chat/completions`, fetchInit);
    clearTimeout(firstByteTimer);

    if (!response.ok) {
      const detail = await readErrorBody(response);
      cleanupAll();
      return {
        ok: false,
        status: response.status,
        retryable: RETRYABLE_HTTP_STATUSES.has(response.status),
        reason: `${provider} HTTP ${response.status}${detail ? ` — ${detail}` : ''}`
      };
    }

    if (stream) {
      if (!response.body) {
        cleanupAll();
        return { ok: false, retryable: false, reason: `${provider} không trả về stream` };
      }
      streamHandedOff = true;
      return {
        ok: true,
        tier,
        provider,
        stream: response.body,
        cleanup: cleanupAll
      };
    }

    const data = await response.json().catch(() => null);
    cleanupAll();

    const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
    const message = choice && choice.message;
    const hasToolCalls = Boolean(message && Array.isArray(message.tool_calls) && message.tool_calls.length);
    const hasContent = Boolean(message && typeof message.content === 'string' && message.content.length);
    const hasReasoning = Boolean(message && typeof message.reasoning_content === 'string' && message.reasoning_content.length);

    if (!choice || !message || (!hasToolCalls && !hasContent && !hasReasoning)) {
      return { ok: false, retryable: false, reason: `${provider} trả JSON không có nội dung hợp lệ` };
    }
    return { ok: true, tier, provider, data };
  } catch (err) {
    cleanupAll();
    const effective = abortReason || err;
    const clientGone = Boolean(externalSignal && externalSignal.aborted) ||
      (effective && effective.code === 'CLIENT_DISCONNECTED');
    const retryable = !clientGone && !isTimeoutOrAbort(effective);
    return {
      ok: false,
      retryable,
      reason: `${provider} lỗi: ${describeError(effective)}`
    };
  } finally {
    if (!streamHandedOff) {
      cleanupAll();
    }
  }
}

async function callOpenAICompatible(options) {
  const maxRetries = upstreamMaxRetries();
  const retryDelay = upstreamRetryDelayMs();
  let lastResult = null;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (options.signal && options.signal.aborted) {
      return lastResult || { ok: false, reason: `${options.provider} lỗi: Client đã đóng kết nối` };
    }
    // Kick lazy global dispatcher initialization before first attempt so custom Agent is available
    if (attempt === 0 && noKeepAliveDispatcher === undefined && globalThis.fetch === NATIVE_FETCH) {
      resolveNoKeepAliveDispatcher();
    }
    const result = await callOpenAICompatibleOnce(options);
    if (result.ok) {
      return result;
    }
    lastResult = result;
    if (!result.retryable || attempt >= maxRetries || (options.signal && options.signal.aborted)) {
      break;
    }
    await sleep(retryDelay * (attempt + 1), options.signal);
  }

  if (lastResult) {
    const { retryable, ...clean } = lastResult;
    return clean;
  }
  return { ok: false, reason: `${options.provider} lỗi không xác định` };
}

async function tryGroq(options) {
  const apiKey = env('GROQ_API_KEY', '');
  if (!apiKey) {
    return { ok: false, skipped: true, reason: 'Chưa cấu hình GROQ_API_KEY' };
  }
  return callOpenAICompatible({
    base: groqApiBase(),
    apiKey,
    tier: options.tier || 2,
    provider: 'groq-free',
    payload: options.payload,
    stream: options.stream,
    signal: options.signal
  });
}

async function tryMetaModelApi(options) {
  const apiKey = env('MODEL_API_KEY', '');
  if (!apiKey) {
    return { ok: false, skipped: true, reason: 'Chưa cấu hình MODEL_API_KEY' };
  }
  const guardReason = checkPaidCostGuard();
  if (guardReason) {
    return { ok: false, skipped: true, reason: guardReason };
  }
  const result = await callOpenAICompatible({
    base: metaApiBase(),
    apiKey,
    tier: options.tier || 3,
    provider: 'meta-model-api',
    payload: options.payload,
    stream: options.stream,
    signal: options.signal
  });
  if (!result.ok && result.status === 402) {
    paidGuardState.blockedUntil = Date.now() + paidCooldownMs();
    paidGuardState.blockReason = 'HTTP 402 billing/quota';
  }
  return result;
}

module.exports = {
  buildPayload,
  isReasoningModel,
  recordPaidTokens,
  resetPaidCostGuard,
  resolveGroqModel,
  resolveMuseModel,
  tryGroq,
  tryMetaModelApi,
  tryMuseGateway
};
