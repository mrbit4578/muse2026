// Upstream clients for the OpenAI-compatible router behind /v1/chat/completions.
// Tier 1: Muse session relay (cookie) | Tier 2: Meta Model API (MODEL_API_KEY)
// Tier 3: free OpenAI-compatible provider such as Groq (GROQ_API_KEY).
// Only environment variable NAMES are referenced here; never hardcode a key.
'use strict';

const DEFAULT_MUSE_MODEL = 'muse-spark-1.3';
const DEFAULT_GROQ_MODEL = 'llama-3.3-70b-versatile';
// Muse reasoning models reject these parameters with HTTP 400.
const REASONING_UNSUPPORTED = ['stop', 'logit_bias', 'logprobs', 'top_logprobs'];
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

function museGatewayUrl() {
  return env('MUSE_GATEWAY_URL', 'https://gateway.meta.ai/api/v1/chat');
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

function upstreamTimeoutMs() {
  return positiveNumber('MUSE_UPSTREAM_TIMEOUT_MS', 600000);
}

function gatewayTimeoutMs() {
  return positiveNumber('MUSE_GATEWAY_TIMEOUT_MS', 6000);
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

function describeError(err) {
  if (!err) return 'lỗi không rõ';
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'quá thời gian chờ';
  return `${err.name || 'Error'}: ${err.message || String(err)}`;
}

async function readErrorBody(response) {
  try {
    const text = await response.text();
    const compact = String(text || '').replace(/\s+/g, ' ').trim();
    return compact.slice(0, 300);
  } catch (_) {
    return '';
  }
}

function pickGatewayText(data) {
  if (!data) return '';
  if (typeof data.text === 'string' && data.text.trim()) return data.text;
  if (typeof data.message === 'string' && data.message.trim()) return data.message;
  if (data.message && typeof data.message.content === 'string' && data.message.content.trim()) {
    return data.message.content;
  }
  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  if (choice && choice.message && typeof choice.message.content === 'string') {
    return choice.message.content;
  }
  return '';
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

  const cookieString = account.cookieString ||
    Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join('; ');

  try {
    const response = await fetch(museGatewayUrl(), {
      method: 'POST',
      headers: {
        Cookie: cookieString,
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36'
      },
      body: JSON.stringify({
        messages: options.messages,
        model: options.model,
        temperature: options.temperature,
        top_p: options.top_p
      }),
      signal: AbortSignal.timeout(gatewayTimeoutMs())
    });

    if (!response.ok) {
      await readErrorBody(response);
      return { ok: false, status: response.status, reason: `Muse Gateway trả HTTP ${response.status}` };
    }

    const data = await response.json().catch(() => null);
    const text = pickGatewayText(data);
    if (!text) {
      return { ok: false, reason: 'Muse Gateway không trả nội dung text' };
    }
    return { ok: true, tier: 1, provider: 'muse-gateway', text };
  } catch (err) {
    return { ok: false, reason: `Muse Gateway lỗi: ${describeError(err)}` };
  }
}

async function callOpenAICompatible(options) {
  const { base, apiKey, tier, provider, payload, stream } = options;

  try {
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: stream ? 'text/event-stream' : 'application/json'
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(upstreamTimeoutMs())
    });

    if (!response.ok) {
      const detail = await readErrorBody(response);
      return {
        ok: false,
        status: response.status,
        reason: `${provider} HTTP ${response.status}${detail ? ` — ${detail}` : ''}`
      };
    }

    if (stream) {
      if (!response.body) {
        return { ok: false, reason: `${provider} không trả về stream` };
      }
      return { ok: true, tier, provider, stream: response.body };
    }

    const data = await response.json().catch(() => null);
    const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
    const message = choice && choice.message;
    const hasToolCalls = Boolean(message && Array.isArray(message.tool_calls) && message.tool_calls.length);
    const hasContent = Boolean(message && typeof message.content === 'string' && message.content.length);

    if (!choice || !message || (!hasToolCalls && !hasContent)) {
      return { ok: false, reason: `${provider} trả JSON không có nội dung hợp lệ` };
    }
    return { ok: true, tier, provider, data };
  } catch (err) {
    return { ok: false, reason: `${provider} lỗi: ${describeError(err)}` };
  }
}

async function tryMetaModelApi(options) {
  const apiKey = env('MODEL_API_KEY', '');
  if (!apiKey) {
    return { ok: false, skipped: true, reason: 'Chưa cấu hình MODEL_API_KEY' };
  }
  return callOpenAICompatible({
    base: metaApiBase(),
    apiKey,
    tier: 2,
    provider: 'meta-model-api',
    payload: options.payload,
    stream: options.stream
  });
}

async function tryGroq(options) {
  const apiKey = env('GROQ_API_KEY', '');
  if (!apiKey) {
    return { ok: false, skipped: true, reason: 'Chưa cấu hình GROQ_API_KEY' };
  }
  return callOpenAICompatible({
    base: groqApiBase(),
    apiKey,
    tier: 3,
    provider: 'groq-free',
    payload: options.payload,
    stream: options.stream
  });
}

module.exports = {
  buildPayload,
  isReasoningModel,
  resolveGroqModel,
  resolveMuseModel,
  tryGroq,
  tryMetaModelApi,
  tryMuseGateway
};
