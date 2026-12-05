// Checks for the video/drama bug batch.
// Run with: node --test tests/video-drama.test.js
const test = require('node:test');
const assert = require('node:assert/strict');

const videosHandler = require('../api/v1/videos');
const dramaImage = require('../api/drama/image');
const { generateStoryboard, buildIdeaScenes } = require('../api/drama/generate');
const DramaTimeline = require('../public/drama-timeline');

const IDEA = 'một con mèo mướp bắt chuột trong bếp lúc nửa đêm';
const DEFAULT_TITLE = 'Sự Trở Lại Của Vị Chủ Tịch Ẩn Thân';

function fakeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    bytes: null,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    end(payload) { this.bytes = payload; return this; }
  };
  return res;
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

function imageResponse(bytes) {
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'image/jpeg' : null) },
    arrayBuffer: async () => new Uint8Array(bytes).buffer
  };
}

test('bug 1: POST /v1/videos refuses instead of labelling a still image as a completed video', async () => {
  const calls = [];
  await withFetch(async (url) => { calls.push(url); throw new Error('fetch must not be called'); }, async () => {
    const req = { method: 'POST', body: { prompt: 'con mèo đang bắt chuột' } };
    const res = fakeRes();
    await videosHandler(req, res);

    assert.equal(res.statusCode, 501);
    assert.equal(res.body.error.code, 'VIDEO_NOT_SUPPORTED');
    assert.equal(res.body.error.type, 'not_implemented');
    assert.match(res.body.error.message, /Chưa hỗ trợ tạo video/);
    assert.equal(res.body.data, undefined);
    assert.equal(res.body.status, undefined);
    assert.equal(res.headers['retry-after'], '0');
  });
  assert.deepEqual(calls, [], 'no image provider should be called for a video request');
});

test('bug 1: POST /v1/videos without a prompt is a validation error', async () => {
  const res = fakeRes();
  await videosHandler({ method: 'POST', body: {} }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error.type, 'invalid_request_error');
});

test('bug 2: storyboard comes from the user idea when the AI writer answers', async () => {
  const aiPayload = {
    title: 'Mèo Mướp Nửa Đêm',
    scenes: Array.from({ length: 4 }, (_, i) => ({
      sceneName: `Cảnh ${i + 1}: mèo mướp trong bếp`,
      visualEn: `A tabby cat stalking a mouse in a dark kitchen, shot ${i + 1}`,
      narrationVi: `Nửa đêm, con mèo mướp rình chuột trong bếp (${i + 1}).`,
      dialogueVi: 'Suỵt, nó đang tới kìa!',
      charName: 'MÈO MƯỚP'
    }))
  };

  await withFetch(async () => ({ ok: true, text: async () => JSON.stringify(aiPayload) }), async () => {
    const board = await generateStoryboard({ idea: IDEA, genre: 'hài', totalClips: 4, clipSeconds: 15, ending: 'vui' });
    assert.equal(board.source, 'ai');
    assert.equal(board.scenes.length, 4);
    assert.equal(board.title, 'Mèo Mướp Nửa Đêm');
    assert.ok(board.scenes.every((s) => /mèo mướp/i.test(s.sceneName + s.visualEn + s.narrationVi)));
    assert.ok(board.scenes.every((s) => !/Trần|chủ tịch/i.test(s.sceneName + s.visualEn + s.narrationVi)));
  });
});

test('bug 2: fallback storyboard still carries the user idea, never the default plot', async () => {
  await withFetch(async () => { throw new Error('network down'); }, async () => {
    const board = await generateStoryboard({ idea: IDEA, genre: 'hài', totalClips: 4, clipSeconds: 15, ending: 'vui' });
    assert.equal(board.source, 'fallback');
    assert.equal(board.scenes.length, 4);
    assert.notEqual(board.title, DEFAULT_TITLE);
    assert.match(board.title, /mèo/i);
    for (const scene of board.scenes) {
      assert.ok(/mèo mướp/i.test(scene.sceneName), `sceneName keeps the idea: ${scene.sceneName}`);
      assert.ok(/mèo mướp/i.test(scene.visualEn), `visualEn keeps the idea: ${scene.visualEn}`);
      assert.ok(/mèo mướp/i.test(scene.narrationVi), `narrationVi keeps the idea: ${scene.narrationVi}`);
      assert.ok(!/Trần|chủ tịch|gia tộc họ Trần/i.test(`${scene.sceneName} ${scene.visualEn} ${scene.narrationVi} ${scene.dialogueVi}`));
    }
  });
});

