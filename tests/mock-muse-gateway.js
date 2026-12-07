// Mock of the real Muse gateway (HTTPS auth + Noise-XX WebSocket + protobuf envelopes).
// Used by tests so tier 1 is exercised over its actual transport, never the internet.
// The protobuf encode/decode here is written independently of api/lib/muse-gateway.js.
'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { NoiseXX } = require('../api/lib/noise-xx');

// --- protobuf helpers (mock side) -------------------------------------------
function varint(value) {
  const bytes = [];
  let n = BigInt(value);
  while (n > 0x7fn) { bytes.push(Number((n & 0x7fn) | 0x80n)); n >>= 7n; }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}
const tag = (field, wire) => varint((field << 3) | wire);
const pbBytes = (field, value) => {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([tag(field, 2), varint(body.length), body]);
};
const pbVarint = (field, value) => Buffer.concat([tag(field, 0), varint(value)]);
const pbString = (field, value) => pbBytes(field, Buffer.from(String(value), 'utf8'));
const pbBool = (field, value) => pbVarint(field, value ? 1 : 0);

function decodeFields(buffer) {
  const out = new Map();
  let i = 0;
  const readVarint = () => {
    let result = 0n; let shift = 0n;
    for (;;) {
      const byte = buffer[i++];
      if (byte === undefined) throw new Error('truncated varint');
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
    }
  };
  while (i < buffer.length) {
    const t = Number(readVarint());
    const field = t >>> 3;
    const wire = t & 7;
    let value;
    if (wire === 0) value = Number(readVarint());
    else if (wire === 2) {
      const len = Number(readVarint());
      value = buffer.subarray(i, i + len);
      i += len;
    } else throw new Error(`mock: unsupported wire type ${wire}`);
    if (!out.has(field)) out.set(field, []);
    out.get(field).push(value);
  }
  return out;
}

function encodeResponseFrame(streamId, status, bodyObject) {
  return encodeResponseFrameParts(streamId, status, Buffer.from(JSON.stringify(bodyObject), 'utf8'), true);
}

function encodeResponseFrameParts(streamId, status, body, endBody) {
  const applicationResponse = Buffer.concat([
    pbVarint(1, status),
    ...(body && body.length ? [pbBytes(3, body)] : []),
    pbBool(4, endBody)
  ]);
  const serviceFrame = Buffer.concat([pbVarint(1, streamId), pbBytes(3, applicationResponse)]);
  return pbBytes(1, serviceFrame);
}

function encodeChunkFrame(streamId, data, endBody) {
  const applicationChunk = Buffer.concat([
    ...(data && data.length ? [pbBytes(1, data)] : []),
    pbBool(2, endBody)
  ]);
  const serviceFrame = Buffer.concat([pbVarint(1, streamId), pbBytes(4, applicationChunk)]);
  return pbBytes(1, serviceFrame);
}

function encodeTransport(payload) {
  return pbBytes(4, payload);
}

// --- minimal RFC6455 server -------------------------------------------------
function acceptKey(key) {
  return crypto.createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
}

function encodeWsFrame(payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x82, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x82; header[1] = 126; header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x82; header[1] = 127; header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

function attachWebSocket(socket, onBinary, onClose) {
  let buffer = Buffer.alloc(0);
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskOffset = offset;
      if (masked) offset += 4;
      if (buffer.length < offset + length) return;
      let payload = buffer.subarray(offset, offset + length);
      if (masked) {
        const mask = buffer.subarray(maskOffset, maskOffset + 4);
        payload = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]));
      }
      buffer = buffer.subarray(offset + length);
      if (opcode === 0x8) { try { socket.end(); } catch (_) { /* closed */ } onClose?.(); return; }
      if (opcode === 0x9) { try { socket.write(Buffer.from([0x8a, payload.length])); } catch (_) { /* closed */ } continue; }
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) onBinary(payload);
    }
  });
  socket.on('close', () => onClose?.());
  socket.on('error', () => onClose?.());
}

