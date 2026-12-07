// Reproduction & Verification Suite for Phase 1 Upstream Audit + Kaizen.
// Every suspected root cause is reproduced against local Node mock servers (no internet, no secrets):
// - Unmodified @ 1d11cc7: each reproduction test FAILS (proving the bug exists).
// - After Kaizen patch: every test PASSES (proving the fix resolves the root cause).
// Run with: node --test tests/upstream-audit-kaizen.test.js
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { tryMetaModelApi, buildPayload, resetPaidCostGuard } = require('../api/lib/upstreams');
const { chatWithMuse, resetSessionCache, MuseGatewayError } = require('../api/lib/muse-gateway');
const { bridgeCommand } = require('../api/lib/muse-auth-bridge');
const chatHandler = require('../api/v1/chat/completions');
const { startMockMuseGateway, encodeResponseFrame, encodeTransport } = require('./mock-muse-gateway');

function withEnv(overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v === undefined || v === null) delete process.env[k];
    else process.env[k] = String(v);
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  return Promise.resolve().then(fn).finally(restore);
}

function listenServer(server) {
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server, sockets = new Set()) {
  return new Promise(resolve => {
    for (const s of sockets) {
      try { s.destroy(); } catch (_) {}
    }
    try { server.close(() => resolve()); } catch (_) { resolve(); }
  });
}

function completionJson(content = 'OK_FROM_MOCK', model = 'muse-spark-1.3') {
  return {
    id: 'chatcmpl-audit',
    object: 'chat.completion',
    created: 1,
    model,
    choices: [{
      index: 0,
      message: { role: 'assistant', content },
      finish_reason: 'stop'
    }],
    usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
  };
}

// ---------------------------------------------------------------------------
// 1. Tier 2 Keep-Alive: server advertises Keep-Alive: timeout=600 then drops
//    any reused socket on the 2nd POST (UND_ERR_SOCKET: other side closed).
// ---------------------------------------------------------------------------
test('1. [Tier2 Keep-Alive] recovers and avoids stale keep-alive socket drop on sequential POSTs', async () => {
  const sockets = new Set();
  let connSeq = 0;
  let droppedReusedSockets = 0;

  const server = http.createServer((req, res) => {
    req.socket._reqs = (req.socket._reqs || 0) + 1;
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      // Simulate Meta LB / NAT closing an idle keep-alive socket when reused for a 2nd POST
      if (req.socket._reqs > 1) {
        droppedReusedSockets += 1;
        req.socket.destroy();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Keep-Alive': 'timeout=600'
      });
      res.end(JSON.stringify(completionJson(`REPLY_${req.socket._cid}`)));
    });
  });
  server.on('connection', sock => {
    sock._cid = ++connSeq;
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });

  const port = await listenServer(server);
  try {
    await withEnv({
      META_API_BASE_URL: `http://127.0.0.1:${port}/v1`,
      MODEL_API_KEY: 'test-meta-key-keepalive',
      MUSE_ALLOW_PAID_FALLBACK: 'true',
      MUSE_UPSTREAM_TIMEOUT_MS: '5000'
    }, async () => {
      const payload = buildPayload(
        { messages: [{ role: 'user', content: 'hi 1' }] },
        { model: 'muse-spark-1.3', stream: false }
      );

      const r1 = await tryMetaModelApi({ payload, stream: false });
      assert.equal(r1.ok, true, `first call failed: ${r1.reason}`);

      // Let socket settle into idle pool if keep-alive were used
      await new Promise(r => setTimeout(r, 30));

      const r2 = await tryMetaModelApi({ payload, stream: false });
      assert.equal(r2.ok, true, `second call failed on stale keep-alive socket: ${r2.reason}`);

      await new Promise(r => setTimeout(r, 30));

      const r3 = await tryMetaModelApi({ payload, stream: false });
      assert.equal(r3.ok, true, `third call failed on stale keep-alive socket: ${r3.reason}`);
    });
  } finally {
    await closeServer(server, sockets);
  }
});