test('bug 3: render duration follows the selected clip length, not a fixed 3.5 s', () => {
  assert.equal(DramaTimeline.sceneDurationMs(15), 15000);
  assert.equal(DramaTimeline.totalDurationMs(4, 15), 60000);
  assert.equal(DramaTimeline.sceneDurationMs(30), 30000);
  assert.equal(DramaTimeline.sceneDurationMs(), 15000);
  assert.equal(DramaTimeline.sceneDurationMs('abc'), 15000);
  assert.ok(DramaTimeline.sceneDurationMs(0) >= 2000);
});

test('bug 3: scene image proxy reports a busy provider instead of streaming a placeholder', async () => {
  let requestedUrl = '';
  await withFetch(async (url) => {
    requestedUrl = String(url);
    return {
      ok: false,
      status: 402,
      headers: { get: (name) => {
        const key = name.toLowerCase();
        if (key === 'content-type') return 'application/json';
        if (key === 'retry-after') return '45';
        return null;
      } },
      json: async () => ({ error: { message: 'Free limit reached' } })
    };
  }, async () => {
    const res = fakeRes();
    await dramaImage({ method: 'GET', query: { scene: '2', prompt: 'con mèo mướp bắt chuột trong bếp' } }, res);
    assert.equal(res.statusCode, 503);
    const body = JSON.parse(res.bytes);
    assert.equal(body.error.code, 'IMAGE_PROVIDER_BUSY');
    assert.match(body.error.message, /dịch vụ tạo ảnh/i);
    assert.equal(body.retry_after, 45);
    assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(res.headers['retry-after'], '45');
  });
  assert.ok(decodeURIComponent(requestedUrl).includes('con mèo mướp bắt chuột trong bếp'),
    `provider URL keeps the Vietnamese prompt: ${decodeURIComponent(requestedUrl)}`);
});

test('bug 3: scene image proxy returns real image bytes on success', async () => {
  await withFetch(async () => imageResponse(new Array(8000).fill(7)), async () => {
    const res = fakeRes();
    await dramaImage({ method: 'GET', query: { scene: '1', prompt: 'tabby cat in a kitchen at midnight' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'image/jpeg');
    assert.equal(res.bytes.length, 8000);
  });
});

test('bug 3: Vietnamese scene prompt is translated to English before the image model', async () => {
  const urls = [];
  await withFetch(async (url) => {
    const href = String(url);
    urls.push(href);
    if (href.includes('text.pollinations.ai')) {
      return { ok: true, text: async () => 'a tabby cat catching a mouse in a kitchen at midnight' };
    }
    return imageResponse(new Array(9000).fill(5));
  }, async () => {
    const res = fakeRes();
    await dramaImage({ method: 'GET', query: { scene: '1', prompt: 'con mèo mướp bắt chuột trong bếp lúc nửa đêm' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(urls.length, 2);
    const imageUrl = decodeURIComponent(urls[1]);
    assert.match(imageUrl, /a tabby cat catching a mouse in a kitchen at midnight/);
    assert.ok(!/mèo/.test(imageUrl), 'the image model receives English, not Vietnamese');
  });
});

test('bug 3: tiny provider placeholder (busy bee) is rejected, not returned as a scene', async () => {
  await withFetch(async () => imageResponse(new Array(1200).fill(3)), async () => {
    const res = fakeRes();
    await dramaImage({ method: 'GET', query: { scene: '1', prompt: 'tabby cat in a kitchen' } }, res);
    assert.equal(res.statusCode, 503);
    assert.equal(JSON.parse(res.bytes).error.code, 'IMAGE_PROVIDER_BUSY');
  });
});
