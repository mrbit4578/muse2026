'use strict';
// GET /api/accounts must never hand out a full apiKey or email without proof.
// This file runs in its own process (node --test), so it can point DATA_DIR at
// a throwaway pool before the handler hydrates.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-accounts-auth-'));
process.env.DATA_DIR = dataDir;

const ALICE_KEY = 'sk-muse-' + 'a1b2c3d4'.repeat(4) + 'abcd';
const BOB_KEY = 'sk-muse-' + '9f8e7d6c'.repeat(4) + 'beef';
const ALICE = {
  id: 'acc_alice',
  email: 'alice@muse.ai',
  apiKey: ALICE_KEY,
  plan: 'Pro / Unlimited',
  status: 'Live (Trình duyệt Chrome)',
  liveVerified: true,
  connected: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  lastActive: '2026-12-06T10:00:00.000Z',
  cookies: { hatch_sess: 'session-secret-alice' }
};
const BOB = {
  id: 'acc_bob',
  email: 'meta_1401136416407282@muse.ai',
  apiKey: BOB_KEY,
  status: 'Sẵn sàng',
  liveVerified: false,
  connected: true,
  createdAt: '2026-12-02T00:00:00.000Z',
  cookies: { hatch_sess: 'session-secret-bob' }
};

fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({ accounts: [ALICE, BOB] }), { mode: 0o600 });

const handler = require('../api/accounts');

function call(method, options = {}) {
  const req = {
    method,
    url: '/api/accounts',
    headers: options.headers || {},
    query: {},
    body: options.body || {},
    on: () => {}
  };
  const resData = { statusCode: 200, headers: {}, body: null };
  const res = {
    setHeader: (k, v) => { resData.headers[k] = v; },
    status: (code) => { resData.statusCode = code; return res; },
    json: (obj) => { resData.body = obj; return res; },
    end: () => res
  };
  return handler(req, res).then(() => resData);
}

test('unauthenticated GET returns masks only', async () => {
  const res = await call('GET');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.authenticated, false);
  assert.equal(res.body.count, 2);

  const raw = JSON.stringify(res.body);
  assert.equal(raw.includes(ALICE_KEY), false, 'full key must not be in the body');
  assert.equal(raw.includes(BOB_KEY), false, 'full key must not be in the body');
  assert.equal(raw.includes('alice@muse.ai'), false, 'full email must not be in the body');
  assert.equal(raw.includes('1401136416407282'), false, 'meta identifier must not be in the body');
  assert.equal(raw.includes('session-secret'), false, 'cookies must never be returned');

  for (const account of res.body.accounts) {
    assert.equal(account.apiKey, undefined);
    assert.equal(account.masked, true);
    assert.match(account.email, /^.{2}\*\*\*@/);
    assert.match(account.apiKeyPreview, /^sk-muse-[0-9a-f]{8}\.\.\.$/);
  }
});

test('a valid Bearer key returns that account in full and nothing else', async () => {
  const res = await call('GET', { headers: { Authorization: `Bearer ${ALICE_KEY}` } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.authenticated, true);

  const alice = res.body.accounts.find(a => a.id === ALICE.id);
  const bob = res.body.accounts.find(a => a.id === BOB.id);
  assert.equal(alice.email, 'alice@muse.ai');
  assert.equal(alice.apiKey, ALICE_KEY);
  assert.equal(alice.masked, false);
  assert.equal(bob.apiKey, undefined);
  assert.equal(bob.email.includes('***'), true);
  assert.equal(JSON.stringify(res.body).includes(BOB_KEY), false);
});

test('a wrong or malformed Bearer key is rejected with 401', async () => {
  const wrong = await call('GET', { headers: { Authorization: 'Bearer sk-muse-not-a-real-key' } });
  assert.equal(wrong.statusCode, 401);
  assert.equal(wrong.body.success, false);
  assert.equal(wrong.body.code, 'UNAUTHORIZED');

  const malformed = await call('GET', { headers: { Authorization: 'Basic dXNlcjpwYXNz' } });
  assert.equal(malformed.statusCode, 401);
  assert.equal(malformed.body.code, 'UNAUTHORIZED');

  const empty = await call('GET', { headers: { Authorization: 'Bearer ' } });
  assert.equal(empty.statusCode, 401);
});

test('CORS stays open by default and follows MUSE_ALLOWED_ORIGINS when set', async () => {
  const open = await call('GET');
  assert.equal(open.headers['Access-Control-Allow-Origin'], '*');
  assert.match(open.headers['Access-Control-Allow-Headers'], /Authorization/);

  process.env.MUSE_ALLOWED_ORIGINS = 'https://muse.example, https://dashboard.example';
  try {
    const allowed = await call('GET', { headers: { origin: 'https://muse.example' } });
    assert.equal(allowed.headers['Access-Control-Allow-Origin'], 'https://muse.example');
    assert.equal(allowed.headers.Vary, 'Origin');

    const blocked = await call('GET', { headers: { Origin: 'https://evil.example' } });
    assert.equal(blocked.headers['Access-Control-Allow-Origin'], undefined);
  } finally {
    delete process.env.MUSE_ALLOWED_ORIGINS;
  }
});

test('OPTIONS preflight is answered without touching the pool', async () => {
  const res = await call('OPTIONS', { headers: { Origin: 'https://muse.example' } });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['Access-Control-Allow-Methods'], /GET/);
});