// ---------------------------------------------------------------------------
// 2. Tier 2 Pre-Response Socket Drop & Transient 5xx Retry
// ---------------------------------------------------------------------------
test('2. [Tier2 Retry] retries once on abrupt socket reset before response and on transient HTTP 502/503/500, but never retries 400', async () => {
  const sockets = new Set();
  let mode = 'reset_once';
  let hits = 0;

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      hits += 1;
      if (mode === 'reset_once' && hits === 1) {
        req.socket.destroy();
        return;
      }
      if (mode === '502_once' && hits === 1) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Bad Gateway transient' } }));
        return;
      }
      if (mode === '500_once' && hits === 1) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Internal upstream blip' } }));
        return;
      }
      if (mode === '400_permanent') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid tool parameter' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(completionJson(`RECOVERED_AFTER_${hits}`)));
    });
  });
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });

  const port = await listenServer(server);
  try {
    await withEnv({
      META_API_BASE_URL: `http://127.0.0.1:${port}/v1`,
      MODEL_API_KEY: 'test-meta-key-retry',
      MUSE_ALLOW_PAID_FALLBACK: 'true',
      MUSE_UPSTREAM_TIMEOUT_MS: '5000',
      MUSE_UPSTREAM_RETRY_DELAY_MS: '20'
    }, async () => {
      const payload = buildPayload(
        { messages: [{ role: 'user', content: 'ping' }] },
        { model: 'muse-spark-1.3', stream: false }
      );

      mode = 'reset_once';
      hits = 0;
      const resReset = await tryMetaModelApi({ payload, stream: false });
      assert.equal(resReset.ok, true, `should recover from single socket reset, got: ${resReset.reason}`);
      assert.equal(hits, 2);

      mode = '502_once';
      hits = 0;
      const res502 = await tryMetaModelApi({ payload, stream: false });
      assert.equal(res502.ok, true, `should recover from single 502, got: ${res502.reason}`);
      assert.equal(hits, 2);

      mode = '500_once';
      hits = 0;
      const res500 = await tryMetaModelApi({ payload, stream: false });
      assert.equal(res500.ok, true, `should recover from single 500, got: ${res500.reason}`);
      assert.equal(hits, 2);

      mode = '400_permanent';
      hits = 0;
      const res400 = await tryMetaModelApi({ payload, stream: false });
      assert.equal(res400.ok, false);
      assert.equal(res400.status, 400);
      assert.equal(hits, 1, '4xx validation errors must NOT be retried');
    });
  } finally {
    await closeServer(server, sockets);
  }
});

// ---------------------------------------------------------------------------
// 3. Tier 2 First-Byte (Headers) Timeout vs Total Stream Timeout (600,000ms)
// ---------------------------------------------------------------------------
test('3. [Tier2 Timeout Mismatch] aborts hung headers fast via first-byte timeout even when total timeout is 600000ms', async () => {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    // Accept TCP + read body, then NEVER send response headers (half-open blackhole / hung worker)
    req.on('data', () => {});
  });
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });

  const port = await listenServer(server);
  try {
    await withEnv({
      META_API_BASE_URL: `http://127.0.0.1:${port}/v1`,
      MODEL_API_KEY: 'test-meta-key-hang',
      MUSE_ALLOW_PAID_FALLBACK: 'true',
      MUSE_UPSTREAM_TIMEOUT_MS: '600000', // Production default: 10 minutes!
      MUSE_UPSTREAM_FIRST_BYTE_TIMEOUT_MS: '200',
      MUSE_UPSTREAM_RETRIES: '0'
    }, async () => {
      const payload = buildPayload(
        { messages: [{ role: 'user', content: 'hang headers' }] },
        { model: 'muse-spark-1.3', stream: false }
      );

      const started = Date.now();
      const outcome = await Promise.race([
        tryMetaModelApi({ payload, stream: false }),
        new Promise(resolve => setTimeout(() => resolve({ timedOutInTestHarness: true }), 900))
      ]);
      const elapsed = Date.now() - started;

      assert.notEqual(outcome.timedOutInTestHarness, true,
        'tryMetaModelApi hung >900ms because it waited on 600000ms total timeout instead of first-byte headers timeout');
      assert.equal(outcome.ok, false);
      assert.ok(elapsed < 850, `expected fast first-byte timeout <850ms, took ${elapsed}ms`);
    });
  } finally {
    await closeServer(server, sockets);
  }
});

