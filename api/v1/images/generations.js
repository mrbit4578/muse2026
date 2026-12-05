// API Handler: OpenAI Compatible /v1/images/generations
const { normalizePrompt, DEFAULT_MAX_LENGTH } = require('../../lib/prompt-text');

const PROVIDER_ENDPOINT = 'https://image.pollinations.ai/prompt/';
const MIN_REAL_IMAGE_BYTES = 6000;
const SUPPORTED_STYLES = {
  photo: 'photorealistic, highly detailed, 8k resolution, cinematic lighting, masterpiece photography',
  cinematic: 'cinematic still, 35mm anamorphic lens, dramatic lighting, film grain',
  illustration: 'digital illustration, clean lines, vibrant colors'
};

const VIETNAMESE_CHARS = /[àáảãạăằắẳẵặâầấẩẫậđèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ]/i;
const VIETNAMESE_WORDS = /\b(con|hình|ảnh|tạo|đang|một|của|và|với|trên|dưới|trong|người|phụ nữ|đàn ông|cô gái|chàng trai)\b/i;
const TRANSLATION_CACHE = new Map();
const TRANSLATION_TIMEOUT_MS = 6000;

function looksVietnamese(text) {
  return VIETNAMESE_CHARS.test(text) || VIETNAMESE_WORDS.test(text);
}

function cleanTranslation(value) {
  return String(value || '')
    .replace(/^["'`\s]+|["'`\s]+$/g, '')
    .replace(/^(english|translation)\s*:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
}

// The image model reads English far better than Vietnamese: with the intact
// Vietnamese prompt it still drew a portrait. Translation is best-effort; if the
// text service fails the original prompt is sent untouched.
async function translateToEnglish(text) {
  if (TRANSLATION_CACHE.has(text)) return TRANSLATION_CACHE.get(text);

  const instruction = `Translate this Vietnamese image prompt to English. Reply with the English prompt only, no quotes, no explanation: ${text}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TRANSLATION_TIMEOUT_MS);

  try {
    const response = await fetch(`https://text.pollinations.ai/${encodeURIComponent(instruction)}?model=openai`, {
      signal: controller.signal,
      headers: { Accept: 'text/plain' }
    });
    if (!response.ok) return null;
    const english = cleanTranslation(await response.text());
    if (!english || looksVietnamese(english)) return null;
    if (TRANSLATION_CACHE.size > 100) TRANSLATION_CACHE.clear();
    TRANSLATION_CACHE.set(text, english);
    return english;
  } catch (error) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function parseSize(size) {
  const match = /^(\d{3,4})x(\d{3,4})$/.exec(String(size || ''));
  if (!match) return { width: 1024, height: 1024 };
  const width = Math.min(Math.max(Number(match[1]), 256), 1536);
  const height = Math.min(Math.max(Number(match[2]), 256), 1536);
  return { width, height };
}

function buildImageUrl(prompt, { width = 1024, height = 1024, seed, style } = {}) {
  const normalized = normalizePrompt(prompt);
  if (!normalized) throw new Error('EMPTY_PROMPT');

  // The style suffix is opt-in. Appending "photorealistic ... masterpiece
  // photography" to every prompt biased even "con mèo bắt chuột" to portraits.
  const suffix = style && SUPPORTED_STYLES[style] ? SUPPORTED_STYLES[style] : '';
  const fullPrompt = suffix ? `${normalized}, ${suffix}` : normalized;

  const params = new URLSearchParams({
    width: String(width),
    height: String(height),
    nologo: 'true',
    seed: String(seed ?? Math.floor(Math.random() * 1000000))
  });

  return `${PROVIDER_ENDPOINT}${encodeURIComponent(fullPrompt)}?${params.toString()}`;
}

async function probeImage(url, { timeoutMs = 30000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'image/jpeg, image/png, image/webp, image/*' }
    });
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    const retryAfter = Number(response.headers.get('retry-after')) || null;

    if (!response.ok) {
      let detail = null;
      if (contentType.includes('json')) {
        detail = await response.json().catch(() => null);
      }
      return {
        ok: false,
        reason: 'busy',
        status: response.status,
        retryAfter,
        providerMessage: detail && detail.error && detail.error.message ? detail.error.message : null
      };
    }

    if (!contentType.startsWith('image/')) {
      return { ok: false, reason: 'not_image', status: response.status, retryAfter, contentType };
    }

    const body = Buffer.from(await response.arrayBuffer());
    if (body.length < MIN_REAL_IMAGE_BYTES) {
      // Providers answer "busy" with a small placeholder picture and HTTP 200.
      return { ok: false, reason: 'placeholder', status: response.status, retryAfter, bytes: body.length };
    }

    return { ok: true, status: response.status, contentType, bytes: body.length, buffer: body };
  } catch (error) {
    return {
      ok: false,
      reason: error && error.name === 'AbortError' ? 'timeout' : 'network',
      retryAfter: null,
      providerMessage: error ? error.message : null
    };
  } finally {
    clearTimeout(timer);
  }
}