// --- gateway mock -----------------------------------------------------------
async function startMockMuseGateway(options = {}) {
  const state = {
    failAuth: false,
    failSession: false,
    noReply: false,
    failChatStream: false,
    failTunnel: false,
    blockPlainNode: false,
    // Real server behaviour the client must tolerate: a chat.stream that names no
    // node (or an unknown one) is dropped without any error frame, so the message
    // just never gets an answer.
    requireNodeId: false,
    ignoreStream: false,
    bridgeAuthCalls: 0,
    bridgeWakeCalls: 0,
    lastAuthHeaders: null,
    lastWakeBody: null,
    authCalls: 0,
    sessionCalls: 0,
    hatchTokenCalls: 0,
    wakeCalls: 0,
    chatStreamCalls: 0,
    callOrder: [],
    // Live 05/12/2026: history came back as the {ok, result} tunnel envelope and
    // chat.stream answered 200 with a single 201-byte ndjson send echo, split as
    // response(0B) -> chunk(201B) -> chunk(0B, end). Both are modelled here.
    flatHistory: false,
    historyApiError: false,
    chunkedStream: true,
    streamEchoBytes: 201,
    ignoredStreams: 0,
    historyCalls: 0,
    historyLimits: [],
    lastPrompt: null,
    lastChatStreamBody: null,
    events: [{ seq: 1, event_name: 'message.user', display_text: 'tin nhắn cũ', payload: { role: 'user', display_text: 'tin nhắn cũ' } }],
    seq: 1
  };
  Object.assign(state, options);

  const accessToken = 'mock-access-token';
  const hatchToken = 'mock-hatch-token';
  const vmId = 'vm-mock-0001';

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const send = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const hasCookie = /hatch_sess=/.test(String(req.headers.cookie || ''));
      const authorized = String(req.headers.authorization || '') === `Bearer ${accessToken}`;
      const userAgent = String(req.headers['user-agent'] || '');
      const browserHeaders = userAgent.includes('Macintosh')
        && userAgent.includes('Chrome/153')
        && req.headers['sec-fetch-mode'] === 'cors'
        && req.headers['sec-fetch-dest'] === 'empty'
        && !req.headers.authorization;
      const fromBridge = req.headers['x-muse-bridge-test'] === '1';

      if (req.url === '/api/auth/check' && req.method === 'POST') {
        state.authCalls += 1;
        state.lastAuthHeaders = { ...req.headers };
        if (fromBridge) state.bridgeAuthCalls += 1;
        if (state.blockPlainNode && !fromBridge) return send(403, { error: 'Forbidden' });
        if (state.failAuth) return send(401, { error: 'invalid session' });
        if (!hasCookie) return send(401, { error: 'missing cookie' });
        // muse.ai's edge only serves browser-shaped requests.
        if (!browserHeaders) return send(403, { error: 'Forbidden' });
        return send(200, { access_token: accessToken });
      }
      if (req.url === '/api/session' && req.method === 'GET') {
        state.sessionCalls += 1;
        state.lastSessionHeaders = { ...req.headers };
        if (state.failSession) return send(401, { error: 'session expired' });
        if (req.headers.authorization) return send(400, { error: 'session takes cookie only' });
        if (!hasCookie) return send(401, { error: 'missing cookie' });
        return send(200, { vm_id: vmId });
      }
      if (req.url === '/api/hatch/token' && req.method === 'POST') {
        state.hatchTokenCalls += 1;
        if (!authorized) return send(401, { error: 'unauthorized' });
        return send(200, { token: hatchToken });
      }
      if (req.url === '/api/hatch/vm/wake' && req.method === 'POST') {
        state.wakeCalls += 1;
        state.callOrder.push('wake');
        if (fromBridge) state.bridgeWakeCalls += 1;
        try { state.lastWakeBody = raw ? JSON.parse(raw) : null; } catch (err) { state.lastWakeBody = raw; }
        if (state.blockPlainNode && !fromBridge) return send(403, { error: 'Forbidden' });
        if (!authorized) return send(401, { error: 'unauthorized' });
        return send(200, { status: 'waking' });
      }
      return send(404, { error: 'unknown mock path' });
    });
  });

  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/v1/noise') {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
      return;
    }
    const paramsOk = url.searchParams.get('vm_id') === vmId && url.searchParams.get('auth_token') === hatchToken;
    if (!paramsOk || state.failTunnel) {
      socket.destroy();
      return;
    }
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(req.headers['sec-websocket-key'])}`,
      '', ''
    ].join('\r\n'));

    const noise = new NoiseXX({ initiator: false });
    let stage = 'first';

    attachWebSocket(socket, payload => {
      if (stage === 'first') {
        try {
          noise.readFirst(payload);
          socket.write(encodeWsFrame(noise.writeSecond()));
          stage = 'third';
        } catch (err) {
          socket.end();
        }
        return;
      }
      if (stage === 'third') {
        try {
          noise.readThird(payload);
          noise.split();
          stage = 'ready';
        } catch (err) {
          socket.end();
        }
        return;
      }

      let frame;
      try {
        frame = decodeFields(noise.decrypt(payload));
      } catch (err) {
        socket.end();
        return;
      }
      const transportPayload = frame.get(4)?.[0];
      if (!transportPayload) return;
      const serviceRequest = decodeFields(transportPayload);
      const serviceFrame = decodeFields(serviceRequest.get(2)[0]);
      const streamId = serviceFrame.get(1)?.[0] || 0;
      const request = serviceFrame.get(2)?.[0];
      if (!request) return;
      const fields = decodeFields(request);
      const verb = fields.get(1)?.[0]?.toString('utf8');
      const path = fields.get(2)?.[0]?.toString('utf8');
      const bodyRaw = fields.get(4)?.[0];
      let body = {};
      if (bodyRaw && bodyRaw.length) {
        try { body = JSON.parse(bodyRaw.toString('utf8')); } catch (_) { body = {}; }
      }

      const reply = (status, payloadBody) => {
        socket.write(encodeWsFrame(noise.encrypt(encodeTransport(encodeResponseFrame(streamId, status, payloadBody)))));
      };

      const [pathname, query] = String(path || '').split('?');
      if (pathname === '/chat/history' && verb === 'GET') {
        state.historyCalls += 1;
        const limit = Number(new URLSearchParams(query || '').get('limit')) || 10;
        state.historyLimits.push(limit);
        const chatEvents = state.events.slice(-limit);
        if (state.historyApiError) return reply(200, { ok: false, error: { message: 'history boom' } });
        return reply(200, state.flatHistory ? { chat_events: chatEvents } : { ok: true, result: { chat_events: chatEvents } });
      }
      if (pathname === '/chat/stream' && verb === 'POST') {
        state.chatStreamCalls += 1;
        state.callOrder.push('chat.stream');
        state.lastChatStreamBody = body;
        if (state.failChatStream) return reply(500, { error: 'chat stream failed' });
        const items = Array.isArray(body.items) ? body.items : [];
        state.lastPrompt = items.map(item => item.text || '').join('\n');
        // A stream the server does not accept leaves no trace: no echo, no reset.
        if (state.requireNodeId && !body.node_id) {
          state.ignoredStreams += 1;
          return;
        }
        if (state.ignoreStream) {
          state.ignoredStreams += 1;
          return;
        }
        if (state.chunkedStream) {
          // Live shape: 200 with an empty response frame, one 201-byte ndjson
          // send echo, then an empty end chunk. The reply itself is polled from
          // chat.history, not read from this body.
          const echoText = JSON.stringify({
            event_name: 'message.user',
            seq: 0,
            payload: { status: 'sent', display_text: state.lastPrompt }
          }) + '\n';
          const size = Math.max(echoText.length, state.streamEchoBytes);
          const echo = Buffer.alloc(size, 0x20);
          Buffer.from(echoText, 'utf8').copy(echo);
          state.lastStreamEchoBytes = echo.length;
          const write = frame => socket.write(encodeWsFrame(noise.encrypt(encodeTransport(frame))));
          write(encodeResponseFrameParts(streamId, 200, Buffer.alloc(0), false));
          write(encodeChunkFrame(streamId, echo, false));
          write(encodeChunkFrame(streamId, Buffer.alloc(0), true));
        } else {
          reply(200, { ok: true });
        }
        if (!state.noReply) {
          setTimeout(() => {
            state.seq += 1;
            const text = `MUSE_MOCK_ANSWER: ${state.lastPrompt}`;
            state.events.push({
              seq: state.seq,
              event_name: 'message.assistant',
              display_text: text,
              content: [{ type: 'text', text }],
              reply_to_message_id: '',
              payload: {
                role: 'assistant',
                status: 'completed',
                display_text: text,
                reply_to_message_id: ''
              }
            });
          }, 20);
        }
        return;
      }
      return reply(404, { error: 'unknown gateway path' });
    }, () => { /* closed */ });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    apiBase: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,

    state,
    close: () => new Promise(resolve => {
      for (const socket of sockets) {
        try { socket.destroy(); } catch (err) { /* already closed */ }
      }
      sockets.clear();
      server.close(() => resolve());
    })
  };
}

module.exports = { startMockMuseGateway, decodeFields, encodeResponseFrame, encodeTransport };