// ---------------------------------------------------------------------------
// 4. Streaming: Client disconnect aborts upstream socket + Stream idle stall timeout
// ---------------------------------------------------------------------------
test('4. [Stream Lifecycle] client disconnect cancels upstream stream socket, and stalled SSE stream aborts cleanly', async () => {
  const sockets = new Set();
  let mode = 'hold_stream';
  let upstreamReqClosed = false;
  let resolveUpstreamStarted;
  const upstreamStarted = new Promise(r => { resolveUpstreamStarted = r; });

  const upstreamServer = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":null}]}\n\n');
      if (mode === 'hold_stream') {
        req.on('close', () => { upstreamReqClosed = true; });
        res.on('close', () => { upstreamReqClosed = true; });
        resolveUpstreamStarted();
      }
      // Never calls res.end() -> simulates stalled stream
    });
  });
  upstreamServer.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });

  const routerSockets = new Set();
  const routerServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      req.body = JSON.parse(raw || '{}');
      res.status = function (code) { this.statusCode = code; return this; };
      res.json = function (d) { this.setHeader('Content-Type', 'application/json'); this.end(JSON.stringify(d)); };
      chatHandler(req, res);
    });
  });
  routerServer.on('connection', s => { routerSockets.add(s); s.on('close', () => routerSockets.delete(s)); });

  const upPort = await listenServer(upstreamServer);
  const routerPort = await listenServer(routerServer);

  try {
    await withEnv({
      META_API_BASE_URL: `http://127.0.0.1:${upPort}/v1`,
      MODEL_API_KEY: 'test-meta-stream-key',
      MUSE_ALLOW_PAID_FALLBACK: 'true',
      MUSE_ROUTER_API_KEYS: 'sk-muse-audit-stream-key',
      MUSE_UPSTREAM_TIMEOUT_MS: '600000',
      MUSE_STREAM_IDLE_TIMEOUT_MS: '300'
    }, async () => {
      // 4a. Client aborts mid-stream -> router must abort upstream fetch/socket promptly
      const ac = new AbortController();
      const fetchPromise = fetch(`http://127.0.0.1:${routerPort}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer sk-muse-audit-stream-key'
        },
        body: JSON.stringify({
          model: 'muse-spark-1.3',
          stream: true,
          tools: [{ type: 'function', function: { name: 'noop' } }],
          messages: [{ role: 'user', content: 'start stream' }]
        }),
        signal: ac.signal
      });

      const res = await fetchPromise;
      assert.equal(res.status, 200);
      await upstreamStarted;
      ac.abort(); // Client disconnects!

      const deadline = Date.now() + 500;
      while (!upstreamReqClosed && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 25));
      }
      assert.equal(upstreamReqClosed, true,
        'Upstream SSE socket leaked open after client disconnected');

      // 4b. Client stays connected, but upstream SSE hangs mid-stream -> idle timeout ends stream cleanly
      mode = 'stall_idle';
      const stallStart = Date.now();
      const stallOutcome = await Promise.race([
        (async () => {
          const r = await fetch(`http://127.0.0.1:${routerPort}/v1/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer sk-muse-audit-stream-key'
            },
            body: JSON.stringify({
              model: 'muse-spark-1.3',
              stream: true,
              tools: [{ type: 'function', function: { name: 'noop' } }],
              messages: [{ role: 'user', content: 'stall stream' }]
            })
          });
          return r.text();
        })(),
        new Promise(resolve => setTimeout(() => resolve('__HUNG__'), 1000))
      ]);
      const stallElapsed = Date.now() - stallStart;
      assert.notEqual(stallOutcome, '__HUNG__', 'pipeUpstream hung >1000ms on stalled SSE stream');
      assert.match(stallOutcome, /\[DONE\]/);
      assert.ok(stallElapsed < 950);
    });
  } finally {
    await closeServer(routerServer, routerSockets);
    await closeServer(upstreamServer, sockets);
  }
});

// ---------------------------------------------------------------------------
// 5. Error Cause Visibility (describeError includes err.cause code/detail)
// ---------------------------------------------------------------------------
test('5. [Error Diagnostics] network error surfaces underlying socket cause instead of generic "fetch failed"', async () => {
  // Get a guaranteed closed port
  const closedServer = net.createServer();
  const closedPort = await listenServer(closedServer);
  await closeServer(closedServer);

  await withEnv({
    META_API_BASE_URL: `http://127.0.0.1:${closedPort}/v1`,
    MODEL_API_KEY: 'test-meta-cause-key',
    MUSE_ALLOW_PAID_FALLBACK: 'true',
    MUSE_UPSTREAM_RETRIES: '0'
  }, async () => {
    const payload = buildPayload(
      { messages: [{ role: 'user', content: 'hello' }] },
      { model: 'muse-spark-1.3', stream: false }
    );
    const res = await tryMetaModelApi({ payload, stream: false });
    assert.equal(res.ok, false);
    assert.match(res.reason, /ECONNREFUSED|connect/i,
      `Expected socket cause (ECONNREFUSED) in reason, got only: "${res.reason}"`);
  });
});

