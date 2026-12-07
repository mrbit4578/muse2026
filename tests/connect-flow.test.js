// End-to-end checks for the connect flow: cookie session -> API key -> OpenAI endpoints.
// Run with: node --test tests/connect-flow.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startMockMuseGateway } = require('./mock-muse-gateway');

const PORT = Number(process.env.CONNECT_TEST_PORT || 3199);
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = path.join(__dirname, '..');
const EMAIL = 'owner@muse.ai';
const COOKIES = 'hatch_sess=test-sess-1; hatch_gw=test-gw-1; hatch_vml=test-vml-1; hatch_native_auth_device=test-dev-1';

let server;
let gatewayMock;

async function waitForServer(timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`${BASE}/`);
      if (res.ok) return;
    } catch (err) {
      // not listening yet
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`server did not start on ${PORT}`);
}

// Local mock of the real Muse gateway (auth + Noise WebSocket + protobuf):
// this suite never depends on the internet.
async function startGatewayMock() {
  gatewayMock = await startMockMuseGateway();
}

function postJson(url, body, headers = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
}

before(async () => {
  await startGatewayMock();
  server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'muse-connect-data-')),
      MUSE_API_BASE_URL: gatewayMock.apiBase,
      MUSE_GATEWAY_WS_BASE: gatewayMock.wsBase,
      MUSE_GATEWAY_POLL_MS: '50',
      MUSE_GATEWAY_QUIET_MS: '100',
      MUSE_GATEWAY_WAIT_MS: '3000',
      MUSE_GATEWAY_AUTH_TIMEOUT_MS: '3000',
      MUSE_GATEWAY_HANDSHAKE_TIMEOUT_MS: '3000',
      MUSE_GATEWAY_REQUEST_TIMEOUT_MS: '3000'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stderr.on('data', () => {});
  await waitForServer();
});

after(() => {
  if (server && !server.killed) server.kill('SIGTERM');
  if (gatewayMock) gatewayMock.close();
});

test('1. empty cookie submission is rejected with a readable error', async () => {
  const res = await postJson(`${BASE}/api/auth/extract-session`, { cookieString: '' });
  const body = await res.json();
  assert.equal(res.status, 400);
  assert.equal(body.success, false);
  assert.equal(body.code, 'NO_COOKIES');
  assert.match(body.error, /cookie/i);
  assert.match(body.hint, /muse\.ai/);
});

