// API Handler: OpenAI Compatible /v1/chat/completions (Stream & Non-Stream)
// Router with a 3-tier upstream fallback (Muse session relay -> Meta Model API -> free provider).
// There is no canned/guest answer: when every tier fails the request fails with the per-tier reasons.
const crypto = require('crypto');
const {
  buildPayload,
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
// ⚡ 3. ATTENTION CONTEXT PRUNING (O(T^2) Protection)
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
  const slicedTurns = nonSystemMessages.slice(-budget);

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

async function pipeUpstream(stream, res) {
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
  } catch (err) {
    try {
      res.write(`data: ${JSON.stringify({
        error: { message: `Upstream stream bị ngắt: ${err.message}`, type: 'upstream_error' }
      })}\n\n`);
      res.write('data: [DONE]\n\n');
    } catch (_) {
      // client already gone
    }
  } finally {
    try { res.end(); } catch (_) { /* already ended */ }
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

  // 4. Tier chain. A tier only runs when the previous one failed or was skipped.
  const tiers = [
    {
      tier: 1,
      provider: 'muse-gateway',
      run: () => wantsTools
        // The session gateway only returns { text }, so it cannot carry tool_calls.
        ? Promise.resolve({ ok: false, skipped: true, reason: 'Muse Gateway không có hợp đồng tool_calls; request có tools đi thẳng tầng 2' })
        : tryMuseGateway({
          account,
          messages: prunedMessages,
          model: requestedModel,
          temperature: finalTemperature,
          top_p: finalTopP
        })
    },
    {
      tier: 2,
      provider: 'meta-model-api',
      run: () => tryMetaModelApi({ payload: metaPayload, stream })
    },
    {
      tier: 3,
      provider: 'groq-free',
      run: () => tryGroq({ payload: groqPayload, stream })
    }
  ];

  const attempts = [];
  let winner = null;

  for (const tier of tiers) {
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

  if (!winner) {
    const configured = attempts.some(attempt => !attempt.skipped);
    // The reasons each tier failed must reach journalctl; without this the
    // service looks healthy while every request 502s. Never log keys, cookies,
    // Authorization headers or user message content — attempts carry only
    // provider, HTTP status/skip flag and a short sanitised reason.
    console.error('[chat/completions] tất cả upstream đều thất bại', JSON.stringify({
      code: configured ? 'ALL_UPSTREAMS_FAILED' : 'NO_UPSTREAM_CONFIGURED',
      model: requestedModel,
      attempts
    }));
    return res.status(configured ? 502 : 503).json({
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

  const completionId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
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
      // The gateway answers with one JSON payload, so there is nothing to stream from it.
      res.write(sseChunk(completionId, requestedModel, { role: 'assistant', content: winner.text }));
      res.write(sseChunk(completionId, requestedModel, {}, 'stop'));
      res.write('data: [DONE]\n\n');
      res.end();
      recordUsage(account, estimateBpeTokens(winner.text));
      return;
    }

    return pipeUpstream(winner.stream, res);
  }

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
};
