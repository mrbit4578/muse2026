// Tier 1 over its real transport: Noise_XX handshake, protobuf envelopes, and the
// muse.ai auth calls — all against a local mock of the real gateway. No internet.
// Run with: node --test tests/muse-gateway.test.js
'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert');
const { NoiseXX } = require('../api/lib/noise-xx');
const { chatWithMuse, flattenMessages, resetSessionCache, resetNodeIdCache, loadNodeId, assistantReplies, historyEvents, unwrapApiResponse, bodyPreview, MuseGatewayError } = require('../api/lib/muse-gateway');
const { tryMuseGateway } = require('../api/lib/upstreams');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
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

// --- node_id, stream body, reply filter, wake transport, debug log ----------

function tempDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'muse-node-'));
}

test('node_id is persisted in DATA_DIR and survives a restart', async () => {
  const dataDir = tempDataDir();
  const mock = await startGateway();
  delete process.env.MUSE_NODE_ID;
  resetNodeIdCache();
  setEnv({ DATA_DIR: dataDir });

  await chatWithMuse({ account, messages: [{ role: 'user', content: 'tin một' }] });
  const first = mock.state.lastChatStreamBody.node_id;
  await chatWithMuse({ account, messages: [{ role: 'user', content: 'tin hai' }] });
  const second = mock.state.lastChatStreamBody.node_id;

  assert.match(first, /^[0-9a-f]{16}$/);
  assert.equal(second, first);
  const file = path.join(dataDir, 'node-id.json');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).node_id, first);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }

  resetNodeIdCache();
  assert.equal(loadNodeId(), first, 'a new process must read the saved id, not invent one');
});

test('MUSE_NODE_ID overrides the saved node_id', async () => {
  const dataDir = tempDataDir();
  delete process.env.MUSE_NODE_ID;
  resetNodeIdCache();
  setEnv({ DATA_DIR: dataDir, MUSE_NODE_ID: 'fixed-node-1234' });
  assert.equal(loadNodeId(), 'fixed-node-1234');
  assert.equal(fs.existsSync(path.join(dataDir, 'node-id.json')), false);
});

test('chat.stream body matches the reference client; history polls with limit 1 then 10', async () => {
  const mock = await startGateway({ requireNodeId: true });
  const result = await chatWithMuse({ account, messages: [{ role: 'user', content: 'hình dạng body' }] });

  assert.match(result.text, /MUSE_MOCK_ANSWER: hình dạng body/);
  const body = mock.state.lastChatStreamBody;
  assert.deepEqual(Object.keys(body).sort(), ['capabilities', 'items', 'node_id']);
  assert.equal(body.items[0].type, 'text');
  assert.equal(body.items[0].text, 'hình dạng body');
  assert.deepEqual(body.capabilities, {});
  assert.equal(mock.state.historyLimits[0], 1);
  assert.ok(mock.state.historyLimits.slice(1).every(limit => limit === 10));
  assert.equal(mock.state.ignoredStreams, 0, 'a body with node_id must not be dropped');
});

test('assistantReplies accepts the live event shape and rejects self-referencing pushes', () => {
  const page = {
    chat_events: [
      { seq: 2, event_name: 'message.user', display_text: 'câu hỏi', payload: { role: 'user' } },
      { seq: 3, event_name: 'message.assistant', display_text: 'đang viết', payload: { role: 'assistant', status: '' } },
      // Quoting another message is a genuine reply (cli.py is_reply), not a push.
      { seq: 4, event_name: 'message.assistant', display_text: 'trích dẫn', payload: { role: 'assistant', status: 'completed', reply_to_message_id: 'msg-1' } },
      { seq: 5, event_name: 'message.assistant', display_text: 'trả lời thật', payload: { role: 'assistant', status: 'completed', reply_to_message_id: '' } },
      { seq: 6, event_name: 'message.assistant', content: [{ type: 'text', text: 'chỉ có content' }], payload: { role: 'assistant', status: 'completed' } },
      // A push points at its own message id, which is what must be dropped.
      { seq: 7, event_name: 'message.assistant', display_text: 'push', message_id: 'msg-7', payload: { role: 'assistant', status: 'completed', reply_to_message_id: 'msg-7' } }
    ]
  };
  const replies = assistantReplies(page, 1);
  assert.deepEqual(replies.map(event => event.seq), [4, 5, 6]);
  assert.deepEqual(assistantReplies({ chat_events: [{ seq: 9, event_name: 'message.assistant', display_text: 'cũ', payload: { status: 'completed' } }] }, 9), []);
});

test('VM wake goes through the curl_cffi bridge, not Node fetch', async () => {
  const mock = await startGateway({ blockPlainNode: true });
  // A refused port fails the WebSocket immediately, so connectWithWake takes its
  // wake path without waiting on a socket timeout.
  setEnv({ MUSE_AUTH_TRANSPORT: 'curlcffi', MUSE_AUTH_BRIDGE_CMD: FAKE_BRIDGE, MUSE_GATEWAY_WS_BASE: 'ws://127.0.0.1:1' });

  await assert.rejects(
    () => chatWithMuse({ account, messages: [{ role: 'user', content: 'wake' }] }),
    err => err.code === 'MUSE_WS_ERROR' || err.code === 'MUSE_WS_TIMEOUT'
  );
  assert.equal(mock.state.wakeCalls, 2, 'wake before the stream, then again after the WS fails');
  assert.equal(mock.state.bridgeWakeCalls, mock.state.wakeCalls, 'every wake must be the bridge POST, not museFetch');
  assert.deepEqual(mock.state.callOrder.slice(0, 1), ['wake']);
  assert.equal(mock.state.lastWakeBody.retry_count, 0);
  assert.equal(mock.state.lastWakeBody.vm_id, 'vm-mock-0001');
});