test('2. cookies without hatch_sess issue a key but are not marked live', async () => {
  const res = await postJson(`${BASE}/api/auth/extract-session`, {
    cookieString: 'some_cookie=1; other=2',
    email: 'partial@muse.ai'
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.success, true);
  assert.equal(body.liveVerified, false);
  assert.equal(body.account.status, 'Đã kết nối (thiếu hatch_sess)');
  assert.ok(body.warning, 'a warning must explain the missing hatch_sess');
  assert.deepEqual(body.tokens, {
    hatch_sess: null,
    hatch_gw: null,
    hatch_vml: null,
    hatch_native_auth_device: null
  });
});

test('3. a real hatch session issues a Live key', async () => {
  const res = await postJson(`${BASE}/api/auth/extract-session`, {
    cookieString: COOKIES,
    email: EMAIL,
    plan: 'Pro / Unlimited'
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.success, true);
  assert.equal(body.liveVerified, true);
  assert.match(body.apiKey, /^sk-muse-[0-9a-f]{36}$/);
  assert.equal(body.account.email, EMAIL);
  assert.equal(body.account.status, 'Live (Trình duyệt Chrome)');
  assert.equal(body.tokens.hatch_sess, 'test-sess-1');
  assert.equal(body.baseUrl, `${BASE}/v1`);
});

test('4. reconnecting the same account returns the same key (idempotent)', async () => {
  const first = await (await postJson(`${BASE}/api/auth/extract-session`, { cookieString: COOKIES, email: EMAIL })).json();
  const second = await (await postJson(`${BASE}/api/auth/extract-session`, { cookieString: COOKIES, email: EMAIL })).json();
  assert.equal(first.apiKey, second.apiKey);
  assert.equal(first.accountId, second.accountId);
});

test('5. the account pool lists the connected account', async () => {
  const issued = await (await postJson(`${BASE}/api/auth/extract-session`, { cookieString: COOKIES, email: EMAIL })).json();

  const anonymous = await (await fetch(`${BASE}/api/accounts`)).json();
  assert.equal(anonymous.success, true);
  assert.equal(anonymous.authenticated, false);
  const masked = anonymous.accounts.find(a => a.id === issued.accountId);
  assert.ok(masked, 'connected account must be listed');
  assert.equal(masked.email.includes('***'), true);
  assert.equal(masked.apiKey, undefined);

  const authed = await (await fetch(`${BASE}/api/accounts`, {
    headers: { Authorization: `Bearer ${issued.apiKey}` }
  })).json();
  assert.equal(authed.authenticated, true);
  const account = authed.accounts.find(a => a.id === issued.accountId);
  assert.equal(account.email, EMAIL);
  assert.equal(account.apiKey, issued.apiKey);
  assert.equal(account.liveVerified, true);
  assert.equal(account.connected, true);
});

test('6. status resolves a valid key', async () => {
  const issued = await (await postJson(`${BASE}/api/auth/extract-session`, { cookieString: COOKIES, email: EMAIL })).json();
  const res = await fetch(`${BASE}/api/auth/status`, { headers: { Authorization: `Bearer ${issued.apiKey}` } });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.authenticated, true);
  assert.equal(body.keyValid, true);
  assert.equal(body.email, EMAIL);
  assert.equal(body.liveVerified, true);
});

test('7. status does not answer for an unknown key', async () => {
  const res = await fetch(`${BASE}/api/auth/status`, { headers: { Authorization: 'Bearer sk-muse-unknown' } });
  const body = await res.json();
  assert.equal(res.status, 401);
  assert.equal(body.authenticated, false);
  assert.equal(body.keyValid, false);
  assert.equal(body.code, 'INVALID_KEY');
  assert.equal(body.email, undefined, 'must not leak another account');
});

test('8. CORS preflight from muse.ai is allowed', async () => {
  const res = await fetch(`${BASE}/api/auth/extract-session`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://muse.ai',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type'
    }
  });
  assert.ok(res.status === 200 || res.status === 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
});

test('9. /v1/models exposes muse-spark-1.1', async () => {
  const body = await (await fetch(`${BASE}/v1/models`)).json();
  const ids = body.data.map(m => m.id);
  assert.ok(ids.includes('muse-spark-1.1'), `muse-spark-1.1 missing from ${ids.join(', ')}`);
});

test('10. /v1/chat/completions answers with the issued key through the session relay', async () => {
  const issued = await (await postJson(`${BASE}/api/auth/extract-session`, { cookieString: COOKIES, email: EMAIL })).json();
  const res = await postJson(`${BASE}/v1/chat/completions`, {
    model: 'muse-spark-1.1',
    messages: [{ role: 'user', content: 'Xin chào, bạn là ai?' }]
  }, { Authorization: `Bearer ${issued.apiKey}` });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.model, 'muse-spark-1.1');
  assert.ok(body.choices && body.choices.length > 0);
  // The text must come from the upstream, not from a canned reply inside the router.
  assert.equal(body.choices[0].message.content, 'MUSE_MOCK_ANSWER: Xin chào, bạn là ai?');
  assert.equal(body.router.tier, 1);
});

test('10b. /v1/chat/completions rejects a missing key instead of answering as guest', async () => {
  const res = await postJson(`${BASE}/v1/chat/completions`, {
    model: 'muse-spark-1.1',
    messages: [{ role: 'user', content: 'Xin chào' }]
  });
  const body = await res.json();
  assert.equal(res.status, 401);
  assert.equal(body.error.code, 'MISSING_API_KEY');
  assert.equal(body.choices, undefined);
});

// ----------------------------------------------------------------
// Console snippet: the code produced by buildMuseConnectCode() must
// refuse to run outside muse.ai and explain the failure in Vietnamese.
// ----------------------------------------------------------------
function loadSnippetFunction() {
  const source = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  const signature = /function museConnectSnippet\([^)]*\) \{/.exec(source);
  const start = signature ? signature.index : -1;
  const end = source.indexOf('function buildMuseConnectCode', start);
  assert.ok(start > -1 && end > start, 'museConnectSnippet must exist in public/app.js');
  const fnSource = source.slice(start, end);
  return new Function(`${fnSource}\nreturn museConnectSnippet;`)();
}

