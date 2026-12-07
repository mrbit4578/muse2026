// Comprehensive Kaizen Verification Test Suite for API Muse 2026
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Mock req and res helper
function mockReqRes(options = {}) {
  const req = {
    method: options.method || 'GET',
    url: options.url || '/',
    headers: options.headers || {},
    query: options.query, // can be undefined
    body: options.body || {},
    on: (evt, cb) => {}
  };

  const resData = {
    statusCode: 200,
    headers: {},
    body: null,
    chunks: []
  };

  const res = {
    statusCode: 200,
    setHeader: (k, v) => { resData.headers[k] = v; },
    status: (code) => { resData.statusCode = code; return res; },
    json: (obj) => { resData.body = obj; return res; },
    end: (content) => { if (content) resData.body = content; return res; },
    write: (chunk) => { resData.chunks.push(chunk); }
  };

  return { req, res, resData };
}

async function runTests() {
  console.log('========================================================');
  console.log('🚀 RUNNING KAIZEN VERIFICATION TEST SUITE (API MUSE 2026)');
  console.log('========================================================\n');
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      console.log(`✅ [PASS] ${name}`);
      passed++;
    } catch (err) {
      console.error(`❌ [FAIL] ${name}:`, err.message);
      if (err.stack) console.error(err.stack);
      failed++;
    }
  }

  // TEST 1: api/auth/status safe req.query
  await test('api/auth/status handles undefined req.query safely without TypeError', async () => {
    const statusHandler = require('../api/auth/status');
    const { req, res, resData } = mockReqRes({ method: 'GET', query: undefined });
    await statusHandler(req, res);
    assert.strictEqual(resData.statusCode, 200);
    assert.strictEqual(typeof resData.body.authenticated, 'boolean');
  });

  // TEST 2: api/v1/videos safe req.query & URL parsing
  await test('api/v1/videos GET handles undefined req.query and URL safely', async () => {
    const videosHandler = require('../api/v1/videos');
    const { req, res, resData } = mockReqRes({ method: 'GET', query: undefined, url: '/v1/videos' });
    await videosHandler(req, res);
    assert.strictEqual(resData.statusCode, 200);
    assert.strictEqual(resData.body.object, 'list');
  });

  // TEST 3: api/v1/videos POST generation
  await test('api/v1/videos POST refuses video creation instead of faking a completed video', async () => {
    const videosHandler = require('../api/v1/videos');
    const { req, res, resData } = mockReqRes({
      method: 'POST',
      body: { prompt: 'Vietnamese cinematic drama night scene', duration: 15, aspect_ratio: '16:9' }
    });
    await videosHandler(req, res);
    assert.strictEqual(resData.statusCode, 501);
    assert.strictEqual(resData.body.error.code, 'VIDEO_NOT_SUPPORTED');
    assert.strictEqual(resData.body.data, undefined);
  });

  // TEST 4: api/auth/mailtm-otp safe navigation
  await test('api/auth/mailtm-otp poll handles undefined req.query and missing token safely', async () => {
    const mailtmHandler = require('../api/auth/mailtm-otp');
    const { req, res, resData } = mockReqRes({
      method: 'POST',
      query: undefined,
      body: { action: 'poll' }
    });
    await mailtmHandler(req, res);
    assert.strictEqual(resData.statusCode, 400);
    assert.strictEqual(resData.body.error, 'Thiếu mã token Mail.tm');
  });

  // TEST 5: api/v1/models returns foundation models + 5 AI Personas
  await test('api/v1/models exposes foundation models and Stanford CS229 AI Personas', async () => {
    const modelsHandler = require('../api/v1/models');
    const { req, res, resData } = mockReqRes({ method: 'GET' });
    await modelsHandler(req, res);
    assert.strictEqual(resData.statusCode, 200);
    const modelList = resData.body.data;
    assert(modelList.length >= 10, 'Expected at least 10 models/personas');
    const personaIds = ['muse-coder', 'muse-analyst', 'muse-assistant', 'muse-creative', 'muse-researcher'];
    for (const pid of personaIds) {
      const found = modelList.find(m => m.id === pid);
      assert(found, `Missing persona: ${pid}`);
      assert(found.decoding_defaults, `Missing decoding_defaults for ${pid}`);
    }
  });

  // ---- Router test fixtures: local upstream, never a hardcoded answer ----
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-kaizen-data-'));
  process.env.MODEL_API_KEY = 'test-model-api-key';
  process.env.MUSE_ALLOW_PAID_FALLBACK = 'true';
  process.env.META_API_BASE_URL = 'http://127.0.0.1:65500/v1';
  process.env.MUSE_UPSTREAM_MODEL = 'muse-spark-1.3';
  delete process.env.GROQ_API_KEY;
  const routerKey = 'sk-muse-kaizen-router-key';
  const routerAccount = {
    id: 'acc_kaizen_router',
    email: 'kaizen@muse.ai',
    apiKey: routerKey,
    cookies: {},
    cookieString: '',
    quota: { used: 0, remaining: 1000000 },
    liveVerified: false
  };
  global.__MUSE_ACCOUNTS.set(routerKey, routerAccount);
  const realFetch = global.fetch;
  function stubUpstream(factory) {
    global.fetch = async (url, options) => factory(String(url), options);
  }
  function jsonUpstream(payload) {
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  }
  function sseUpstream(text) {
    return new Response(text, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' }
    });
  }

  // TEST 6: no key is rejected instead of answered as a guest
  await test('api/v1/chat/completions rejects a missing API key with 401 (no guest mode)', async () => {
    const chatHandler = require('../api/v1/chat/completions');
    const { req, res, resData } = mockReqRes({
      method: 'POST',
      body: {
        model: 'muse-spark-1.1',
        messages: [{ role: 'user', content: 'bạn là ai?' }]
      }
    });
    await chatHandler(req, res);
    assert.strictEqual(resData.statusCode, 401);
    assert.strictEqual(resData.body.error.code, 'MISSING_API_KEY');
    assert.strictEqual(resData.body.choices, undefined);
  });

  await test('api/v1/chat/completions rejects an unknown API key with 401', async () => {
    const chatHandler = require('../api/v1/chat/completions');
    const { req, res, resData } = mockReqRes({
      method: 'POST',
      headers: { authorization: 'Bearer sk-muse-not-a-real-account' },
      body: {
        model: 'muse-spark-1.1',
        messages: [{ role: 'user', content: 'bạn là ai?' }]
      }
    });
    await chatHandler(req, res);
    assert.strictEqual(resData.statusCode, 401);
    assert.strictEqual(resData.body.error.code, 'INVALID_API_KEY');
  });

  // TEST 7: preset values reach the upstream; answer and usage come from it
  await test('api/v1/chat/completions applies deterministic preset (T=0.1, P=0.1) and relays upstream usage', async () => {
    const chatHandler = require('../api/v1/chat/completions');
    let sentBody = null;
    stubUpstream((url, options) => {
      sentBody = JSON.parse(options.body);
      return jsonUpstream({
        id: 'upstream-1',
        choices: [{ index: 0, message: { role: 'assistant', content: 'UPSTREAM_ANSWER' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 }
      });
    });
    try {
      const { req, res, resData } = mockReqRes({
        method: 'POST',
        headers: { authorization: `Bearer ${routerKey}` },
        body: {
          model: 'muse-spark-1.1',
          preset: 'deterministic',
          messages: [{ role: 'user', content: 'Xin chào, hãy giới thiệu hệ thống.' }]
        }
      });
      await chatHandler(req, res);
      assert.strictEqual(resData.statusCode, 200);
      assert.strictEqual(resData.body.choices[0].message.content, 'UPSTREAM_ANSWER');
      assert.strictEqual(resData.body.cs229_metadata.preset, 'deterministic');
      assert.strictEqual(resData.body.cs229_metadata.temperature, 0.1);
      assert.strictEqual(resData.body.cs229_metadata.top_p, 0.1);
      assert.strictEqual(sentBody.temperature, 0.1);
      assert.strictEqual(sentBody.top_p, 0.1);
      assert.strictEqual(sentBody.model, 'muse-spark-1.1');
      assert.strictEqual(resData.body.router.tier, 3);
      assert.strictEqual(resData.body.router.provider, 'meta-model-api');
      assert.strictEqual(resData.body.usage.total_tokens, 14);
      assert(routerAccount.quota.remaining < 1000000, 'quota must be decremented');
    } finally {
      global.fetch = realFetch;
    }
  });

  // TEST 8: persona muse-coder sends the system prompt and coding temperature upstream
  await test('api/v1/chat/completions supports muse-coder and forwards the persona to the upstream', async () => {
    const chatHandler = require('../api/v1/chat/completions');
    let sentBody = null;
    stubUpstream((url, options) => {
      sentBody = JSON.parse(options.body);
      return jsonUpstream({
        id: 'upstream-2',
        choices: [{ index: 0, message: { role: 'assistant', content: 'CODE_FROM_UPSTREAM' }, finish_reason: 'stop' }]
      });
    });
    try {
      const { req, res, resData } = mockReqRes({
        method: 'POST',
        headers: { authorization: `Bearer ${routerKey}` },
        body: {
          model: 'muse-coder',
          messages: [{ role: 'user', content: 'Viết code JavaScript kết nối API' }]
        }
      });
      await chatHandler(req, res);
      assert.strictEqual(resData.statusCode, 200);
      assert.strictEqual(resData.body.choices[0].message.content, 'CODE_FROM_UPSTREAM');
      assert.strictEqual(sentBody.messages[0].role, 'system');
      assert(sentBody.messages[0].content.includes('Senior Software Architect'));
      assert.strictEqual(sentBody.temperature, 0.1);
      assert.strictEqual(resData.body.cs229_metadata.persona, 'Senior Software Architect & Code Optimizer');
    } finally {
      global.fetch = realFetch;
    }
  });

  // TEST 9: muse-creative uses T=1.1 but still returns the upstream text
  await test('api/v1/chat/completions supports muse-creative at T=1.1 with an upstream answer', async () => {
    const chatHandler = require('../api/v1/chat/completions');
    let sentBody = null;
    stubUpstream((url, options) => {
      sentBody = JSON.parse(options.body);
      return jsonUpstream({
        id: 'upstream-3',
        choices: [{ index: 0, message: { role: 'assistant', content: 'CREATIVE_FROM_UPSTREAM' }, finish_reason: 'stop' }]
      });
    });
    try {
      const { req, res, resData } = mockReqRes({
        method: 'POST',
        headers: { authorization: `Bearer ${routerKey}` },
        body: {
          model: 'muse-creative',
          messages: [{ role: 'user', content: 'Viết ý tưởng phân cảnh phim drama' }]
        }
      });
      await chatHandler(req, res);
      assert.strictEqual(resData.statusCode, 200);
      assert.strictEqual(resData.body.choices[0].message.content, 'CREATIVE_FROM_UPSTREAM');
      assert.strictEqual(sentBody.temperature, 1.1);
      assert.strictEqual(resData.body.cs229_metadata.temperature, 1.1);
    } finally {
      global.fetch = realFetch;
    }
  });

  // TEST 10: context pruning keeps the upstream request at 20 messages
  await test('api/v1/chat/completions prunes the upstream request to 20 messages', async () => {
    const chatHandler = require('../api/v1/chat/completions');
    const messages = [{ role: 'system', content: 'System instruction: be helpful.' }];
    for (let i = 1; i <= 25; i++) {
      messages.push({ role: 'user', content: `Message number ${i}` });
      messages.push({ role: 'assistant', content: `Reply number ${i}` });
    }
    messages.push({ role: 'user', content: 'Final question.' });

    let sentBody = null;
    stubUpstream((url, options) => {
      sentBody = JSON.parse(options.body);
      return jsonUpstream({
        id: 'upstream-4',
        choices: [{ index: 0, message: { role: 'assistant', content: 'PRUNED_OK' }, finish_reason: 'stop' }]
      });
    });
    try {
      const { req, res, resData } = mockReqRes({
        method: 'POST',
        headers: { authorization: `Bearer ${routerKey}` },
        body: { model: 'muse-spark-1.1', messages }
      });
      await chatHandler(req, res);
      assert.strictEqual(resData.statusCode, 200);
      assert.strictEqual(resData.body.cs229_metadata.context_pruned, true);
      assert.strictEqual(sentBody.messages.length, 20);
      assert.strictEqual(sentBody.messages[sentBody.messages.length - 1].content, 'Final question.');
    } finally {
      global.fetch = realFetch;
    }
  });

  // TEST 11: streaming pipes the upstream SSE bytes, it does not split a local string
  await test('api/v1/chat/completions streams the upstream SSE chunks', async () => {
    const chatHandler = require('../api/v1/chat/completions');
    const upstreamSse = [
      'data: {"id":"up-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}',
      '',
      'data: {"id":"up-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"Xin chào"},"finish_reason":null}]}',
      '',
      'data: {"id":"up-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":" từ upstream"},"finish_reason":null}]}',
      '',
      'data: [DONE]',
      '',
      ''
    ].join('\n');
    stubUpstream(() => sseUpstream(upstreamSse));
    try {
      const { req, res, resData } = mockReqRes({
        method: 'POST',
        headers: { authorization: `Bearer ${routerKey}` },
        body: {
          model: 'muse-spark-1.1',
          messages: [{ role: 'user', content: 'Xin chào Muse' }],
          stream: true
        }
      });
      await chatHandler(req, res);
      assert.strictEqual(resData.headers['Content-Type'], 'text/event-stream; charset=utf-8');
      const streamed = resData.chunks.map(chunk => chunk.toString()).join('');
      assert(streamed.includes('Xin chào'), 'Expected upstream content in the SSE stream');
      assert(streamed.includes('từ upstream'), 'Expected second upstream chunk');
      assert(streamed.includes('[DONE]'), 'Expected the upstream DONE marker');
    } finally {
      global.fetch = realFetch;
    }
  });

  // TEST 12: Account Pool Sync & Listing
  await test('api/accounts supports sync and listing accounts', async () => {
    const accountsHandler = require('../api/accounts');
    const testAcc = {
      action: 'sync',
      id: 'acc_test_live_01',
      email: 'pilot@muse.ai',
      apiKey: 'sk-muse-live-test-key-12345678',
      cookies: { hatch_sess: 'valid-sess-token-xyz' },
      plan: 'Pro / Unlimited'
    };
    const { req: syncReq, res: syncRes, resData: syncData } = mockReqRes({
      method: 'POST',
      headers: { Authorization: `Bearer ${testAcc.apiKey}` },
      body: testAcc
    });
    await accountsHandler(syncReq, syncRes);
    assert.strictEqual(syncData.statusCode, 200);
    assert.strictEqual(syncData.body.success, true);
    // The owner authenticated with its own key, so the echo is its full record.
    assert.strictEqual(syncData.body.account.email, 'pilot@muse.ai');
    assert.strictEqual(syncData.body.account.masked, false);
    assert.strictEqual(syncData.body.account.apiKey, testAcc.apiKey);

    // List
    const { req: listReq, res: listRes, resData: listData } = mockReqRes({ method: 'GET' });
    await accountsHandler(listReq, listRes);
    assert.strictEqual(listData.statusCode, 200);
    assert(listData.body.count >= 1);
    const found = listData.body.accounts.find(a => a.id === 'acc_test_live_01');
    assert(found, 'Expected to find synced account in pool');
  });

  // TEST 13: Live Account Verification (Single Account)
  await test('api/accounts checks live account with latency ping and token validation', async () => {
    const accountsHandler = require('../api/accounts');
    const { req, res, resData } = mockReqRes({
      method: 'POST',
      headers: { Authorization: `Bearer sk-muse-live-test-key-12345678` },
      body: { action: 'check', id: 'acc_test_live_01', apiKey: 'sk-muse-live-test-key-12345678' }
    });
    await accountsHandler(req, res);
    assert.strictEqual(resData.statusCode, 200);
    assert.strictEqual(resData.body.success, true);
    assert.strictEqual(resData.body.mode, 'single');
    assert.strictEqual(resData.body.account.id, 'acc_test_live_01');
    assert(typeof resData.body.account.isLive === 'boolean');
    assert(typeof resData.body.account.latencyMs === 'number');
    assert(resData.body.account.lastChecked !== null);
  });

  // TEST 14: Batch Live Verification (Check All)
  await test('api/accounts check_all verifies entire account pool concurrently', async () => {
    const accountsHandler = require('../api/accounts');
    const { req, res, resData } = mockReqRes({
      method: 'POST',
      headers: { Authorization: `Bearer sk-muse-live-test-key-12345678` },
      body: { action: 'check_all' }
    });
    await accountsHandler(req, res);
    assert.strictEqual(resData.statusCode, 200);
    assert.strictEqual(resData.body.success, true);
    assert.strictEqual(resData.body.mode, 'all');
    assert(resData.body.total >= 1);
    assert(Array.isArray(resData.body.results));
    assert(typeof resData.body.liveCount === 'number');
  });

  // TEST 15: Delete Account from Pool
  await test('api/accounts DELETE removes account cleanly', async () => {
    const accountsHandler = require('../api/accounts');
    const { req, res, resData } = mockReqRes({
      method: 'DELETE',
      headers: { Authorization: `Bearer sk-muse-live-test-key-12345678` },
      body: { id: 'acc_test_live_01' }
    });
    await accountsHandler(req, res);
    assert.strictEqual(resData.statusCode, 200);
    assert.strictEqual(resData.body.success, true);
  });

  // TEST 16: Chrome Auto-Connect Session Extraction
  await test('api/auth/extract-session handles Chrome auto-connect session with Meta user ID', async () => {
    const extractHandler = require('../api/auth/extract-session');
    const { req, res, resData } = mockReqRes({
      method: 'POST',
      body: {
        cookieString: 'datr=sample123; hatch_sess=sess_abc; hatch_vml=vml_def',
        meta_user: { kind: 'user', identifier: '1401136416407282' },
        quota: { total: 1000000, used: 23000, remaining: 977000 },
        vm_state: 'RUNNING'
      }
    });
    await extractHandler(req, res);
    assert.strictEqual(resData.statusCode, 200);
    assert.strictEqual(resData.body.success, true);
    assert(resData.body.apiKey.startsWith('sk-muse-'));
    assert.strictEqual(resData.body.account.email, 'meta_1401136416407282@muse.ai');
    assert.strictEqual(resData.body.account.quota.remaining, 977000);
    assert.strictEqual(resData.body.account.vmState, 'RUNNING');
  });

  // TEST 17: Deterministic API Key Guarantee (No Key Drift Across Invocations)
  await test('api/auth/extract-session & api/accounts guarantee identical deterministic API Key across runs', async () => {
    const extractHandler = require('../api/auth/extract-session');
    const accountsHandler = require('../api/accounts');

    // First extraction run
    const run1 = mockReqRes({
      method: 'POST',
      body: {
        cookieString: 'datr=abc; hatch_sess=s1',
        meta_user: { kind: 'user', identifier: '1401136416407282' }
      }
    });
    await extractHandler(run1.req, run1.res);
    const key1 = run1.resData.body.apiKey;

    // Second extraction run (simulating running the snippet in DevTools console again)
    const run2 = mockReqRes({
      method: 'POST',
      body: {
        cookieString: 'datr=xyz; hatch_sess=s2',
        meta_user: { kind: 'user', identifier: '1401136416407282' }
      }
    });
    await extractHandler(run2.req, run2.res);
    const key2 = run2.resData.body.apiKey;

    // Both extractions must produce the EXACT same deterministic key!
    assert.strictEqual(key1, key2, 'API Key must not drift between snippet runs!');

    // Account sync must also resolve to the identical deterministic key
    const syncRun = mockReqRes({
      method: 'POST',
      headers: { Authorization: `Bearer ${key1}` },
      body: {
        action: 'sync',
        apiKey: key1,
        email: 'meta_1401136416407282@muse.ai'
      }
    });
    await accountsHandler(syncRun.req, syncRun.res);
    assert.strictEqual(syncRun.resData.body.success, true);
    assert.strictEqual(syncRun.resData.body.account.apiKey, key1, 'owner sees its own record in the sync echo');
    const poolRun = mockReqRes({
      method: 'GET',
      headers: { Authorization: `Bearer ${key1}` }
    });
    await accountsHandler(poolRun.req, poolRun.res);
    const owned = poolRun.resData.body.accounts.find(account => account.apiKey === key1);
    assert(owned, 'the bearer key must get its own account in full');
    assert.strictEqual(owned.email, 'meta_1401136416407282@muse.ai');
    assert.strictEqual(key1, owned.apiKey, 'Accounts sync key must match extract-session key!');
  });

  // TEST 18: Android Mobile Extraction Compatibility
  await test('api/auth/extract-session handles Android mobile extraction payload smoothly', async () => {
    const extractHandler = require('../api/auth/extract-session');
    const androidRun = mockReqRes({
      method: 'POST',
      body: {
        cookieString: 'datr=android_cookie_val; hatch_sess=sess_android_123',
        email: 'meta_android_dev_01@muse.ai',
        plan: 'Pro / Unlimited',
        vm_state: 'RUNNING'
      }
    });
    await extractHandler(androidRun.req, androidRun.res);
    assert.strictEqual(androidRun.resData.statusCode, 200);
    assert.strictEqual(androidRun.resData.body.success, true);
    assert(androidRun.resData.body.apiKey.startsWith('sk-muse-'));
    assert.strictEqual(androidRun.resData.body.account.email, 'meta_android_dev_01@muse.ai');
    assert.strictEqual(androidRun.resData.body.account.status, 'Live (Trình duyệt Chrome)');
  });

  // TEST 19: Photorealistic AI Image & Video Generation
  await test('api/drama/generate & api/v1/videos return photorealistic AI media URLs', async () => {
    const dramaHandler = require('../api/drama/generate');
    const videosHandler = require('../api/v1/videos');

    // Drama generation test
    const dramaRun = mockReqRes({
      method: 'POST',
      body: {
        idea: 'Tổng tài ngầm bảo vệ vợ',
        durationMinutes: 1,
        clipSeconds: 15
      }
    });
    await dramaHandler(dramaRun.req, dramaRun.res);
    assert.strictEqual(dramaRun.resData.statusCode, 200);
    assert.strictEqual(dramaRun.resData.body.success, true);
    assert(Array.isArray(dramaRun.resData.body.scenes));
    assert(dramaRun.resData.body.scenes.length >= 1);
    
    // Check first scene image URL
    const scene1 = dramaRun.resData.body.scenes[0];
    assert(scene1.imageUrl.includes('image.pollinations.ai') || scene1.imageUrl.startsWith('http'));
    assert(scene1.imageUrl.includes('photorealistic') || scene1.imagePrompt.includes('photorealistic'));

    // Video generation is not supported: the gateway must say so instead of
    // returning a Pollinations still image labelled as a completed video.
    const videoRun = mockReqRes({
      method: 'POST',
      body: {
        prompt: 'A dramatic confrontation in rain',
        duration: 5,
        aspect_ratio: '16:9'
      }
    });
    await videosHandler(videoRun.req, videoRun.res);
    assert.strictEqual(videoRun.resData.statusCode, 501);
    assert.strictEqual(videoRun.resData.body.error.code, 'VIDEO_NOT_SUPPORTED');
    assert.strictEqual(videoRun.resData.body.data, undefined);
  });

  // Summary
  console.log('\n========================================================');
  console.log(`🏁 VERIFICATION COMPLETE: ${passed} PASSED, ${failed} FAILED`);
  console.log('========================================================');
  if (failed > 0) process.exit(1);
}

runTests().catch(err => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