function providerErrorBody(failure) {
  const wait = failure.retryAfter || 30;
  if (failure.reason === 'timeout' || failure.reason === 'network') {
    return {
      message: 'Dịch vụ tạo ảnh không phản hồi. Vui lòng thử lại sau ít phút.',
      code: 'IMAGE_PROVIDER_UNAVAILABLE',
      retryAfter: wait
    };
  }
  if (failure.reason === 'not_image') {
    return {
      message: 'Dịch vụ tạo ảnh trả về dữ liệu không phải ảnh. Vui lòng thử lại sau.',
      code: 'IMAGE_PROVIDER_INVALID_RESPONSE',
      retryAfter: wait
    };
  }
  return {
    message: `Dịch vụ tạo ảnh đang bận, vui lòng thử lại sau ${wait} giây.`,
    code: 'IMAGE_PROVIDER_BUSY',
    retryAfter: wait
  };
}

async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-muse-token');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({
      error: { message: 'Method not allowed, use POST', type: 'invalid_request_error' }
    });
  }

  const { prompt, n = 1, size = '1024x1024', style } = req.body || {};

  if (!prompt || typeof prompt !== 'string') {
    return res.status(400).json({
      error: { message: 'Tham số `prompt` là bắt buộc.', type: 'invalid_request_error' }
    });
  }

  const normalizedPrompt = normalizePrompt(prompt);
  if (!normalizedPrompt) {
    return res.status(400).json({
      error: { message: 'Tham số `prompt` không được để trống.', type: 'invalid_request_error' }
    });
  }
  if (normalizedPrompt.length >= DEFAULT_MAX_LENGTH) {
    return res.status(400).json({
      error: { message: `Tham số \`prompt\` quá dài (tối đa ${DEFAULT_MAX_LENGTH} ký tự).`, type: 'invalid_request_error' }
    });
  }

  const { width, height } = parseSize(size);
  const count = Math.min(Math.max(Number(n) || 1, 1), 4);
  const seed = Math.floor(Math.random() * 1000000);

  let imagePrompt = normalizedPrompt;
  let translated = false;
  let translationWarning = null;

  if (looksVietnamese(normalizedPrompt)) {
    const english = await translateToEnglish(normalizedPrompt);
    if (english) {
      imagePrompt = english;
      translated = true;
    } else {
      translationWarning = 'Không dịch được prompt sang tiếng Anh (dịch vụ dịch không phản hồi). Model ảnh có thể hiểu sai nội dung tiếng Việt.';
    }
  }

  const urls = [];
  for (let i = 0; i < count; i++) {
    urls.push(buildImageUrl(imagePrompt, { width, height, seed: seed + i, style }));
  }

  const probes = await Promise.all(urls.map(url => probeImage(url)));
  const failure = probes.find(result => !result.ok);

  if (failure) {
    const { message, code, retryAfter } = providerErrorBody(failure);
    res.setHeader('Retry-After', String(retryAfter));
    return res.status(503).json({
      error: { message, type: 'image_provider_busy', code },
      retry_after: retryAfter
    });
  }

  return res.status(200).json({
    created: Math.floor(Date.now() / 1000),
    data: urls.map(url => ({ url, revised_prompt: imagePrompt })),
    prompt: normalizedPrompt,
    translated,
    translated_prompt: translated ? imagePrompt : null,
    warning: translationWarning,
    style: style && SUPPORTED_STYLES[style] ? style : null
  });
}

module.exports = handler;
module.exports.normalizePrompt = normalizePrompt;
module.exports.buildImageUrl = buildImageUrl;
module.exports.probeImage = probeImage;
module.exports.translateToEnglish = translateToEnglish;
module.exports.looksVietnamese = looksVietnamese;
module.exports.SUPPORTED_STYLES = SUPPORTED_STYLES;