function makeDom() {
  const nodes = [];
  const body = {
    appendChild(el) { nodes.push(el); }
  };
  const doc = {
    cookie: COOKIES,
    body,
    getElementById(id) { return nodes.find(n => n.id === id) || null; },
    createElement() {
      const el = {
        id: '',
        style: { cssText: '' },
        children: [],
        textContent: '',
        onclick: null,
        appendChild(child) { this.children.push(child); },
        remove() { const i = nodes.indexOf(this); if (i >= 0) nodes.splice(i, 1); },
        set innerHTML(value) { this._html = value; },
        get innerHTML() { return this._html || ''; }
      };
      return el;
    }
  };
  return { doc, nodes };
}

function runSnippet(origin, fetchImpl, gateway = 'http://127.0.0.1:3199') {
  const snippet = loadSnippetFunction();
  const { doc, nodes } = makeDom();
  const runner = new Function(
    'gateway', 'autoRedirect', 'location', 'document', 'fetch', 'navigator', 'window', 'localStorage', 'sessionStorage', 'setTimeout', 'clearTimeout', 'AbortController', 'console',
    `(${snippet.toString()})(gateway, autoRedirect);`
  );
  runner(gateway, false, { origin }, doc, fetchImpl, {}, {}, { getItem: () => null }, { getItem: () => null }, setTimeout, clearTimeout, AbortController, console);
  return { nodes };
}

const ticks = (ms = 50) => new Promise(r => setTimeout(r, ms));

test('11. snippet on the wrong origin never fetches and explains where to run it', async () => {
  let fetched = 0;
  const { nodes } = runSnippet('chrome://new-tab-page', async () => { fetched++; throw new Error('must not fetch'); });
  await ticks(80);
  assert.equal(fetched, 0, 'snippet must not call fetch outside muse.ai');
  const panel = nodes.find(n => n.id === 'muse-connect-panel');
  assert.ok(panel, 'a panel must be shown');
  assert.match(panel.innerHTML, /sai trang/);
  assert.match(panel.innerHTML, /chrome:\/\/new-tab-page/);
  assert.match(panel.innerHTML, /muse\.ai/);
});

test('12. snippet reports a gateway network failure in Vietnamese, not just "Failed to fetch"', async () => {
  const fetchImpl = async (url) => {
    if (String(url).startsWith('/api/session') || String(url).startsWith('/api/falco')) {
      return { ok: true, status: 200, json: async () => ({}) };
    }
    throw new TypeError('Failed to fetch');
  };
  const { nodes } = runSnippet('https://muse.ai', fetchImpl);
  await ticks(80);
  const panel = nodes.find(n => n.id === 'muse-connect-panel');
  assert.ok(panel, 'a panel must be shown');
  assert.match(panel.innerHTML, /Không kết nối được router/);
  assert.match(panel.innerHTML, /Failed to fetch/);
  assert.match(panel.innerHTML, /Dán Cookie/);
});

test('13. snippet posts the real cookie string and renders the returned key', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).startsWith('/api/session')) return { ok: true, status: 200, json: async () => ({ vm_state: 'RUNNING' }) };
    if (String(url).startsWith('/api/falco')) return { ok: true, status: 200, json: async () => ({ user: { identifier: 'u1', email: 'u1@muse.ai' } }) };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        apiKey: 'sk-muse-test-only-placeholder',
        account: { email: 'u1@muse.ai', status: 'Live (phiên Muse)' },
        warning: null
      })
    };
  };
  const { nodes } = runSnippet('https://muse.ai', fetchImpl);
  await ticks(80);

  const extractCall = calls.find(c => c.url.endsWith('/api/auth/extract-session'));
  assert.ok(extractCall, 'extract-session must be called');
  const payload = JSON.parse(extractCall.options.body);
  assert.equal(payload.cookieString, COOKIES);
  assert.equal(payload.email, 'u1@muse.ai');

  const panel = nodes.find(n => n.id === 'muse-connect-panel');
  assert.ok(panel, 'a panel must be shown');
  const keyNode = panel.children.find(c => c.textContent === 'sk-muse-test-only-placeholder');
  assert.ok(keyNode, 'the issued key must be rendered');
  const panelText = panel.children.map(c => c.textContent).join(' | ');
  assert.match(panelText, /Đã kết nối và cấp API key/);
  assert.match(panelText, /u1@muse\.ai/);
});
