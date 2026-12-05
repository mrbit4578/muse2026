// API Handler: cinematic scene image proxy for the Drama studio.
// Validates the provider answer and refuses to stream a busy placeholder as if
// it were a scene picture.
const { probeImage, translateToEnglish } = require('../v1/images/generations');
const { normalizePrompt } = require('../lib/prompt-text');

const PLACEHOLDER_MESSAGE = 'Dịch vụ tạo ảnh đang bận nên chưa có ảnh phân cảnh thật. Video chưa được dựng để tránh đưa ảnh chờ vào phim.';
const NON_ASCII = /[^\u0000-\u007F]/;

// The image model reads English. Vietnamese prompts are translated first; if the
// translation service is busy the original text is sent untouched (never stripped,
// because stripping diacritics is what used to turn the prompt into nonsense).
async function sceneVisualPrompt(description) {
  if (!NON_ASCII.test(description)) return description;
  const english = await translateToEnglish(description);
  return english ? normalizePrompt(english, 600) : description;
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    return res.end();
  }

  const { scene = '1', title = '', prompt = '' } = req.query || {};
  const sceneNum = parseInt(scene, 10) || 1;

  const baseDescription = prompt || title || 'cinematic vietnamese drama scene, emotional drama';
  const cleanDesc = normalizePrompt(baseDescription);
  if (!cleanDesc) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.end(JSON.stringify({ error: { message: 'Thiếu mô tả phân cảnh (prompt).', code: 'MISSING_PROMPT' } }));
  }

  const aiPrompt = `${await sceneVisualPrompt(cleanDesc)}, cinematic film still, photorealistic 8k, award winning cinematography, dramatic lighting, shot on 35mm anamorphic lens`;
  const seed = (sceneNum * 7919 + 101) % 999999;
  const aiUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(aiPrompt)}?width=1280&height=720&nologo=true&seed=${seed}`;

  const result = await probeImage(aiUrl, { timeoutMs: 25000 });

  if (!result.ok) {
    const wait = result.retryAfter || 30;
    res.setHeader('Retry-After', String(wait));
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.statusCode = 503;
    return res.end(JSON.stringify({
      error: {
        message: result.reason === 'timeout' || result.reason === 'network'
          ? 'Dịch vụ tạo ảnh không phản hồi nên chưa có ảnh phân cảnh. Video chưa được dựng.'
          : PLACEHOLDER_MESSAGE,
        code: 'IMAGE_PROVIDER_BUSY',
        reason: result.reason
      },
      retry_after: wait
    }));
  }

  res.setHeader('Content-Type', result.contentType || 'image/jpeg');
  res.statusCode = 200;
  return res.end(result.buffer);
};