test('MUSE_GATEWAY_DEBUG logs the steps but never cookies or tokens', async () => {
  const mock = await startGateway();
  setEnv({ MUSE_GATEWAY_DEBUG: '1' });
  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  try {
    await chatWithMuse({ account, messages: [{ role: 'user', content: 'nhật ký' }] });
  } finally {
    console.log = original;
  }
  const text = lines.join('\n');
  assert.match(text, /session xong: vm_id=vm-mock-0001 transport=node/);
  assert.match(text, /chat\.stream gửi: stream=\d+ node_id=[0-9a-f]{16}/);
  assert.match(text, /poll #1: keys=\[[^\]]*\] raw=\d+/);
  assert.match(text, /history mốc: seq=\d+ events=\d+ keys=\[/);
  assert.match(text, /chat\.stream: chunk 201B.*body\[:300\]=\{"event_name":"message\.user"/);
  for (const secret of ['fake-session', 'fake-gw', 'mock-access-token', 'mock-hatch-token']) {
    assert.ok(!text.includes(secret), `debug log must not contain ${secret}`);
  }
  assert.equal(mock.state.chatStreamCalls, 1);
});

test('a chat.stream the server ignores surfaces MUSE_NO_REPLY with the stream state', async () => {
  const mock = await startGateway({ ignoreStream: true });
  await assert.rejects(
    () => chatWithMuse({ account, messages: [{ role: 'user', content: 'bị bỏ qua' }], waitMs: 400 }),
    err => err.code === 'MUSE_NO_REPLY' && /chat\.stream: không có phản hồi nào/.test(err.message)
  );
  assert.equal(mock.state.ignoredStreams, 1);
});

test('history reads unwrap the {ok, result} tunnel envelope', () => {
  const wrapped = { ok: true, result: { chat_events: [{ seq: 1, event_name: 'message.user' }] } };
  assert.deepEqual(historyEvents(wrapped).map(event => event.seq), [1]);
  assert.deepEqual(historyEvents({ chat_events: [{ seq: 2 }] }).map(event => event.seq), [2], 'flat replies stay readable');
  assert.deepEqual(historyEvents(null), []);
  assert.throws(
    () => unwrapApiResponse({ ok: false, error: { message: 'session expired' } }),
    err => err instanceof MuseGatewayError && err.code === 'MUSE_GATEWAY_API_ERROR' && /session expired/.test(err.message)
  );
});

test('a wrapped history envelope is polled end to end and a flat one still works', async () => {
  const wrapped = await startGateway({});
  const first = await chatWithMuse({ account, messages: [{ role: 'user', content: 'envelope' }] });
  assert.match(first.text, /MUSE_MOCK_ANSWER: envelope/);
  assert.equal(wrapped.state.historyCalls > 1, true);
  await wrapped.close();

  const flat = await startGateway({ flatHistory: true });
  const second = await chatWithMuse({ account, messages: [{ role: 'user', content: 'phẳng' }] });
  assert.match(second.text, /MUSE_MOCK_ANSWER: phẳng/);
});

test('ok:false from the gateway becomes MUSE_GATEWAY_API_ERROR, not MUSE_NO_REPLY', async () => {
  const mock = await startGateway({ historyApiError: true });
  await assert.rejects(
    () => chatWithMuse({ account, messages: [{ role: 'user', content: 'lỗi api' }], waitMs: 300 }),
    err => err.code === 'MUSE_GATEWAY_API_ERROR' && /history boom/.test(err.message)
  );
  assert.equal(mock.state.chatStreamCalls, 0, 'the stream must not be sent when the baseline read fails');
});

test('the 201-byte stream echo is logged as a body preview with secrets scrubbed', () => {
  const preview = bodyPreview('{"ok":true,"cookie":"fake-session","access_token":"abc123"}' + 'x'.repeat(400));
  assert.equal(preview.length, 300);
  assert.ok(!preview.includes('fake-session'));
  assert.ok(!preview.includes('abc123'));
  assert.match(preview, /<redacted>/);
});

test('curlcffi wakes the VM before chat.stream, over the bridge', async () => {
  const mock = await startGateway({ blockPlainNode: true });
  setEnv({ MUSE_AUTH_TRANSPORT: 'curlcffi', MUSE_AUTH_BRIDGE_CMD: FAKE_BRIDGE });

  const result = await chatWithMuse({ account, messages: [{ role: 'user', content: 'thức dậy' }] });
  assert.match(result.text, /MUSE_MOCK_ANSWER: thức dậy/);
  assert.equal(mock.state.bridgeWakeCalls, 1);
  assert.deepEqual(mock.state.callOrder.slice(0, 2), ['wake', 'chat.stream']);
  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  try {
    setEnv({ MUSE_GATEWAY_DEBUG: '1' });
    await chatWithMuse({ account, messages: [{ role: 'user', content: 'log wake' }] });
  } finally {
    console.log = original;
  }
  assert.match(lines.join('\n'), /wake trước stream: HTTP 200/);
  delete process.env.MUSE_GATEWAY_DEBUG;
});
