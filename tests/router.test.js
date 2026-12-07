// End-to-end checks for the 3-tier router behind /v1/chat/completions.
// Upstreams are local mock servers: no internet, no real API key.
// Run with: node --test tests/router.test.js
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startMockMuseGateway } = require('./mock-muse-gateway');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.ROUTER_TEST_PORT || 3221);
const BASE = `http://127.0.0.1:${PORT}`;
const ACCOUNT_KEY = 'sk-muse-router-account-key-0001';
const COLD_START_KEY = 'sk-muse-env-cold-start';

const state = {
  failGateway: false,
  failMeta: false,
  failGroq: false,
  gatewayCalls: 0,
  metaCalls: 0,
  groqCalls: 0,
  lastMetaBody: null,
  lastGroqBody: null,
  lastGatewayBody: null
};

// Tier 1 now speaks the real gateway protocol (HTTPS auth + Noise WebSocket).
let gatewayMock = null;
let gatewayFail = false;
Object.defineProperty(state, 'failGateway', {
  get: () => gatewayFail,
  set: value => {
    gatewayFail = Boolean(value);
    if (gatewayMock) gatewayMock.state.failTunnel = gatewayFail;
  }
});
Object.defineProperty(state, 'gatewayCalls', {
  get: () => (gatewayMock ? gatewayMock.state.chatStreamCalls : 0),
  set: () => {
    if (gatewayMock) gatewayMock.state.chatStreamCalls = 0;
  }
});

let app;
let upstream;
let mockBase;

function lastUserText(body) {
  return (body.messages || []).filter(m => m.role === 'user').pop()?.content || '';
}

function answerFor(body) {
  const text = String(lastUserText(body));
  const sum = /(\d+)\s*\+\s*(\d+)/.exec(text);
  if (sum) return String(Number(sum[1]) + Number(sum[2]));
  return `UPSTREAM_ECHO(${body.model}): ${text}`;
}

function completionFor(body) {
  const tools = Array.isArray(body.tools) ? body.tools : [];
  if (tools.length) {
    const name = tools[0]?.function?.name || 'read_file';
    return {
      id: 'chatcmpl-mock-tool',
      object: 'chat.completion',
      created: 1,
      model: body.model,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'call_mock_1',
            type: 'function',
            function: { name, arguments: '{"path":"README.md"}' }
          }]
        },
        finish_reason: 'tool_calls'
      }],
      usage: { prompt_tokens: 9, completion_tokens: 5, total_tokens: 14 }
    };
  }
  const content = answerFor(body);
  return {
    id: 'chatcmpl-mock',
    object: 'chat.completion',
    created: 1,
    model: body.model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 }
  };
}

function sseFor(body) {
  const id = 'chatcmpl-mock-stream';
  const chunk = (delta, finish = null) => `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created: 1,
    model: body.model,
    choices: [{ index: 0, delta, finish_reason: finish }]
  })}\n\n`;

  const parts = [chunk({ role: 'assistant' })];
  const tools = Array.isArray(body.tools) ? body.tools : [];
  if (tools.length) {
    const name = tools[0]?.function?.name || 'read_file';
    parts.push(chunk({
      tool_calls: [{
        index: 0,
        id: 'call_mock_stream_1',
        type: 'function',
        function: { name, arguments: '{"path":"README.md"}' }
      }]
    }));
    parts.push(chunk({}, 'tool_calls'));
  } else {
    const content = answerFor(body);
    const middle = Math.ceil(content.length / 2);
    parts.push(chunk({ content: content.slice(0, middle) }));
    parts.push(chunk({ content: content.slice(middle) }));
    parts.push(chunk({}, 'stop'));
  }
  parts.push('data: [DONE]\n\n');
  return parts.join('');
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function startUpstreamMock() {
  return new Promise(resolve => {
    upstream = http.createServer((req, res) => {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch (_) { /* empty body */ }

        if (req.url === '/meta/v1/chat/completions') {
          state.metaCalls += 1;
          state.lastMetaBody = body;
          if (state.failMeta) return sendJson(res, 500, { error: { message: 'meta quota exhausted' } });
          if (body.stream) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            return res.end(sseFor(body));
          }
          return sendJson(res, 200, completionFor(body));
        }

        if (req.url === '/groq/openai/v1/chat/completions') {
          state.groqCalls += 1;
          state.lastGroqBody = body;
          if (state.failGroq) return sendJson(res, 500, { error: { message: 'groq unavailable' } });
          if (body.stream) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            return res.end(sseFor(body));
          }
          return sendJson(res, 200, completionFor(body));
        }

        return sendJson(res, 404, { error: 'unknown mock path' });
      });
    });

    upstream.listen(0, '127.0.0.1', () => {
      mockBase = `http://127.0.0.1:${upstream.address().port}`;
      resolve();
    });
  });
}

