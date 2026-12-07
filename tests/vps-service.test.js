// Checks that the router runs as a long-lived Node service:
// durable DATA_DIR accounts across restarts, dynamic config, default port 3210.
// Run with: node --test tests/vps-service.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { startMockMuseGateway } = require('./mock-muse-gateway');

const ROOT = path.join(__dirname, '..');
const ACCOUNT_KEY = 'sk-muse-vps-persist-key-0001';
const ACCOUNT_EMAIL = 'vps@muse.ai';

let gateway;

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

function portIsFree(port) {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

// Mock of the real Muse gateway protocol (auth + Noise WebSocket + protobuf).
async function startGatewayMock() {
  gateway = await startMockMuseGateway();
}

function baseEnv(dataDir, extra = {}) {
  return {
    ...process.env,
    DATA_DIR: dataDir,
    MUSE_API_BASE_URL: gateway.apiBase,
    MUSE_GATEWAY_WS_BASE: gateway.wsBase,
    MUSE_GATEWAY_POLL_MS: '50',
    MUSE_GATEWAY_QUIET_MS: '100',
    MUSE_GATEWAY_WAIT_MS: '3000',
    MUSE_GATEWAY_AUTH_TIMEOUT_MS: '3000',
    MUSE_GATEWAY_HANDSHAKE_TIMEOUT_MS: '3000',
    MUSE_GATEWAY_REQUEST_TIMEOUT_MS: '3000',
    MODEL_API_KEY: '',
    GROQ_API_KEY: '',
    MUSE_ROUTER_API_KEYS: '',
    ...extra
  };
}

async function waitFor(url, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch (_) { /* not listening yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`server did not start: ${url}`);
}

async function startServer(options) {
  const env = baseEnv(options.dataDir, options.env || {});
  if (options.port !== undefined) env.PORT = String(options.port);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stderr.on('data', () => {});
  child.stdout.on('data', () => {});
  await waitFor(`http://127.0.0.1:${options.port}/api/config`);
  return child;
}

function stopServer(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
    setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 6000).unref();
  });
}

function postJson(url, body, headers = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
}

async function syncAccount(base) {
  const res = await postJson(`${base}/api/accounts`, {
    action: 'sync',
    id: 'acc_vps_1',
    email: ACCOUNT_EMAIL,
    apiKey: ACCOUNT_KEY,
    cookies: { hatch_sess: 'vps-session-cookie' },
    cookieString: 'hatch_sess=vps-session-cookie',
    plan: 'Pro',
    quota: { total: 1000, used: 0, remaining: 1000 }
  }, { Authorization: `Bearer ${ACCOUNT_KEY}` });
  assert.equal(res.status, 200, 'account sync must succeed');
}

before(async () => {
  await startGatewayMock();
});

after(() => {
  if (gateway) gateway.close();
});

test('1. /config.js and /api/config default to same origin and index.html loads config first', async () => {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-vps-config-'));
  const server = await startServer({ port, dataDir });
  try {
    const configJs = await (await fetch(`http://127.0.0.1:${port}/config.js`)).text();
    assert.equal(configJs.trim(), 'window.MUSE_ROUTER_URL = "";');

    const config = await (await fetch(`http://127.0.0.1:${port}/api/config`)).json();
    assert.equal(config.routerUrl, '');

    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.ok(html.includes('src="config.js"'), 'index.html must load config.js');
    assert.ok(html.indexOf('src="config.js"') < html.indexOf('src="app.js"'), 'config.js must load before app.js');
  } finally {
    await stopServer(server);
  }
});

test('2. NEXT_PUBLIC_ROUTER_URL is served to the UI without touching frontend code', async () => {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-vps-config-env-'));
  const server = await startServer({
    port,
    dataDir,
    env: { NEXT_PUBLIC_ROUTER_URL: 'https://router.example.test/' }
  });
  try {
    const configJs = await (await fetch(`http://127.0.0.1:${port}/config.js`)).text();
    assert.ok(configJs.includes('https://router.example.test"'), configJs);

    const config = await (await fetch(`http://127.0.0.1:${port}/api/config`)).json();
    assert.equal(config.routerUrl, 'https://router.example.test');
  } finally {
    await stopServer(server);
  }
});

test('3. accounts, cookies and quota survive a SIGTERM restart', async () => {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-vps-persist-'));
  const base = `http://127.0.0.1:${port}`;

  const first = await startServer({ port, dataDir });
  try {
    await syncAccount(base);

    const storeFile = path.join(dataDir, 'accounts.json');
    assert.ok(fs.existsSync(storeFile), 'accounts.json must be written on sync');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(storeFile).mode & 0o777, 0o600, 'accounts.json must be 0600');
    }
    const saved = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    assert.equal(saved.accounts[0].email, ACCOUNT_EMAIL);

    const chatRes = await postJson(`${base}/v1/chat/completions`, {
      model: 'muse-spark-1.1',
      messages: [{ role: 'user', content: 'restart me' }]
    }, { Authorization: `Bearer ${ACCOUNT_KEY}` });
    const chat = await chatRes.json();
    assert.equal(chatRes.status, 200);
    assert.equal(chat.choices[0].message.content, 'MUSE_MOCK_ANSWER: restart me');

    const afterChat = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    assert.ok(afterChat.accounts[0].quota.used > 0, 'quota usage must be persisted');
  } finally {
    await stopServer(first);
  }

  const second = await startServer({ port, dataDir });
  try {
    const pool = await (await fetch(`${base}/api/accounts`, {
      headers: { Authorization: `Bearer ${ACCOUNT_KEY}` }
    })).json();
    const restored = pool.accounts.find(account => account.email === ACCOUNT_EMAIL);
    assert.ok(restored, 'account must be restored after restart');
    assert.equal(restored.apiKey, ACCOUNT_KEY);

    const chatRes = await postJson(`${base}/v1/chat/completions`, {
      model: 'muse-spark-1.1',
      messages: [{ role: 'user', content: 'still here?' }]
    }, { Authorization: `Bearer ${ACCOUNT_KEY}` });
    assert.equal(chatRes.status, 200);
    const chat = await chatRes.json();
    assert.equal(chat.choices[0].message.content, 'MUSE_MOCK_ANSWER: still here?');
  } finally {
    await stopServer(second);
  }
});

test('4. an empty DATA_DIR starts with an empty pool and rejects the old key', async () => {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-vps-empty-'));
  const server = await startServer({ port, dataDir });
  try {
    const pool = await (await fetch(`http://127.0.0.1:${port}/api/accounts`)).json();
    assert.equal(pool.accounts.length, 0);

    const res = await postJson(`http://127.0.0.1:${port}/v1/chat/completions`, {
      model: 'muse-spark-1.1',
      messages: [{ role: 'user', content: 'hello' }]
    }, { Authorization: `Bearer ${ACCOUNT_KEY}` });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'INVALID_API_KEY');
  } finally {
    await stopServer(server);
  }
});

test('5. the standalone service listens on 3210 when PORT is not set', async (t) => {
  if (!(await portIsFree(3210))) {
    t.skip('port 3210 is already in use on this machine');
    return;
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-vps-port-'));
  const env = baseEnv(dataDir);
  delete env.PORT;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stderr.on('data', () => {});
  child.stdout.on('data', () => {});
  try {
    await waitFor('http://127.0.0.1:3210/api/config');
    const res = await fetch('http://127.0.0.1:3210/v1/models');
    assert.equal(res.status, 200);
  } finally {
    await stopServer(child);
  }
});

test('4. DELETE with the owner Bearer and a JSON body removes the account', async (t) => {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-vps-delete-'));
  const server = await startServer({ port, dataDir });
  const base = `http://127.0.0.1:${port}`;
  try {
    const sync = await postJson(`${base}/api/accounts`, {
      action: 'sync',
      id: 'acc_del_1',
      email: ACCOUNT_EMAIL,
      apiKey: ACCOUNT_KEY
    }, { Authorization: `Bearer ${ACCOUNT_KEY}` });
    assert.equal(sync.status, 200);

    const del = await fetch(`${base}/api/accounts`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ACCOUNT_KEY}` },
      body: JSON.stringify({ id: 'acc_del_1' })
    });
    assert.equal(del.status, 200);
    assert.equal((await del.json()).success, true, 'DELETE body must be parsed over HTTP');

    // The deleted key is no longer in the pool, so an authenticated read is now
    // a 401; the anonymous masked view shows an empty pool.
    const pool = await (await fetch(`${base}/api/accounts`)).json();
    assert.equal(pool.count, 0);
  } finally {
    await stopServer(server);
  }
});
