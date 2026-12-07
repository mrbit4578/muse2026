'use strict';
// POST /api/accounts check/check_all must be owner-only and must never create
// or overwrite records from the request body; POST /api/accounts and
// POST /api/auth/extract-session are rate limited per IP.
// Runs in its own process (node --test) with a throwaway DATA_DIR.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-check-lock-'));
process.env.DATA_DIR = dataDir;

const ALICE_KEY = 'sk-muse-' + 'a1b2c3d4'.repeat(4) + 'abcd';
const BOB_KEY = 'sk-muse-' + '9f8e7d6c'.repeat(4) + 'beef';
const EVE_KEY = 'sk-muse-' + '11223344'.repeat(4) + 'ffff';
const ALICE = {
  id: 'acc_alice',
  email: 'alice@muse.ai',
  apiKey: ALICE_KEY,
  plan: 'Pro / Unlimited',
  status: 'Live (Trình duyệt Chrome)',
  liveVerified: true,
  connected: true,
  cookies: { hatch_sess: 'session-secret-alice' },
  cookieString: 'hatch_sess=session-secret-alice'
};
const BOB = {
  id: 'acc_bob',
  email: 'meta_1401136416407282@muse.ai',
  apiKey: BOB_KEY,
  status: 'Sẵn sàng',
  liveVerified: false,
  connected: true,
  cookies: { hatch_sess: 'session-secret-bob' },
  cookieString: 'hatch_sess=session-secret-bob'
};

fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({ accounts: [ALICE, BOB] }), { mode: 0o600 });

// Never touch the real muse.ai from a test.
const realFetch = global.fetch;
const fetchCalls = [];
global.fetch = async (url) => {
  fetchCalls.push(String(url));
  return {
    ok: true,
    status: 200,
    json: async () => ({ vm_state: 'RUNNING', quota: { remaining: 777 } })
  };
};

const rateLimit = require('../api/lib/rate-limit');
const accountsHandler = require('../api/accounts');
const extractHandler = require('../api/auth/extract-session');

function makeRes() {
  const data = { statusCode: 200, headers: {}, body: null };
  const res = {
    setHeader: (k, v) => { data.headers[k] = v; },
    status: (code) => { data.statusCode = code; return res; },
    json: (obj) => { data.body = obj; return res; },
    end: () => res
  };
  return { res, data };
}

async function postAccount(body, options = {}) {
  const { res, data } = makeRes();
  const req = {
    method: 'POST',
    url: '/api/accounts',
    headers: {
      'x-forwarded-for': options.ip || '10.10.0.1',
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {})
    },
    query: {},
    body,
    on: () => {}
  };
  await accountsHandler(req, res);
  return data;
}

async function postExtract(body, options = {}) {
  const { res, data } = makeRes();
  const req = {
    method: 'POST',
    url: '/api/auth/extract-session',
    headers: {
      'x-forwarded-for': options.ip || '10.10.9.9',
      'content-type': 'application/json'
    },
    query: {},
    body,
    on: () => {}
  };
  await extractHandler(req, res);
  return data;
}

function pool() {
  const map = global.__MUSE_ACCOUNTS;
  return {
    size: new Set(map.values()).size,
    alice: map.get('acc_alice'),
    bob: map.get('acc_bob')
  };
}