// ---------------------------------------------------------------------------
// 6. Context Pruning With Tool Calls (>20 messages in OpenCode agent loop)
// ---------------------------------------------------------------------------
test('6. [OpenCode Tool-Calls Pruning] >20 messages with assistant tool_calls + tool results never sends orphaned tool message (HTTP 400)', async () => {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const msgs = body.messages || [];

      // Enforce real OpenAI / Meta Model API strict tool message contract:
      // 1. First non-system message must be 'user'
      // 2. Every 'tool' message must be immediately preceded by an 'assistant' with matching tool_calls
      //    (or preceding sibling 'tool' messages from that same assistant tool_calls turn).
      const nonSys = msgs.filter(m => m.role !== 'system');
      if (!nonSys.length || nonSys[0].role !== 'user') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: { message: `Invalid messages: first non-system role is "${nonSys[0]?.role}", expected "user"` }
        }));
        return;
      }

      let activeToolIds = new Set();
      for (let i = 0; i < msgs.length; i++) {
        const m = msgs[i];
        if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
          activeToolIds = new Set(m.tool_calls.map(tc => tc.id));
        } else if (m.role === 'tool') {
          if (!activeToolIds.has(m.tool_call_id)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              error: { message: `Orphaned tool message at index ${i} for tool_call_id=${m.tool_call_id}` }
            }));
            return;
          }
        } else {
          activeToolIds = new Set();
        }
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(completionJson('OPENCODE_22_TURNS_OK')));
    });
  });
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });

  const port = await listenServer(server);
  try {
    await withEnv({
      META_API_BASE_URL: `http://127.0.0.1:${port}/v1`,
      MODEL_API_KEY: 'test-meta-prune-key',
      MUSE_ALLOW_PAID_FALLBACK: 'true',
      MUSE_ROUTER_API_KEYS: 'sk-muse-opencode-prune-key',
      GROQ_API_KEY: ''
    }, async () => {
      // Simulate OpenCode ~6-minute coding task: 1 system + 1 user + 11x (assistant tool_calls + tool result) = 24 messages!
      const messages = [
        { role: 'system', content: 'You are OpenCode coding agent.' },
        { role: 'user', content: 'Audit and fix the router.' }
      ];
      for (let step = 1; step <= 11; step++) {
        const callId = `call_step_${step}`;
        messages.push({
          role: 'assistant',
          content: null,
          tool_calls: [{ id: callId, type: 'function', function: { name: 'read_file', arguments: `{"step":${step}}` } }]
        });
        messages.push({
          role: 'tool',
          tool_call_id: callId,
          content: `File content for step ${step}`
        });
      }

      const req = Object.assign(new EventEmitter(), {
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { authorization: 'Bearer sk-muse-opencode-prune-key' },
        body: {
          model: 'muse-spark-1.3',
          messages,
          tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }]
        }
      });
      let statusCode = 200;
      let responseBody = null;
      const res = Object.assign(new EventEmitter(), {
        setHeader() {},
        status(c) { statusCode = c; return this; },
        json(d) { responseBody = d; return this; },
        end() { return this; }
      });

      await chatHandler(req, res);
      assert.equal(statusCode, 200,
        `OpenCode >20-message tool conversation failed with ${statusCode}: ${JSON.stringify(responseBody)}`);
      assert.equal(responseBody.choices[0].message.content, 'OPENCODE_22_TURNS_OK');
    });
  } finally {
    await closeServer(server, sockets);
  }
});

