// Tier 1 over its real transport: Noise_XX handshake, protobuf envelopes, and the
// muse.ai auth calls — all against a local mock of the real gateway. No internet.
// Run with: node --test tests/muse-gateway.test.js
'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert');
const { NoiseXX } = require('../api/lib/noise-xx');
const { chatWithMuse, flattenMessages, resetSessionCache, MuseGatewayError } = require('../api/lib/muse-gateway');
const { tryMuseGateway } = require('../api/lib/upstreams');
const path = require('node:path');
const { startMockMuseGateway } = require('./mock-muse-gateway');

const FAKE_BRIDGE = `${process.execPath} ${path.join(__dirname, 'fake-auth-bridge.js')}`;
const account = {
  id: 'acc_tier1',
  cookieString: 'hatch_sess=fake-session; hatch_gw=fake-gw',
  cookies: { hatch_sess: 'fake-session', hatch_gw: 'fake-gw' }
};

const savedEnv = {};
function setEnv(values) {
  for (const [name, value] of Object.entries(values)) {
    if (!(name in savedEnv)) savedEnv[name] = process.env[name];
    process.env[name] = value;
  }
}

let gateway = null;

async function startGateway(options = {}) {
  gateway = await startMockMuseGateway(options);
  setEnv({
    MUSE_API_BASE_URL: gateway.apiBase,
    MUSE_GATEWAY_WS_BASE: gateway.wsBase,
    MUSE_GATEWAY_POLL_MS: '50',
    MUSE_GATEWAY_QUIET_MS: '150',
    MUSE_GATEWAY_WAIT_MS: '3000',
    MUSE_GATEWAY_AUTH_TIMEOUT_MS: '3000',
    MUSE_GATEWAY_HANDSHAKE_TIMEOUT_MS: '3000',
    MUSE_GATEWAY_REQUEST_TIMEOUT_MS: '3000',
    MUSE_AUTH_TRANSPORT: 'node'
  });
  resetSessionCache();
  return gateway;
}

afterEach(async () => {
  if (gateway) {
    await gateway.close();
    gateway = null;
  }
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    delete savedEnv[name];
  }
  resetSessionCache();
});

test('Noise XX: initiator and responder agree, transport round-trips both ways', () => {
  const initiator = new NoiseXX({ initiator: true });
  const responder = new NoiseXX({ initiator: false });

  responder.readFirst(initiator.writeFirst());
  initiator.readSecond(responder.writeSecond());
  responder.readThird(initiator.writeThird());
  initiator.split();
  responder.split();

  assert.equal(initiator.complete, true);
  assert.equal(responder.complete, true);
  assert.deepEqual(initiator.rs, responder.s.raw);

  const toResponder = initiator.encrypt(Buffer.from('xin chào'));
  assert.equal(responder.decrypt(toResponder).toString('utf8'), 'xin chào');
  const toInitiator = responder.encrypt(Buffer.from('chào lại'));
  assert.equal(initiator.decrypt(toInitiator).toString('utf8'), 'chào lại');

  const tampered = Buffer.from(toResponder);
  tampered[0] ^= 0xff;
  assert.throws(() => responder.decrypt(tampered));
});

test('flattenMessages keeps system and prior turns, last user message stays raw', () => {
  const prompt = flattenMessages([
    { role: 'system', content: 'Bạn là trợ lý' },
    { role: 'user', content: 'câu cũ' },
    { role: 'assistant', content: 'trả lời cũ' },
    { role: 'user', content: 'câu mới' }
  ]);
  assert.match(prompt, /\[Hướng dẫn hệ thống\] Bạn là trợ lý/);
  assert.match(prompt, /\[Người dùng trước đó\] câu cũ/);
  assert.match(prompt, /\[Trợ lý trước đó\] trả lời cũ/);
  assert.ok(prompt.endsWith('câu mới'));
});

test('chatWithMuse: auth calls, Noise tunnel, chat.stream and chat.history produce the reply', async () => {
  const mock = await startGateway();
  const result = await chatWithMuse({
    account,
    messages: [{ role: 'user', content: 'con mèo đang bắt chuột' }]
  });

  assert.match(result.text, /MUSE_MOCK_ANSWER: con mèo đang bắt chuột/);
  assert.equal(mock.state.authCalls, 1);
  assert.equal(mock.state.sessionCalls, 1);
  assert.equal(mock.state.hatchTokenCalls, 1);
  assert.equal(mock.state.chatStreamCalls, 1);
  assert.ok(mock.state.historyCalls >= 1);
  assert.equal(mock.state.lastChatStreamBody.items[0].type, 'text');
  assert.ok(mock.state.lastChatStreamBody.node_id, 'chat.stream must carry a node_id');
});

test('chatWithMuse: a second call reuses the cached session tokens', async () => {
  const mock = await startGateway();
  await chatWithMuse({ account, messages: [{ role: 'user', content: 'lần một' }] });
  await chatWithMuse({ account, messages: [{ role: 'user', content: 'lần hai' }] });
  assert.equal(mock.state.authCalls, 1);
  assert.equal(mock.state.hatchTokenCalls, 1);
});

