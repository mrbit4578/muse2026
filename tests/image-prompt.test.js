// Checks for /v1/images/generations: prompt integrity and provider-busy handling.
// Run with: node --test tests/image-prompt.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const handler = require('../api/v1/images/generations');
const { normalizePrompt } = require('../api/lib/prompt-text');

const VI_PROMPT = 'hãy tạo hình ảnh con mèo đang bắt chuột';

function fakeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    end() { return this; }
  };
  return res;
}

function imageResponse(bytes) {
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'image/jpeg' : null) },
    arrayBuffer: async () => new Uint8Array(bytes).buffer
  };
}

async function withFetch(impl, fn) {
  const original = global.fetch;
  global.fetch = impl;
  try {
    return await fn();
  } finally {
    global.fetch = original;
  }
}

test('1. Vietnamese diacritics survive normalization', () => {
  assert.equal(normalizePrompt(VI_PROMPT), VI_PROMPT);
  assert.equal(normalizePrompt('  con   mèo\n đang bắt chuột  '), 'con mèo đang bắt chuột');
});

test('2. the provider URL carries the intact prompt and no forced style suffix', () => {
  const url = handler.buildImageUrl(VI_PROMPT, { width: 1024, height: 1024, seed: 42 });
  assert.ok(url.startsWith('https://image.pollinations.ai/prompt/'));
  const decoded = decodeURIComponent(url.split('?')[0]);
  assert.ok(decoded.endsWith(VI_PROMPT), `decoded path was ${decoded}`);
  assert.ok(url.includes('%C3%A3'), 'diacritics must be UTF-8 percent-encoded');
  assert.equal(url.includes('photorealistic'), false);
  assert.equal(url.includes('masterpiece'), false);
});

test('3. style is opt-in and never replaces the prompt', () => {
  const plain = handler.buildImageUrl(VI_PROMPT, { seed: 1 });
  const styled = handler.buildImageUrl(VI_PROMPT, { seed: 1, style: 'photo' });
  assert.ok(!plain.includes('photorealistic'));
  assert.ok(decodeURIComponent(styled).includes(VI_PROMPT + ', photorealistic'));
  assert.equal(handler.buildImageUrl(VI_PROMPT, { seed: 1, style: 'unknown-style' }), plain);
});

test('4. a 402 limit response is classified as busy with its Retry-After', async () => {
  const result = await withFetch(async () => ({
    ok: false,
    status: 402,
    headers: { get: (name) => {
      const key = name.toLowerCase();
      if (key === 'content-type') return 'application/json; charset=utf-8';
      if (key === 'retry-after') return '45';
      return null;
    } },
    json: async () => ({ error: { code: 'FREE_LIMIT', message: 'Too many requests' } })
  }), () => handler.probeImage('https://example.test/image'));

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'busy');
  assert.equal(result.status, 402);
  assert.equal(result.retryAfter, 45);
});

test('5. a small 200 image is treated as the provider placeholder', async () => {
  const result = await withFetch(async () => imageResponse(1200), () => handler.probeImage('https://example.test/small'));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'placeholder');
});

test('6. a normal 200 image passes the probe', async () => {
  const result = await withFetch(async () => imageResponse(40000), () => handler.probeImage('https://example.test/ok'));
  assert.equal(result.ok, true);
  assert.equal(result.bytes, 40000);
});

test('7. a 200 JSON body is rejected as invalid provider output', async () => {
  const result = await withFetch(async () => ({
    ok: true,
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    arrayBuffer: async () => new Uint8Array(10).buffer
  }), () => handler.probeImage('https://example.test/json'));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not_image');
});

test('8. handler returns 503 with a Vietnamese busy message when the provider is limited', async () => {
  await withFetch(async () => ({
    ok: false,
    status: 402,
    headers: { get: (name) => {
      const key = name.toLowerCase();
      if (key === 'content-type') return 'application/json';
      if (key === 'retry-after') return '45';
      return null;
    } },
    json: async () => ({ error: { code: 'FREE_LIMIT' } })
  }), async () => {
    const res = fakeRes();
    await handler({ method: 'POST', body: { prompt: VI_PROMPT, n: 1 }, headers: {} }, res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers['retry-after'], '45');
    assert.match(res.body.error.message, /Dịch vụ tạo ảnh đang bận/);
    assert.equal(res.body.error.code, 'IMAGE_PROVIDER_BUSY');
    assert.equal(res.body.data, undefined);
  });
});

test('9. handler translates Vietnamese and returns a validated image URL', async () => {
  const seen = [];
  await withFetch(async (url) => {
    seen.push(String(url));
    if (String(url).startsWith('https://text.pollinations.ai/')) {
      return { ok: true, status: 200, text: async () => 'Create an image of a cat catching a mouse.' };
    }
    return imageResponse(40000);
  }, async () => {
    const res = fakeRes();
    await handler({ method: 'POST', body: { prompt: VI_PROMPT, n: 1 }, headers: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.prompt, VI_PROMPT);
    assert.equal(res.body.translated, true);
    assert.equal(res.body.translated_prompt, 'Create an image of a cat catching a mouse.');
    assert.equal(res.body.data[0].revised_prompt, 'Create an image of a cat catching a mouse.');
    const decodedUrl = decodeURIComponent(res.body.data[0].url);
    assert.ok(decodedUrl.includes('Create an image of a cat catching a mouse'), decodedUrl);
    assert.equal(decodedUrl.includes('hãy tạo'), false);
    assert.equal(seen.length, 2, 'translation first, then the image probe');
  });
});

test('11. an English prompt skips translation', async () => {
  const seen = [];
  await withFetch(async (url) => {
    seen.push(String(url));
    return imageResponse(40000);
  }, async () => {
    const res = fakeRes();
    await handler({ method: 'POST', body: { prompt: 'a cat catching a mouse', n: 1 }, headers: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.translated, false);
    assert.equal(seen.some(url => url.startsWith('https://text.pollinations.ai/')), false);
  });
});

test('12. a failed translation still generates, with a clear warning', async () => {
  const seen = [];
  await withFetch(async (url) => {
    seen.push(String(url));
    if (String(url).startsWith('https://text.pollinations.ai/')) {
      return { ok: false, status: 503, text: async () => '' };
    }
    return imageResponse(40000);
  }, async () => {
    const res = fakeRes();
    await handler({ method: 'POST', body: { prompt: 'một chú chó đang chạy trên bãi biển', n: 1 }, headers: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.translated, false);
    assert.match(res.body.warning, /Không dịch được prompt/);
    assert.ok(decodeURIComponent(res.body.data[0].url).includes('một chú chó đang chạy trên bãi biển'));
  });
});

test('10. handler rejects an empty prompt', async () => {
  const res = fakeRes();
  await handler({ method: 'POST', body: { prompt: '   ' }, headers: {} }, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error.message, /prompt/);
});