// ---------------------------------------------------------------------------
// 7. Journal Observability & Secret Redaction
// ---------------------------------------------------------------------------
test('7. [Journal Logging] logs upstream failures to stderr/journal with tier reasons while redacting all secrets', async () => {
  const closedServer = net.createServer();
  const closedPort = await listenServer(closedServer);
  await closeServer(closedServer);

  const secretRouterKey = 'sk-muse-super-secret-key-999999';
  const secretMetaKey = 'LLM_SUPER_SECRET_META_KEY_1234567890';
  const logs = [];
  const origError = console.error;
  const origWarn = console.warn;
  console.error = (...args) => logs.push(args.join(' '));
  console.warn = (...args) => logs.push(args.join(' '));

  try {
    await withEnv({
      META_API_BASE_URL: `http://127.0.0.1:${closedPort}/v1`,
      MODEL_API_KEY: secretMetaKey,
      MUSE_ALLOW_PAID_FALLBACK: 'true',
      MUSE_ROUTER_API_KEYS: secretRouterKey,
      GROQ_API_KEY: '',
      MUSE_UPSTREAM_RETRIES: '0'
    }, async () => {
      const req = Object.assign(new EventEmitter(), {
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { authorization: `Bearer ${secretRouterKey}` },
        body: {
          model: 'muse-spark-1.3',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [{ type: 'function', function: { name: 'ping' } }]
        }
      });
      let statusCode = 200;
      const res = Object.assign(new EventEmitter(), {
        setHeader() {},
        status(c) { statusCode = c; return this; },
        json() { return this; },
        end() { return this; }
      });

      await chatHandler(req, res);
      assert.equal(statusCode, 502);
    });
  } finally {
    console.error = origError;
    console.warn = origWarn;
  }

  const combined = logs.join('\n');
  assert.ok(combined.length > 0, 'Expected journal log output on 502 ALL_UPSTREAMS_FAILED, but console was completely silent');
  assert.match(combined, /meta-model-api/);
  assert.ok(!combined.includes(secretRouterKey), 'Log must never leak router API key');
  assert.ok(!combined.includes(secretMetaKey), 'Log must never leak MODEL_API_KEY');
});

// ---------------------------------------------------------------------------
// 8. Tier 1 Playground Bug: Muse VM returns "Sorry, I ran into a problem while responding. Please try again."
//    or status="failed" -> must NOT be accepted as 200 OK winner; must fall back to Tier 2!
// ---------------------------------------------------------------------------
test('8. [Tier1 Playground Bug] Muse canned error reply ("Sorry, I ran into a problem while responding...") and failed status fall back to Tier 2', async () => {
  const gateway = await startMockMuseGateway({ noReply: true });
  const metaSockets = new Set();
  const metaServer = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(completionJson('TIER2_CLEAN_FALLBACK_ANSWER', 'muse-spark-1.1')));
    });
  });
  metaServer.on('connection', s => { metaSockets.add(s); s.on('close', () => metaSockets.delete(s)); });
  const metaPort = await listenServer(metaServer);

  const testKey = 'sk-muse-playground-bug-key-01';
  global.__MUSE_ACCOUNTS = global.__MUSE_ACCOUNTS || new Map();
  global.__MUSE_ACCOUNTS.set(testKey, {
    id: 'acc_pg_bug',
    email: 'pg@muse.ai',
    apiKey: testKey,
    cookies: { hatch_sess: 'pg-sess' },
    cookieString: 'hatch_sess=pg-sess',
    liveVerified: true
  });

  try {
    await withEnv({
      MUSE_API_BASE_URL: gateway.apiBase,
      MUSE_GATEWAY_WS_BASE: gateway.wsBase,
      MUSE_AUTH_TRANSPORT: 'node',
      MUSE_GATEWAY_POLL_MS: '30',
      MUSE_GATEWAY_QUIET_MS: '80',
      MUSE_GATEWAY_WAIT_MS: '1000',
      META_API_BASE_URL: `http://127.0.0.1:${metaPort}/v1`,
      MODEL_API_KEY: 'test-meta-fallback-key',
      MUSE_ALLOW_PAID_FALLBACK: 'true',
      GROQ_API_KEY: ''
    }, async () => {
      resetSessionCache();

      // Inject Muse's exact production failure message when chat.stream runs
      const origPush = gateway.state.events;
      let mode = 'canned_sorry';
      const pollWatcher = setInterval(() => {
        if (gateway.state.chatStreamCalls > 0 && gateway.state.seq === 1) {
          gateway.state.seq += 1;
          const text = mode === 'canned_sorry'
            ? 'Sorry, I ran into a problem while responding. Please try again.'
            : 'Internal VM execution crashed';
          origPush.push({
            seq: gateway.state.seq,
            event_name: 'message.assistant',
            display_text: text,
            payload: {
              role: 'assistant',
              status: mode === 'canned_sorry' ? 'completed' : 'failed',
              display_text: text
            }
          });
        }
      }, 15);

      try {
        // Case 8a: Muse returns "Sorry, I ran into a problem while responding. Please try again." with status=completed
        const req1 = Object.assign(new EventEmitter(), {
          method: 'POST',
          url: '/v1/chat/completions',
          headers: { authorization: `Bearer ${testKey}` },
          body: {
            model: 'muse-spark-1.1',
            messages: [{ role: 'user', content: 'Xin chào từ Playground' }]
          }
        });
        let code1 = 200;
        let body1 = null;
        const res1 = Object.assign(new EventEmitter(), {
          setHeader() {},
          status(c) { code1 = c; return this; },
          json(d) { body1 = d; return this; },
          end() { return this; }
        });

        await chatHandler(req1, res1);
        assert.equal(code1, 200);
        assert.equal(body1.router.tier, 3,
          `Router treated Muse failure text as Tier 1 success instead of falling back to Meta API! Got content: "${body1.choices?.[0]?.message?.content}"`);
        assert.equal(body1.router.provider, 'meta-model-api');
        assert.equal(body1.choices[0].message.content, 'TIER2_CLEAN_FALLBACK_ANSWER');

        // Case 8b: Muse returns status="failed"
        mode = 'status_failed';
        gateway.state.chatStreamCalls = 0;
        gateway.state.seq = 1;
        gateway.state.events.length = 1;

        const req2 = Object.assign(new EventEmitter(), {
          method: 'POST',
          url: '/v1/chat/completions',
          headers: { authorization: `Bearer ${testKey}` },
          body: {
            model: 'muse-spark-1.1',
            messages: [{ role: 'user', content: 'Thử status failed' }]
          }
        });
        let code2 = 200;
        let body2 = null;
        const res2 = Object.assign(new EventEmitter(), {
          setHeader() {},
          status(c) { code2 = c; return this; },
          json(d) { body2 = d; return this; },
          end() { return this; }
        });

        await chatHandler(req2, res2);
        assert.equal(code2, 200);
        assert.equal(body2.router.tier, 3, 'Router must reject status="failed" in Tier 1 and fall back to Meta API');
        assert.equal(body2.router.provider, 'meta-model-api');
        assert.match(body2.router.attempts[0].reason, /trạng thái lỗi \(failed\)/);
        assert.equal(body2.choices[0].message.content, 'TIER2_CLEAN_FALLBACK_ANSWER');
      } finally {
        clearInterval(pollWatcher);
      }
    });
  } finally {
    global.__MUSE_ACCOUNTS.delete(testKey);
    await gateway.close();
    await closeServer(metaServer, metaSockets);
  }
});