async function waitForServer(timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`${BASE}/v1/models`);
      if (res.ok) return;
    } catch (_) { /* not listening yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`app did not start on ${PORT}`);
}

function postJson(url, body, headers = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
}

function chat(body, key) {
  return postJson(`${BASE}/v1/chat/completions`, body, key ? { Authorization: `Bearer ${key}` } : {});
}

function parseSse(text) {
  return text
    .split('\n\n')
    .map(block => block.trim())
    .filter(block => block.startsWith('data: '))
    .map(block => block.slice(6))
    .filter(data => data && data !== '[DONE]')
    .map(data => JSON.parse(data));
}

before(async () => {
  await startUpstreamMock();
  gatewayMock = await startMockMuseGateway();
  app = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'muse-router-data-')),
      MUSE_API_BASE_URL: gatewayMock.apiBase,
      MUSE_GATEWAY_WS_BASE: gatewayMock.wsBase,
      MUSE_GATEWAY_POLL_MS: '50',
      MUSE_GATEWAY_QUIET_MS: '100',
      MUSE_GATEWAY_WAIT_MS: '3000',
      MUSE_GATEWAY_AUTH_TIMEOUT_MS: '3000',
      MUSE_GATEWAY_HANDSHAKE_TIMEOUT_MS: '3000',
      MUSE_GATEWAY_REQUEST_TIMEOUT_MS: '3000',
      META_API_BASE_URL: `${mockBase}/meta/v1`,
      MODEL_API_KEY: 'test-model-api-key',
      MUSE_ALLOW_PAID_FALLBACK: 'true',
      GROQ_API_BASE_URL: `${mockBase}/groq/openai/v1`,
      GROQ_API_KEY: 'test-groq-key',
      GROQ_MODEL: 'test-groq-model',
      MUSE_ROUTER_API_KEYS: COLD_START_KEY,
      MUSE_UPSTREAM_MODEL: 'muse-spark-1.3'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  app.stderr.on('data', () => {});
  await waitForServer();

  const res = await postJson(`${BASE}/api/accounts`, {
    action: 'sync',
    id: 'acc_router_1',
    email: 'router@muse.ai',
    apiKey: ACCOUNT_KEY,
    cookies: { hatch_sess: 'router-test-session' },
    cookieString: 'hatch_sess=router-test-session',
    plan: 'Pro'
  }, { Authorization: `Bearer ${ACCOUNT_KEY}` });
  assert.equal(res.status, 200, 'account sync must succeed');
});

after(() => {
  if (app && !app.killed) app.kill('SIGTERM');
  if (upstream) upstream.close();
  if (gatewayMock) gatewayMock.close();
});

beforeEach(() => {
  state.failGateway = false;
  state.failMeta = false;
  state.failGroq = false;
  state.gatewayCalls = 0;
  state.metaCalls = 0;
  state.groqCalls = 0;
  state.lastMetaBody = null;
  state.lastGroqBody = null;
  state.lastGatewayBody = null;
});

test('1. missing key is rejected with 401 and no answer', async () => {
  const res = await chat({ model: 'muse-spark-1.1', messages: [{ role: 'user', content: '2+2 bằng mấy?' }] });
  const body = await res.json();
  assert.equal(res.status, 401);
  assert.equal(body.error.code, 'MISSING_API_KEY');
  assert.equal(body.choices, undefined);
});

test('2. unknown key is rejected with 401', async () => {
  const res = await chat({ model: 'muse-spark-1.1', messages: [{ role: 'user', content: 'hello' }] }, 'sk-muse-wrong-key');
  const body = await res.json();
  assert.equal(res.status, 401);
  assert.equal(body.error.code, 'INVALID_API_KEY');
  assert.equal(state.gatewayCalls + state.metaCalls + state.groqCalls, 0);
});

test('3. tier 1 answers through the saved Muse session', async () => {
  const res = await chat({ model: 'muse-spark-1.1', messages: [{ role: 'user', content: 'Xin chào' }] }, ACCOUNT_KEY);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.router.tier, 1);
  assert.equal(body.choices[0].message.content, 'MUSE_MOCK_ANSWER: Xin chào');
});

test('4. tier 1 failure falls back to Groq free tier first with real arithmetic text', async () => {
  state.failGateway = true;
  const res = await chat({ model: 'muse-spark-1.1', messages: [{ role: 'user', content: '2+2 bằng mấy?' }] }, ACCOUNT_KEY);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.router.tier, 2);
  assert.equal(body.router.provider, 'groq-free');
  assert.equal(state.metaCalls, 0, 'paid Meta API must not be called when free tier succeeds');
  assert.equal(body.choices[0].message.content, '4');
  assert.equal(body.router.attempts[0].tier, 1);
  assert.match(body.router.attempts[0].reason, /WebSocket/);
});

test('5. the answer follows the question (3+3 -> 6)', async () => {
  state.failGateway = true;
  const res = await chat({ model: 'muse-spark-1.1', messages: [{ role: 'user', content: '3+3 bằng mấy?' }] }, ACCOUNT_KEY);
  const body = await res.json();
  assert.equal(body.choices[0].message.content, '6');
});

test('6. a tools request bypasses the gateway, tries Groq free first, and returns OpenAI tool_calls', async () => {
  const res = await chat({
    model: 'muse-spark-1.3',
    messages: [{ role: 'user', content: 'Đọc file README.md' }],
    tools: [{
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a file from disk',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
      }
    }],
    tool_choice: 'auto'
  }, ACCOUNT_KEY);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(state.gatewayCalls, 0, 'tools must not be sent to the text-only gateway');
  assert.equal(state.groqCalls, 1, 'free Groq tier must be tried before paid Meta API');
  assert.equal(state.metaCalls, 0, 'paid Meta API must not be called when Groq succeeds');
  assert.equal(body.router.tier, 2);
  assert.equal(body.router.provider, 'groq-free');
  assert.equal(body.choices[0].finish_reason, 'tool_calls');
  const call = body.choices[0].message.tool_calls[0];
  assert.equal(call.type, 'function');
  assert.equal(call.function.name, 'read_file');
  assert.equal(JSON.parse(call.function.arguments).path, 'README.md');
  assert.equal(state.lastGroqBody.tool_choice, 'auto');
  assert.equal(state.lastGroqBody.tools[0].function.name, 'read_file');
});

test('7. streaming a tools request emits SSE tool_calls deltas', async () => {
  const res = await chat({
    model: 'muse-spark-1.3',
    stream: true,
    messages: [{ role: 'user', content: 'Đọc file README.md' }],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }]
  }, ACCOUNT_KEY);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const text = await res.text();
  assert.match(text, /"tool_calls"/);
  assert.match(text, /"name":"read_file"/);
  assert.match(text, /"finish_reason":"tool_calls"/);
  assert.match(text, /data: \[DONE\]/);
});

test('8. streaming a normal request pipes upstream content chunks', async () => {
  state.failGateway = true;
  const res = await chat({
    model: 'muse-spark-1.1',
    stream: true,
    messages: [{ role: 'user', content: 'ping' }]
  }, ACCOUNT_KEY);
  assert.equal(res.status, 200);
  const events = parseSse(await res.text());
  const contentChunks = events
    .map(event => event.choices?.[0]?.delta?.content)
    .filter(Boolean);
  assert.ok(contentChunks.length >= 2, `expected at least 2 content chunks, got ${contentChunks.length}`);
  assert.equal(contentChunks.join(''), 'UPSTREAM_ECHO(test-groq-model): ping');
});

test('9. free tiers failing falls back to paid Meta Model API', async () => {
  state.failGateway = true;
  state.failGroq = true;
  const res = await chat({ model: 'muse-spark-1.1', messages: [{ role: 'user', content: 'ping' }] }, ACCOUNT_KEY);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.router.tier, 3);
  assert.equal(body.router.provider, 'meta-model-api');
  assert.equal(state.lastMetaBody.model, 'muse-spark-1.1');
  assert.match(body.choices[0].message.content, /UPSTREAM_ECHO/);
});

test('10. every tier failing returns 502 with per-tier reasons and no invented answer', async () => {
  state.failGateway = true;
  state.failMeta = true;
  state.failGroq = true;
  const res = await chat({ model: 'muse-spark-1.1', messages: [{ role: 'user', content: 'hello' }] }, ACCOUNT_KEY);
  const body = await res.json();
  assert.equal(res.status, 502);
  assert.equal(body.error.code, 'ALL_UPSTREAMS_FAILED');
  assert.equal(body.choices, undefined);
  assert.equal(body.error.attempts.length, 3);
  assert.deepEqual(body.error.attempts.map(a => a.tier), [1, 2, 3]);
  assert.deepEqual(body.error.attempts.map(a => a.provider), ['muse-gateway', 'groq-free', 'meta-model-api']);
});

test('11. an environment key authenticates after a cold start (empty account pool)', async () => {
  state.failGateway = true;
  const res = await chat({ model: 'muse-spark-1.1', messages: [{ role: 'user', content: 'cold start' }] }, COLD_START_KEY);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.router.tier, 2);
  assert.equal(body.router.provider, 'groq-free');
});

test('12. reasoning-model parameters rejected by Meta are stripped before forwarding', async () => {
  state.failGateway = true;
  state.failGroq = true;
  const res = await chat({
    model: 'muse-spark-1.3',
    stop: ['\n\n'],
    logprobs: true,
    top_logprobs: 3,
    logit_bias: { 123: 1 },
    messages: [{ role: 'user', content: 'hi' }]
  }, ACCOUNT_KEY);
  assert.equal(res.status, 200);
  assert.equal(state.lastMetaBody.stop, undefined);
  assert.equal(state.lastMetaBody.logprobs, undefined);
  assert.equal(state.lastMetaBody.top_logprobs, undefined);
  assert.equal(state.lastMetaBody.logit_bias, undefined);
});

test('13. a persona sends its system prompt and coding temperature to the upstream', async () => {
  state.failGateway = true;
  state.failGroq = true;
  const res = await chat({ model: 'muse-coder', messages: [{ role: 'user', content: 'Viết hàm cộng' }] }, ACCOUNT_KEY);
  assert.equal(res.status, 200);
  assert.equal(state.lastMetaBody.messages[0].role, 'system');
  assert.match(state.lastMetaBody.messages[0].content, /Senior Software Architect/);
  assert.equal(state.lastMetaBody.temperature, 0.1);
  assert.equal(state.lastMetaBody.model, 'muse-spark-1.3');
});
