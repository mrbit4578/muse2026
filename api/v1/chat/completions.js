// API Handler: OpenAI Compatible /v1/chat/completions (Stream & Non-Stream)
// Router with a 3-tier Free-First fallback:
//   Tier 1: Muse session relay (FREE, text-only)
//   Tier 2: Free OpenAI-compatible provider such as Groq (FREE, supports tool_calls)
//   Tier 3: Meta Model API (PAID fallback with cost guard & 402 circuit breaker).
// There is no canned/guest answer: when every tier fails the request fails with the per-tier reasons.
const crypto = require('crypto');
const {
  buildPayload,
  recordPaidTokens,
  resolveGroqModel,
  resolveMuseModel,
  tryGroq,
  tryMetaModelApi,
  tryMuseGateway
} = require('../../lib/upstreams');
const { hydrate, persistQuietly } = require('../../lib/account-store');

// Restore durable accounts on boot (the same pool /api/accounts reads and writes).
hydrate();

// ----------------------------------------------------
// 🧠 1. BPE SUBWORD TOKEN ESTIMATION (Vietnamese & Code)
// ----------------------------------------------------
function estimateBpeTokens(text) {
  if (!text || typeof text !== 'string') return 0;

  // Vietnamese diacritic marks trigger UTF-8 byte fragmentation & subword splits in BPE
  const vietnameseAccents = (text.match(/[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđĐ]/gi) || []).length;
  // Code syntax symbols (brackets, operators, punctuation, newlines)
  const syntaxSymbols = (text.match(/[{}\[\]();:<>=!&|+\-*\/\\~^%$#@`"'.,\n]/g) || []).length;
  // Whitespace words
  const words = text.trim().split(/\s+/).filter(Boolean);

  let tokens = 0;
  if (vietnameseAccents > 0) {
    tokens = Math.ceil(words.length * 1.45) + Math.ceil(vietnameseAccents * 0.45) + Math.ceil(syntaxSymbols * 0.5);
  } else {
    tokens = Math.ceil(words.length * 1.25) + Math.ceil(syntaxSymbols * 0.4);
  }

  // Minimum floor based on UTF-8 byte density
  const byteLen = Buffer.byteLength(text, 'utf8');
  const byteFloor = Math.ceil(byteLen / 3.4);
  return Math.max(1, Math.max(tokens, byteFloor));
}

function estimateChatTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  let total = 3; // Assistant priming token overhead (<|im_start|>assistant\n)
  for (const msg of messages) {
    total += 4; // Per-message framing overhead (<|im_start|>role\n ... <|im_end|>\n)
    total += estimateBpeTokens(msg.content || '');
    if (msg.name) total += estimateBpeTokens(msg.name);
  }
  return total;
}

// ----------------------------------------------------
// 🎯 2. STANFORD CS229 DECODING STRATEGY & PERSONAS
// ----------------------------------------------------
const PERSONA_CONFIGS = {
  'muse-coder': {
    name: 'Senior Software Architect & Code Optimizer',
    defaultPreset: 'deterministic',
    temperature: 0.1,
    top_p: 0.1,
    contextLimit: 32768,
    systemPrompt: 'Bạn là Senior Software Architect & Code Optimizer. Luôn viết mã nguồn tối ưu chuẩn Clean Architecture, phân tích độ phức tạp Big-O, và triệt tiêu hoàn toàn ảo giác kỹ thuật.'
  },
  'muse-analyst': {
    name: 'Senior Quantitative Data Analyst',
    defaultPreset: 'deterministic',
    temperature: 0.2,
    top_p: 0.2,
    contextLimit: 32768,
    systemPrompt: 'Bạn là Senior Quantitative Data Analyst. Phân tích logic có cấu trúc, chuẩn xác từng số liệu, schema JSON hoàn chỉnh và suy luận từng bước (Chain-of-Thought).'
  },
  'muse-assistant': {
    name: 'Universal AI Executive Assistant',
    defaultPreset: 'balanced',
    temperature: 0.7,
    top_p: 0.9,
    contextLimit: 16384,
    systemPrompt: 'Bạn là Universal AI Executive Assistant. Hỗ trợ đa tác vụ, phản hồi lịch thiệp, dễ hiểu và giải quyết vấn đề hiệu quả.'
  },
  'muse-creative': {
    name: 'Master Creative Director & Screenwriter',
    defaultPreset: 'creative',
    temperature: 1.1,
    top_p: 0.95,
    contextLimit: 16384,
    systemPrompt: 'Bạn là Master Creative Director & Screenwriter. Hãy sáng tạo cốt truyện đầy kịch tính, nghệ thuật mô tả giàu hình tượng và các nút thắt (plot-twist) bất ngờ cho phim Drama.'
  },
  'muse-researcher': {
    name: 'Principal Research Scientist',
    defaultPreset: 'deterministic',
    temperature: 0.3,
    top_p: 0.4,
    contextLimit: 32768,
    systemPrompt: 'Bạn là Principal Research Scientist. Tiến hành khảo sát học thuật sâu rộng, trích dẫn tài liệu tin cậy và lập luận khoa học chặt chẽ.'
  }
};

const DECODING_PRESETS = {
  deterministic: { temperature: 0.1, top_p: 0.1, description: 'Chính xác cao (Code / Schema / Trích xuất)' },
  balanced: { temperature: 0.7, top_p: 0.9, description: 'Cân bằng tự nhiên (Hội thoại / Hỏi đáp)' },
  creative: { temperature: 1.1, top_p: 0.95, description: 'Sáng tạo cao (Brainstorm / Drama / Thơ văn)' }
};

// ----------------------------------------------------
// ⚡ 3. ATTENTION CONTEXT PRUNING (O(T^2) Protection, Tool-Call Safe)
// ----------------------------------------------------
function pruneContextWindow(messages, maxTurns = 20) {
  if (!Array.isArray(messages) || messages.length <= maxTurns) {
    return messages;
  }
  // Retain system messages at the root
  const systemMessages = messages.filter(m => m.role === 'system');
  const nonSystemMessages = messages.filter(m => m.role !== 'system');

  // Retain the most recent (maxTurns - systemMessages.length) turns
  const budget = Math.max(4, maxTurns - systemMessages.length);
  let cutIndex = Math.max(0, nonSystemMessages.length - budget);

  // Never start the slice on orphaned `role: "tool"` messages whose parent
  // `assistant` (tool_calls) message was pruned away (causes HTTP 400 upstream).
  while (cutIndex < nonSystemMessages.length && nonSystemMessages[cutIndex] && nonSystemMessages[cutIndex].role === 'tool') {
    cutIndex += 1;
  }

  // OpenAI / Meta Model API require the first non-system turn to be `user`.
  // In long single-prompt agent loops (1 user + many assistant/tool pairs),
  // preserve the nearest preceding `user` anchor turn while staying within budget.
  let anchorUser = null;
  if (cutIndex < nonSystemMessages.length && nonSystemMessages[cutIndex] && nonSystemMessages[cutIndex].role !== 'user') {
    for (let i = cutIndex - 1; i >= 0; i -= 1) {
      if (nonSystemMessages[i] && nonSystemMessages[i].role === 'user') {
        anchorUser = nonSystemMessages[i];
        break;
      }
    }
    if (anchorUser && (nonSystemMessages.length - cutIndex) >= budget) {
      cutIndex += 1;
      while (cutIndex < nonSystemMessages.length && nonSystemMessages[cutIndex] && nonSystemMessages[cutIndex].role === 'tool') {
        cutIndex += 1;
      }
    }
  }

  const slicedTurns = nonSystemMessages.slice(cutIndex);
  if (anchorUser) {
    return [...systemMessages, anchorUser, ...slicedTurns];
  }
  return [...systemMessages, ...slicedTurns];
}

// ----------------------------------------------------
// 🔐 4. STRICT API KEY AUTH (no guest mode)
// ----------------------------------------------------
function extractApiKey(req) {
  const authHeader = req.headers.authorization || '';
  return (
    authHeader.replace(/^Bearer\s+/i, '').trim() ||
    req.headers['x-muse-token'] ||
    req.headers['x-api-key'] ||
    (req.query && req.query.apiKey) ||
    ''
  );
}

function envRouterKeys() {
  return String(process.env.MUSE_ROUTER_API_KEYS || '')
    .split(/[,\s]+/)
    .map(key => key.trim())
    .filter(Boolean);
}

function keysMatch(presented, configured) {
  const a = crypto.createHash('sha256').update(String(presented)).digest();
  const b = crypto.createHash('sha256').update(String(configured)).digest();
  return crypto.timingSafeEqual(a, b);
}

function resolveAccount(req) {
  const key = extractApiKey(req);
  if (!key) return { error: 'MISSING_API_KEY' };

  const pooled = global.__MUSE_ACCOUNTS.get(key);
  if (pooled && pooled.apiKey === key) {
    return { account: pooled, key };
  }

  // Cold starts wipe the in-memory pool. A key listed in MUSE_ROUTER_API_KEYS still
  // authenticates and uses tier 2/3 (there are no cookies for tier 1).
  for (const configured of envRouterKeys()) {
    if (keysMatch(key, configured)) {
      return {
        account: {
          id: 'acc_env_router',
          email: process.env.MUSE_ROUTER_ACCOUNT_EMAIL || 'router-env',
          apiKey: key,
          cookies: {},
          cookieString: '',
          plan: 'Router environment key',
          quota: null,
          liveVerified: false,
          connected: true,
          source: 'env'
        },
        key
      };
    }
  }

  return { error: 'INVALID_API_KEY' };
}

function rejectUnauthorized(res, code) {
  res.setHeader('WWW-Authenticate', 'Bearer');
  return res.status(401).json({
    error: {
      message: code === 'MISSING_API_KEY'
        ? 'Thiếu API key. Gửi header Authorization: Bearer sk-muse-...'
        : 'API key không khớp tài khoản Muse nào đang hoạt động.',
      type: 'invalid_request_error',
      code,
      param: null
    }
  });
}

// ----------------------------------------------------
// 📡 5. STREAM / RESPONSE HELPERS
// ----------------------------------------------------
function sseChunk(id, model, delta, finishReason = null) {
  return `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }]
  })}\n\n`;
}

function usageFrom(upstreamUsage, promptTokens, completionText) {
  if (upstreamUsage && Number.isFinite(upstreamUsage.prompt_tokens) && Number.isFinite(upstreamUsage.completion_tokens)) {
    return {
      prompt_tokens: upstreamUsage.prompt_tokens,
      completion_tokens: upstreamUsage.completion_tokens,
      total_tokens: Number.isFinite(upstreamUsage.total_tokens)
        ? upstreamUsage.total_tokens
        : upstreamUsage.prompt_tokens + upstreamUsage.completion_tokens
    };
  }
  const completionTokens = estimateBpeTokens(completionText || '');
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens
  };
}

function recordUsage(account, completionTokens) {
  if (!account || account.source === 'env') return;
  if (account.quota && Number.isFinite(account.quota.remaining)) {
    account.quota.used = (account.quota.used || 0) + completionTokens;
    account.quota.remaining = Math.max(0, account.quota.remaining - completionTokens);
  }
  account.lastActive = new Date().toISOString();
  persistQuietly();
}

function streamIdleTimeoutMs() {
  const raw = Number(process.env.MUSE_STREAM_IDLE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 60000;
}

function redactSecrets(input) {
  let text = String(input || '');
  for (const envName of ['MODEL_API_KEY', 'GROQ_API_KEY', 'MUSE_ROUTER_API_KEYS']) {
    const val = process.env[envName];
    if (!val) continue;
    for (const part of String(val).split(/[,\s]+/).map(s => s.trim()).filter(s => s.length >= 6)) {
      text = text.split(part).join('<redacted>');
    }
  }
  return text
    .replace(/sk-muse-[A-Za-z0-9_-]+/gi, 'sk-muse-<redacted>')
    .replace(/\b(?:LLM|gsk)_[A-Za-z0-9_-]+/g, '<redacted>')
    .replace(/Bearer\s+[^\s",;}]+/gi, 'Bearer <redacted>')
    .replace(/((?:hatch_[a-z_]+|access_token|refresh_token|token|cookie|api[_-]?key)"?\s*[:=]\s*"?)[^\s",;}]+/gi, '$1<redacted>');
}

function formatAttemptsForLog(attempts) {
  if (!Array.isArray(attempts) || !attempts.length) return 'none';
  return attempts
    .map(a => `T${a.tier}:${a.provider}[${a.skipped ? 'skip' : (a.status || 'err')}]=${redactSecrets(a.reason)}`)
    .join(' | ');
}

function attachClientAbort(req, res) {
  const controller = new AbortController();
  const trigger = () => {
    if (!controller.signal.aborted) {
      controller.abort(new Error('Client đã đóng kết nối'));
    }
  };
  const onReqAborted = () => trigger();
  const onResClose = () => {
    if (!res.writableEnded) trigger();
  };
  if (req && typeof req.on === 'function') req.on('aborted', onReqAborted);
  if (res && typeof res.on === 'function') res.on('close', onResClose);

  const detach = () => {
    if (req && typeof req.off === 'function') req.off('aborted', onReqAborted);
    else if (req && typeof req.removeListener === 'function') req.removeListener('aborted', onReqAborted);
    if (res && typeof res.off === 'function') res.off('close', onResClose);
    else if (res && typeof res.removeListener === 'function') res.removeListener('close', onResClose);
  };
  return { signal: controller.signal, detach };
}

function readNextChunk(reader, idleMs, abortSignal) {
  return new Promise((resolve, reject) => {
    if (abortSignal && abortSignal.aborted) {
      const err = new Error('Client đã đóng kết nối');
      err.code = 'CLIENT_DISCONNECTED';
      return reject(err);
    }
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
      fn(val);
    };
    const onAbort = () => {
      const err = new Error('Client đã đóng kết nối');
      err.code = 'CLIENT_DISCONNECTED';
      finish(reject, err);
    };
    const timer = setTimeout(() => {
      const err = new Error(`quá thời gian chờ chunk SSE (${idleMs}ms)`);
      err.code = 'STREAM_IDLE_TIMEOUT';
      finish(reject, err);
    }, idleMs);
    if (typeof timer.unref === 'function') timer.unref();
    if (abortSignal) abortSignal.addEventListener('abort', onAbort, { once: true });

    reader.read().then(
      chunk => finish(resolve, chunk),
      err => finish(reject, err)
    );
  });
}

async function pipeUpstream(stream, res, options = {}) {
  const { signal, cleanup, requestId = '-', model = '-', provider = 'upstream' } = options;
  const idleMs = streamIdleTimeoutMs();
  const reader = stream.getReader();
  try {
    while (true) {
      if ((signal && signal.aborted) || res.destroyed || res.writableEnded) {
        break;
      }
      const { done, value } = await readNextChunk(reader, idleMs, signal);
      if (done) break;
      if ((signal && signal.aborted) || res.destroyed || res.writableEnded) {
        break;
      }
      res.write(Buffer.from(value));
    }
  } catch (err) {
    const clientGone = (err && err.code === 'CLIENT_DISCONNECTED') ||
      (signal && signal.aborted) ||
      Boolean(res.destroyed);
    if (!clientGone) {
      console.warn(`[chat-router] req=${requestId} model=${model} provider=${provider} stream interrupted: ${redactSecrets(err.message)}`);
      try {
        res.write(`data: ${JSON.stringify({
          error: { message: `Upstream stream bị ngắt: ${redactSecrets(err.message)}`, type: 'upstream_error' }
        })}\n\n`);
        res.write('data: [DONE]\n\n');
      } catch (_) {
        // client already gone
      }
    }
  } finally {
    try { await reader.cancel(); } catch (_) { /* already closed */ }
    try { reader.releaseLock(); } catch (_) { /* ignore */ }
    if (typeof cleanup === 'function') {
      try { cleanup(); } catch (_) { /* ignore */ }
    }
    try {
      if (!res.writableEnded) res.end();
    } catch (_) { /* already ended */ }
  }
}

function toolCallsText(message) {
  if (!message || !Array.isArray(message.tool_calls)) return '';
  return message.tool_calls
    .map(call => `${call.function?.name || ''} ${call.function?.arguments || ''}`)
    .join(' ');
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-muse-token, x-account-id');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({
      error: { message: 'Method not allowed, use POST', type: 'invalid_request_error' }
    });
  }

  // 1. Auth: every request needs a key that belongs to a real account.
  const auth = resolveAccount(req);
  if (auth.error) {
    return rejectUnauthorized(res, auth.error);
  }
  const account = auth.account;

  // 2. Validate the OpenAI request body.
  const body = req.body || {};
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({
      error: { message: 'Tham số `messages` là bắt buộc và phải là một mảng.', type: 'invalid_request_error' }
    });
  }
  if (body.tools !== undefined && !Array.isArray(body.tools)) {
    return res.status(400).json({
      error: { message: 'Tham số `tools` phải là một mảng theo chuẩn OpenAI.', type: 'invalid_request_error' }
    });
  }

  const requestedModel = body.model || 'muse-spark-1.1';
  const wantsTools = Array.isArray(body.tools) && body.tools.length > 0;
  const stream = body.stream === true;

  // 3. Persona / decoding preset (system prompt only; the answer always comes from upstream).
  const persona = PERSONA_CONFIGS[requestedModel] || null;
  const presetConfig = DECODING_PRESETS[body.preset] || null;
  let finalTemperature = typeof body.temperature === 'number'
    ? body.temperature
    : (presetConfig ? presetConfig.temperature : (persona ? persona.temperature : 0.7));
  let finalTopP = typeof body.top_p === 'number'
    ? body.top_p
    : (presetConfig ? presetConfig.top_p : (persona ? persona.top_p : 0.9));

  let workingMessages = messages;
  if (persona && !messages.some(m => m.role === 'system')) {
    workingMessages = [{ role: 'system', content: persona.systemPrompt }, ...messages];
  }
  const prunedMessages = pruneContextWindow(workingMessages, 20);

  const upstreamModel = resolveMuseModel(requestedModel);
  const baseInput = {
    ...body,
    messages: prunedMessages,
    temperature: finalTemperature,
    top_p: finalTopP
  };
  const metaPayload = buildPayload(baseInput, { model: upstreamModel, stream });
  const groqPayload = buildPayload({ ...baseInput, model: resolveGroqModel() }, { model: resolveGroqModel(), stream });

  const requestStartedAt = Date.now();
  const completionId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
  const clientConn = attachClientAbort(req, res);

  // 4. Free-first tier chain. A tier only runs when the previous one failed or was skipped.
  const tiers = [
    {
      tier: 1,
      provider: 'muse-gateway',
      run: () => wantsTools
        // The session gateway only returns { text }, so it cannot carry tool_calls.
        ? Promise.resolve({ ok: false, skipped: true, reason: 'Muse Gateway không có hợp đồng tool_calls; request có tools đi thẳng tầng free tiếp theo' })
        : tryMuseGateway({
          account,
          messages: prunedMessages,
          model: requestedModel,
          temperature: finalTemperature,
          top_p: finalTopP,
          signal: clientConn.signal
        })
    },
    {
      tier: 2,
      provider: 'groq-free',
      run: () => tryGroq({ tier: 2, payload: groqPayload, stream, signal: clientConn.signal })
    },
    {
      tier: 3,
      provider: 'meta-model-api',
      run: () => tryMetaModelApi({ tier: 3, payload: metaPayload, stream, signal: clientConn.signal })
    }
  ];

  const attempts = [];
  let winner = null;

  try {
    for (const tier of tiers) {
      if (clientConn.signal.aborted) {
        attempts.push({
          tier: tier.tier,
          provider: tier.provider,
          status: null,
          skipped: true,
          reason: 'Client đã đóng kết nối trước khi gọi tầng này'
        });
        break;
      }

      let result;
      try {
        result = await tier.run();
      } catch (err) {
        result = { ok: false, reason: `${tier.provider} lỗi: ${err.message}` };
      }

      if (result.ok) {
        winner = { ...result, tier: tier.tier, provider: tier.provider };
        break;
      }
      attempts.push({
        tier: tier.tier,
        provider: tier.provider,
        status: result.status || null,
        skipped: Boolean(result.skipped),
        reason: result.reason || 'không rõ lý do'
      });
    }

    const elapsedMs = Date.now() - requestStartedAt;

    if (!winner) {
      clientConn.detach();
      const configured = attempts.some(attempt => !attempt.skipped);
      const httpStatus = configured ? 502 : 503;
      console.error(
        `[chat-router] FAIL status=${httpStatus} id=${completionId} model=${requestedModel} tools=${wantsTools} stream=${stream} duration=${elapsedMs}ms attempts=[${formatAttemptsForLog(attempts)}]`
      );
      if (res.writableEnded || res.destroyed) return;
      return res.status(httpStatus).json({
        error: {
          message: configured
            ? 'Tất cả upstream đều thất bại; router không tạo câu trả lời thay cho model.'
            : 'Router chưa được cấu hình upstream nào. Điền MODEL_API_KEY hoặc kết nối phiên Muse.',
          type: 'upstream_error',
          code: configured ? 'ALL_UPSTREAMS_FAILED' : 'NO_UPSTREAM_CONFIGURED',
          attempts
        }
      });
    }

    if (attempts.some(attempt => !attempt.skipped)) {
      console.warn(
        `[chat-router] FALLBACK winner=T${winner.tier}:${winner.provider} id=${completionId} model=${requestedModel} tools=${wantsTools} stream=${stream} duration=${elapsedMs}ms prior=[${formatAttemptsForLog(attempts)}]`
      );
    }

    const promptTokens = estimateChatTokens(prunedMessages);
    const routerMeta = { tier: winner.tier, provider: winner.provider, attempts };

    res.setHeader('X-Muse-Router-Tier', String(winner.tier));
    res.setHeader('X-Muse-Router-Provider', winner.provider);

    // 5a. Streaming: real SSE passthrough for tiers 2/3, single honest chunk for tier 1.
    if (stream) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');

      if (winner.tier === 1) {
        clientConn.detach();
        // The gateway answers with one JSON payload, so there is nothing to stream from it.
        res.write(sseChunk(completionId, requestedModel, { role: 'assistant', content: winner.text }));
        res.write(sseChunk(completionId, requestedModel, {}, 'stop'));
        res.write('data: [DONE]\n\n');
        res.end();
        recordUsage(account, estimateBpeTokens(winner.text));
        return;
      }

      if (winner.provider === 'meta-model-api') {
        recordPaidTokens(promptTokens);
      }

      try {
        return await pipeUpstream(winner.stream, res, {
          signal: clientConn.signal,
          cleanup: winner.cleanup,
          requestId: completionId,
          model: requestedModel,
          provider: winner.provider
        });
      } finally {
        clientConn.detach();
      }
    }

    clientConn.detach();

  // 5b. Non-streaming JSON.
  let message;
  let finishReason;
  let usage;

  if (winner.tier === 1) {
    message = { role: 'assistant', content: winner.text };
    finishReason = 'stop';
    usage = usageFrom(null, promptTokens, winner.text);
  } else {
    const choice = winner.data.choices[0];
    const upstreamMessage = choice.message;
    const toolCalls = Array.isArray(upstreamMessage.tool_calls) ? upstreamMessage.tool_calls : undefined;

    message = { role: 'assistant', content: typeof upstreamMessage.content === 'string' ? upstreamMessage.content : null };
    if (toolCalls) message.tool_calls = toolCalls;
    if (typeof upstreamMessage.reasoning_content === 'string') message.reasoning_content = upstreamMessage.reasoning_content;

    finishReason = choice.finish_reason || (toolCalls ? 'tool_calls' : 'stop');
    usage = usageFrom(winner.data.usage, promptTokens, `${message.content || ''} ${toolCallsText(upstreamMessage)}`);
  }

  recordUsage(account, usage.completion_tokens);
  if (winner.provider === 'meta-model-api') {
    recordPaidTokens(usage.total_tokens);
  }

    return res.status(200).json({
      id: completionId,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: requestedModel,
      choices: [{ index: 0, message, finish_reason: finishReason }],
      usage,
      router: routerMeta,
      cs229_metadata: {
        temperature: finalTemperature,
        top_p: finalTopP,
        preset: body.preset || (persona ? persona.defaultPreset : 'custom'),
        persona: persona ? persona.name : 'Foundation Model',
        context_pruned: workingMessages.length !== prunedMessages.length
      }
    });
  } finally {
    clientConn.detach();
  }
};