// ---------------------------------------------------------------------------
// 9. Tier 1 SESSION_CACHE Invalidates Stale hatchToken on Gateway Failure
// ---------------------------------------------------------------------------
test('9. [Tier1 Session Cache] invalidates stale 5-min cached hatchToken and re-authenticates automatically', async () => {
  const gateway = await startMockMuseGateway();
  const account = {
    id: 'acc_cache_stale',
    cookieString: 'hatch_sess=cache-test-sess',
    cookies: { hatch_sess: 'cache-test-sess' }
  };

  try {
    await withEnv({
      MUSE_API_BASE_URL: gateway.apiBase,
      MUSE_GATEWAY_WS_BASE: gateway.wsBase,
      MUSE_AUTH_TRANSPORT: 'node',
      MUSE_GATEWAY_POLL_MS: '30',
      MUSE_GATEWAY_QUIET_MS: '60',
      MUSE_GATEWAY_WAIT_MS: '1500'
    }, async () => {
      resetSessionCache();

      // Call 1 populates SESSION_CACHE
      const first = await chatWithMuse({ account, messages: [{ role: 'user', content: 'call 1' }] });
      assert.match(first.text, /call 1/);
      assert.equal(gateway.state.authCalls, 1);

      // Simulate cached hatchToken becoming invalid on the WS tunnel until auth/check is called again!
      gateway.state.failTunnel = true;
      const origAuthCalls = gateway.state.authCalls;
      const checkUnblock = setInterval(() => {
        if (gateway.state.authCalls > origAuthCalls) {
          gateway.state.failTunnel = false; // Fresh token minted -> tunnel works again!
        }
      }, 10);

      try {
        const second = await chatWithMuse({ account, messages: [{ role: 'user', content: 'call 2 after token rotation' }] });
        assert.match(second.text, /call 2 after token rotation/);
        assert.equal(gateway.state.authCalls, 2, 'Should evict stale SESSION_CACHE and re-authenticate');
      } finally {
        clearInterval(checkUnblock);
      }
    });
  } finally {
    await gateway.close();
  }
});