test.after(() => {
  global.fetch = realFetch;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('check with no Authorization is 401 and the pool is untouched', async () => {
  rateLimit.reset();
  const before = JSON.stringify([...global.__MUSE_ACCOUNTS.values()]);
  const out = await postAccount({ action: 'check', id: 'acc_alice', apiKey: ALICE_KEY }, { ip: '10.10.0.2' });
  assert.equal(out.statusCode, 401);
  assert.equal(out.body.code, 'UNAUTHORIZED');
  assert.equal(JSON.stringify([...global.__MUSE_ACCOUNTS.values()]), before);
  assert.equal(pool().size, 2);
});

test('check with a mismatched Bearer is 401 and writes nothing', async () => {
  const bobBefore = JSON.stringify(global.__MUSE_ACCOUNTS.get('acc_bob'));
  const out = await postAccount(
    { action: 'check', id: 'acc_bob', apiKey: BOB_KEY, cookieString: 'hatch_sess=stolen' },
    { token: ALICE_KEY, ip: '10.10.0.3' }
  );
  assert.equal(out.statusCode, 401);
  assert.equal(out.body.code, 'UNAUTHORIZED');
  assert.equal(JSON.stringify(global.__MUSE_ACCOUNTS.get('acc_bob')), bobBefore);
});

test('check without an apiKey in the body is 401 (no blind check)', async () => {
  const out = await postAccount(
    { action: 'check', id: 'acc_alice', email: 'alice@muse.ai' },
    { token: ALICE_KEY, ip: '10.10.0.4' }
  );
  assert.equal(out.statusCode, 401);
  assert.equal(out.body.code, 'UNAUTHORIZED');
});

test('check with the owner Bearer returns 200 and refreshes live metrics only', async () => {
  const out = await postAccount(
    {
      action: 'check',
      id: 'acc_alice',
      apiKey: ALICE_KEY,
      cookies: { hatch_sess: 'attacker-cookie' },
      cookieString: 'hatch_sess=attacker-cookie',
      plan: 'Hacked',
      quota: { total: 1, used: 1, remaining: 0 }
    },
    { token: ALICE_KEY, ip: '10.10.0.5' }
  );
  assert.equal(out.statusCode, 200);
  assert.equal(out.body.success, true);
  assert.equal(out.body.mode, 'single');
  assert.equal(out.body.account.isLive, true);

  const alice = global.__MUSE_ACCOUNTS.get('acc_alice');
  assert.equal(alice.cookieString, 'hatch_sess=session-secret-alice', 'body cookies must not overwrite the record');
  assert.equal(alice.plan, 'Pro / Unlimited', 'body plan must not overwrite the record');
  assert.equal(alice.quota, undefined, 'body quota must not be written onto the record');
  assert.ok(alice.lastChecked, 'live check timestamp is refreshed');
});

test('check with own key but another record id is 401 and that record is untouched', async () => {
  const bobBefore = JSON.stringify(global.__MUSE_ACCOUNTS.get('acc_bob'));
  const out = await postAccount(
    { action: 'check', id: 'acc_bob', apiKey: ALICE_KEY },
    { token: ALICE_KEY, ip: '10.10.0.6' }
  );
  assert.equal(out.statusCode, 401);
  assert.equal(out.body.code, 'UNAUTHORIZED');
  assert.equal(JSON.stringify(global.__MUSE_ACCOUNTS.get('acc_bob')), bobBefore);
  assert.equal(pool().size, 2, 'no record is created');
});

test('a key outside the pool cannot create a record through check', async () => {
  const sizeBefore = pool().size;
  const out = await postAccount(
    { action: 'check', id: 'acc_eve', apiKey: EVE_KEY, email: 'eve@muse.ai' },
    { token: EVE_KEY, ip: '10.10.0.7' }
  );
  assert.equal(out.statusCode, 401);
  assert.equal(pool().size, sizeBefore);
  assert.equal(global.__MUSE_ACCOUNTS.get('eve@muse.ai'), undefined);
});

test('check_all without Authorization is 401 and touches no record', async () => {
  const before = JSON.stringify([...global.__MUSE_ACCOUNTS.values()]);
  const out = await postAccount({ action: 'check_all', accounts: [ALICE, BOB] }, { ip: '10.10.0.8' });
  assert.equal(out.statusCode, 401);
  assert.equal(out.body.code, 'UNAUTHORIZED');
  assert.equal(JSON.stringify([...global.__MUSE_ACCOUNTS.values()]), before);
});

test('check_all with an unknown Bearer is 401 and touches no record', async () => {
  const before = JSON.stringify([...global.__MUSE_ACCOUNTS.values()]);
  const out = await postAccount(
    { action: 'check_all', accounts: [ALICE, BOB] },
    { token: 'sk-muse-not-in-pool', ip: '10.10.0.9' }
  );
  assert.equal(out.statusCode, 401);
  assert.equal(JSON.stringify([...global.__MUSE_ACCOUNTS.values()]), before);
});

test('check_all with the owner Bearer checks the pool but only persists own records', async () => {
  const bobBefore = JSON.stringify(global.__MUSE_ACCOUNTS.get('acc_bob'));
  const out = await postAccount(
    {
      action: 'check_all',
      accounts: [
        { id: 'acc_alice', email: 'alice@muse.ai', apiKey: ALICE_KEY },
        { id: 'acc_bob', email: 'meta_1401136416407282@muse.ai' },
        { id: 'acc_fake', email: 'fake@muse.ai', apiKey: 'sk-muse-fake' }
      ]
    },
    { token: ALICE_KEY, ip: '10.10.0.10' }
  );
  assert.equal(out.statusCode, 200);
  assert.equal(out.body.success, true);
  assert.equal(out.body.mode, 'all');
  assert.equal(out.body.total, 2, 'only pool records are checked; the fake one is not created');
  assert.equal(out.body.results.length, 2);

  const alice = global.__MUSE_ACCOUNTS.get('acc_alice');
  assert.ok(alice.lastChecked, 'own record is refreshed');
  assert.equal(JSON.stringify(global.__MUSE_ACCOUNTS.get('acc_bob')), bobBefore, 'another key\'s record is read-only');
  assert.equal(pool().size, 2);
});

test('rate limit: POST /api/accounts returns 429 after the budget and writes nothing', async () => {
  process.env.MUSE_RATE_LIMIT_ACCOUNTS_PER_MIN = '2';
  rateLimit.reset();
  const ip = '10.10.5.5';
  try {
    const first = await postAccount({ action: 'check', id: 'acc_alice', apiKey: ALICE_KEY }, { token: ALICE_KEY, ip });
    const second = await postAccount({ action: 'check', id: 'acc_alice', apiKey: ALICE_KEY }, { token: ALICE_KEY, ip });
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);

    const aliceBefore = JSON.stringify(global.__MUSE_ACCOUNTS.get('acc_alice'));
    const third = await postAccount({ action: 'check', id: 'acc_alice', apiKey: ALICE_KEY }, { token: ALICE_KEY, ip });
    assert.equal(third.statusCode, 429);
    assert.equal(third.body.code, 'RATE_LIMITED');
    assert.ok(Number(third.headers['Retry-After']) >= 1);
    assert.equal(JSON.stringify(global.__MUSE_ACCOUNTS.get('acc_alice')), aliceBefore, 'rejected request writes nothing');
  } finally {
    delete process.env.MUSE_RATE_LIMIT_ACCOUNTS_PER_MIN;
    rateLimit.reset();
  }
});

test('rate limit: POST /api/auth/extract-session returns 429 after the budget', async () => {
  process.env.MUSE_RATE_LIMIT_EXTRACT_PER_MIN = '1';
  rateLimit.reset();
  const ip = '10.10.6.6';
  try {
    const first = await postExtract({ cookieString: 'hatch_sess=fake-session-1; hatch_vml=fake-vm' }, { ip });
    assert.notEqual(first.statusCode, 429);
    const second = await postExtract({ cookieString: 'hatch_sess=fake-session-2; hatch_vml=fake-vm' }, { ip });
    assert.equal(second.statusCode, 429);
    assert.equal(second.body.code, 'RATE_LIMITED');
    assert.ok(Number(second.headers['Retry-After']) >= 1);
  } finally {
    delete process.env.MUSE_RATE_LIMIT_EXTRACT_PER_MIN;
    rateLimit.reset();
  }
});

test('rate limit can be switched off with MUSE_RATE_LIMIT_DISABLED', async () => {
  process.env.MUSE_RATE_LIMIT_ACCOUNTS_PER_MIN = '1';
  process.env.MUSE_RATE_LIMIT_DISABLED = '1';
  rateLimit.reset();
  const ip = '10.10.7.7';
  try {
    const first = await postAccount({ action: 'check', id: 'acc_alice', apiKey: ALICE_KEY }, { token: ALICE_KEY, ip });
    const second = await postAccount({ action: 'check', id: 'acc_alice', apiKey: ALICE_KEY }, { token: ALICE_KEY, ip });
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
  } finally {
    delete process.env.MUSE_RATE_LIMIT_ACCOUNTS_PER_MIN;
    delete process.env.MUSE_RATE_LIMIT_DISABLED;
    rateLimit.reset();
  }
});