test('chatWithMuse: expired cookie surfaces the real auth error (HTTP 401)', async () => {
  await startGateway({ failAuth: true });
  await assert.rejects(
    () => chatWithMuse({ account, messages: [{ role: 'user', content: 'hello' }] }),
    err => {
      assert.ok(err instanceof MuseGatewayError);
      assert.equal(err.code, 'MUSE_AUTH_FAILED');
      assert.equal(err.status, 401);
      assert.match(err.message, /auth\/check trả HTTP 401/);
      return true;
    }
  );
});

test('chatWithMuse: no assistant reply within the wait budget fails with MUSE_NO_REPLY', async () => {
  await startGateway({ noReply: true });
  await assert.rejects(
    () => chatWithMuse({ account, messages: [{ role: 'user', content: 'im lặng' }], waitMs: 400 }),
    err => err.code === 'MUSE_NO_REPLY'
  );
});

test('tryMuseGateway: a tools request skips tier 1 with a readable reason', async () => {
  const result = await tryMuseGateway({
    account,
    messages: [{ role: 'user', content: 'đọc file' }],
    tools: [{ type: 'function', function: { name: 'read_file' } }]
  });
  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.match(result.reason, /tools/);
});

test('tryMuseGateway: no Muse session in the account pool skips tier 1', async () => {
  const result = await tryMuseGateway({ account: { id: 'empty', cookies: {} }, messages: [] });
  assert.equal(result.skipped, true);
  assert.match(result.reason, /hatch_sess/);
});

test('tryMuseGateway: gateway failure becomes a tier reason, not a thrown error', async () => {
  await startGateway({ failAuth: true });
  const result = await tryMuseGateway({ account, messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(result.ok, false);
  assert.equal(result.status, 401);
  assert.match(result.reason, /^Muse Gateway: .*HTTP 401/);
});

test('auth headers match the reference client; session goes without Bearer', async () => {
  const mock = await startGateway();
  await chatWithMuse({ account, messages: [{ role: 'user', content: 'kiểm tra header' }] });

  const auth = mock.state.lastAuthHeaders;
  assert.equal(auth['sec-fetch-mode'], 'cors');
  assert.equal(auth['sec-fetch-dest'], 'empty');
  assert.match(auth['user-agent'], /Macintosh/);
  assert.match(auth['user-agent'], /Chrome\/153\./);
  assert.equal(auth.authorization, undefined);
  assert.equal(mock.state.lastSessionHeaders.authorization, undefined);
});

test('auto transport falls back to curl_cffi when Node auth gets 403', async () => {
  const mock = await startGateway({ blockPlainNode: true });
  setEnv({ MUSE_AUTH_TRANSPORT: 'auto', MUSE_AUTH_BRIDGE_CMD: FAKE_BRIDGE });

  const result = await chatWithMuse({ account, messages: [{ role: 'user', content: 'qua bridge' }] });
  assert.match(result.text, /MUSE_MOCK_ANSWER: qua bridge/);
  assert.equal(mock.state.bridgeAuthCalls, 1);
});

test('node-only transport reports the 403 instead of falling back', async () => {
  await startGateway({ blockPlainNode: true });
  setEnv({ MUSE_AUTH_TRANSPORT: 'node' });

  await assert.rejects(
    () => chatWithMuse({ account, messages: [{ role: 'user', content: 'x' }] }),
    err => err.code === 'MUSE_AUTH_FAILED' && err.status === 403
  );
});

test('missing curl_cffi is reported with the install command', async () => {
  await startGateway();
  setEnv({ MUSE_AUTH_TRANSPORT: 'curlcffi', MUSE_AUTH_BRIDGE_CMD: 'definitely-not-a-real-bridge-binary' });

  await assert.rejects(
    () => chatWithMuse({ account, messages: [{ role: 'user', content: 'x' }] }),
    err => /pip install curl_cffi/.test(err.message)
  );
});

test('chat runs over the bridge WebSocket when transport is curlcffi', async () => {
  const mock = await startGateway({ blockPlainNode: true });
  setEnv({ MUSE_AUTH_TRANSPORT: 'curlcffi', MUSE_AUTH_BRIDGE_CMD: FAKE_BRIDGE });

  const result = await chatWithMuse({ account, messages: [{ role: 'user', content: 'ws qua bridge' }] });
  assert.match(result.text, /MUSE_MOCK_ANSWER: ws qua bridge/);
  assert.equal(mock.state.bridgeAuthCalls, 1);
});

const { spawnSync } = require('node:child_process');
const HAS_CURL_CFFI = spawnSync(process.env.MUSE_AUTH_BRIDGE_PYTHON || 'python3', ['-c', 'import curl_cffi'], { timeout: 5000 }).status === 0;

test('real curl_cffi bridge: auth + WebSocket end to end (skipped without curl_cffi)', { skip: !HAS_CURL_CFFI }, async () => {
  const mock = await startGateway({});
  setEnv({ MUSE_AUTH_TRANSPORT: 'curlcffi', MUSE_AUTH_BRIDGE_CMD: '' });

  const result = await chatWithMuse({ account, messages: [{ role: 'user', content: 'curl_cffi thật' }] });
  assert.match(result.text, /MUSE_MOCK_ANSWER: curl_cffi thật/);
  assert.equal(mock.state.chatStreamCalls, 1);
});