// ---------------------------------------------------------------------------
// 10. Tier 1 Fast-Fail When chat.stream Returns HTTP 500 + Bridge Command Path With Spaces
// ---------------------------------------------------------------------------
test('10. [Tier1 Fast-Fail & Bridge Spaces] aborts polling immediately when chat.stream returns HTTP 500 instead of waiting full waitMs, and parses quoted/spaced bridge paths', async () => {
  // 10a. Bridge path with spaces (Windows / custom install directories)
  await withEnv({
    MUSE_AUTH_BRIDGE_CMD: `"${process.execPath}" "${path.join(__dirname, 'fake-auth-bridge.js')}"`
  }, async () => {
    const cmd = bridgeCommand();
    assert.equal(cmd[0], process.execPath);
    assert.equal(cmd[1], path.join(__dirname, 'fake-auth-bridge.js'));
  });

  // 10b. Fast-fail when chat.stream responds with HTTP 500
  const gateway = await startMockMuseGateway({ failChatStream: true, noReply: true });
  const account = {
    id: 'acc_fast_fail',
    cookieString: 'hatch_sess=fast-fail-sess',
    cookies: { hatch_sess: 'fast-fail-sess' }
  };

  try {
    await withEnv({
      MUSE_API_BASE_URL: gateway.apiBase,
      MUSE_GATEWAY_WS_BASE: gateway.wsBase,
      MUSE_AUTH_TRANSPORT: 'node',
      MUSE_GATEWAY_POLL_MS: '40',
      MUSE_GATEWAY_WAIT_MS: '2500'
    }, async () => {
      resetSessionCache();
      const started = Date.now();
      await assert.rejects(
        () => chatWithMuse({ account, messages: [{ role: 'user', content: 'fail stream fast' }], waitMs: 2500 }),
        err => err instanceof MuseGatewayError
      );
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 1000,
        `chatWithMuse waited ${elapsed}ms (full waitMs=2500ms) even though chat.stream immediately returned HTTP 500!`);
    });
  } finally {
    await gateway.close();
  }
});

// ---------------------------------------------------------------------------
// 11. Free-First + Paid Meta Cost Guard (default-off MUSE_ALLOW_PAID_FALLBACK, Groq 429 fallback, HTTP 402 circuit breaker, DATA_DIR daily budget)
// ---------------------------------------------------------------------------
test('11. [Cost Guard] default-off MUSE_ALLOW_PAID_FALLBACK, Groq 429 fallback, HTTP 402 circuit breaker, and DATA_DIR daily budget', async () => {
  const sockets = new Set();
  const groqSockets = new Set();
  let metaHits = 0;
  let groqHits = 0;
  let metaMode = '402_billing';
  let groqMode = '429_rate_limit';

  const metaServer = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      metaHits += 1;
      if (metaMode === '402_billing') {
        res.writeHead(402, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'billing_not_configured' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-paid-budget',
        object: 'chat.completion',
        created: 1,
        model: 'muse-spark-1.3',
        choices: [{ index: 0, message: { role: 'assistant', content: 'PAID_OK' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 60, completion_tokens: 40, total_tokens: 100 }
      }));
    });
  });
  metaServer.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  const metaPort = await listenServer(metaServer);

  const groqServer = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      groqHits += 1;
      if (groqMode === '429_rate_limit') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'rate_limit_exceeded' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-groq-free',
        object: 'chat.completion',
        created: 1,
        model: 'llama-3.3-70b-versatile',
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_groq_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }]
          },
          finish_reason: 'tool_calls'
        }],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
      }));
    });
  });
  groqServer.on('connection', s => { groqSockets.add(s); s.on('close', () => groqSockets.delete(s)); });
  const groqPort = await listenServer(groqServer);

  const callChat = async () => {
    const req = Object.assign(new EventEmitter(), {
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer sk-muse-cost-guard-key' },
      body: {
        model: 'muse-spark-1.3',
        tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
        messages: [{ role: 'user', content: 'check cost guard' }]
      }
    });
    let statusCode = 200;
    let body = null;
    const res = Object.assign(new EventEmitter(), {
      setHeader() {},
      status(c) { statusCode = c; return this; },
      json(d) { body = d; return this; },
      end() { return this; }
    });
    await chatHandler(req, res);
    return { statusCode, body };
  };

  const budgetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-paid-budget-'));
  try {
    // 11a. Default (MUSE_ALLOW_PAID_FALLBACK unset) skips Meta API without making any HTTP request
    await withEnv({
      META_API_BASE_URL: `http://127.0.0.1:${metaPort}/v1`,
      MODEL_API_KEY: 'test-meta-cost-key',
      GROQ_API_KEY: '',
      MUSE_ROUTER_API_KEYS: 'sk-muse-cost-guard-key',
      MUSE_ALLOW_PAID_FALLBACK: undefined
    }, async () => {
      resetPaidCostGuard();
      metaHits = 0;
      const r = await callChat();
      assert.equal(r.statusCode, 503);
      assert.equal(metaHits, 0, 'Default MUSE_ALLOW_PAID_FALLBACK=false must prevent any Meta API HTTP call');
      assert.match(r.body.error.attempts[2].reason, /MUSE_ALLOW_PAID_FALLBACK=false/);
    });

    // 11b. Groq 429 falls back to paid Meta API only when MUSE_ALLOW_PAID_FALLBACK=true
    await withEnv({
      DATA_DIR: budgetDir,
      GROQ_API_BASE_URL: `http://127.0.0.1:${groqPort}/v1`,
      GROQ_API_KEY: 'test-groq-429-key',
      META_API_BASE_URL: `http://127.0.0.1:${metaPort}/v1`,
      MODEL_API_KEY: 'test-meta-cost-key',
      MUSE_ROUTER_API_KEYS: 'sk-muse-cost-guard-key',
      MUSE_ALLOW_PAID_FALLBACK: 'true'
    }, async () => {
      resetPaidCostGuard({ clearPersisted: true });
      groqMode = '429_rate_limit';
      metaMode = '200_ok';
      groqHits = 0;
      metaHits = 0;

      const r = await callChat();
      assert.equal(r.statusCode, 200);
      assert.equal(groqHits, 1, 'Groq free tier must be tried first');
      assert.equal(metaHits, 1, 'Meta API must run as fallback after Groq 429');
      assert.equal(r.body.router.tier, 3);
      assert.equal(r.body.router.provider, 'meta-model-api');
      assert.equal(r.body.router.attempts[1].status, 429);
    });

    // 11c. HTTP 402 billing_not_configured trips circuit breaker so 2nd call skips Meta API immediately
    await withEnv({
      META_API_BASE_URL: `http://127.0.0.1:${metaPort}/v1`,
      MODEL_API_KEY: 'test-meta-cost-key',
      GROQ_API_KEY: '',
      MUSE_ROUTER_API_KEYS: 'sk-muse-cost-guard-key',
      MUSE_ALLOW_PAID_FALLBACK: 'true',
      MUSE_PAID_COOLDOWN_MS: '60000'
    }, async () => {
      resetPaidCostGuard();
      metaMode = '402_billing';
      metaHits = 0;

      const r1 = await callChat();
      assert.equal(r1.statusCode, 502);
      assert.equal(metaHits, 1, 'HTTP 402 must not be retried');

      const r2 = await callChat();
      assert.equal(r2.statusCode, 503);
      assert.equal(metaHits, 1, 'Circuit breaker must skip Meta API on subsequent calls after 402');
      assert.match(r2.body.error.attempts[2].reason, /ngắt mạch/);
    });

    // 11d. MUSE_PAID_DAILY_TOKEN_BUDGET is persisted in DATA_DIR/paid-usage.json across restarts
    await withEnv({
      DATA_DIR: budgetDir,
      META_API_BASE_URL: `http://127.0.0.1:${metaPort}/v1`,
      MODEL_API_KEY: 'test-meta-cost-key',
      GROQ_API_KEY: '',
      MUSE_ROUTER_API_KEYS: 'sk-muse-cost-guard-key',
      MUSE_ALLOW_PAID_FALLBACK: 'true',
      MUSE_PAID_DAILY_TOKEN_BUDGET: '100'
    }, async () => {
      resetPaidCostGuard({ clearPersisted: true });
      metaMode = '200_ok';
      metaHits = 0;

      const r1 = await callChat();
      assert.equal(r1.statusCode, 200);
      assert.equal(r1.body.router.provider, 'meta-model-api');
      assert.equal(metaHits, 1);

      const usageFile = path.join(budgetDir, 'paid-usage.json');
      assert.equal(fs.existsSync(usageFile), true, 'paid-usage.json must be written to DATA_DIR');
      assert.equal(JSON.parse(fs.readFileSync(usageFile, 'utf8')).tokensUsed, 100);

      // Simulate process restart (clear in-memory cache without deleting DATA_DIR/paid-usage.json)
      resetPaidCostGuard({ clearPersisted: false });

      const r2 = await callChat();
      assert.equal(r2.statusCode, 503);
      assert.equal(metaHits, 1, 'Daily token budget (100) persisted in DATA_DIR must block further paid Meta API calls');
      assert.match(r2.body.error.attempts[2].reason, /ngân sách ngày/);
    });
  } finally {
    resetPaidCostGuard({ clearPersisted: true });
    await closeServer(metaServer, sockets);
    await closeServer(groqServer, groqSockets);
  }
});
