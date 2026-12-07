// Node side of the Chrome-fingerprinted bridge (curl_cffi). Tier 1 uses it when
// muse.ai's edge rejects Node's TLS fingerprint, and for the gateway WebSocket.
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SCRIPT_PATH = path.join(__dirname, 'muse_auth_bridge.py');
const MISSING_HINT = 'Cài Python 3 + curl_cffi trên VPS: pip install curl_cffi';

class BridgeError extends Error {
  constructor(message, { code = 'BRIDGE_FAILED', status = null } = {}) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.status = status;
  }
}

function splitCommandArgs(input) {
  const str = String(input || '').trim();
  if (!str) return [];

  // Handle unquoted `${process.execPath} ${scriptPath}` when execPath or scriptPath has spaces.
  if (process.execPath && str.startsWith(`${process.execPath} `)) {
    const rest = str.slice(process.execPath.length + 1).trim();
    if (!rest) return [process.execPath];
    if (!rest.startsWith('"') && !rest.startsWith("'") && fs.existsSync(rest)) {
      return [process.execPath, rest];
    }
    return [process.execPath, ...splitCommandArgs(rest)];
  }

  const tokens = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length) tokens.push(current);
  return tokens;
}

function bridgeCommand() {
  const custom = process.env.MUSE_AUTH_BRIDGE_CMD;
  if (custom && custom.trim()) return splitCommandArgs(custom);
  return [process.env.MUSE_AUTH_BRIDGE_PYTHON || 'python3', SCRIPT_PATH];
}

function bridgeTimeoutMs() {
  const value = Number.parseInt(process.env.MUSE_AUTH_BRIDGE_TIMEOUT_MS || '', 10);
  return Number.isFinite(value) && value > 0 ? value : 45000;
}

function spawnBridge(mode) {
  const [command, ...args] = bridgeCommand();
  return spawn(command, [...args, mode], { stdio: ['pipe', 'pipe', 'pipe'] });
}

function spawnFailure(error) {
  if (error && error.code === 'ENOENT') {
    return new BridgeError(
      `Không chạy được bridge "${bridgeCommand()[0]}". ${MISSING_HINT}`,
      { code: 'BRIDGE_UNAVAILABLE' }
    );
  }
  return new BridgeError(`Bridge lỗi: ${error && error.message ? error.message : String(error)}`, {
    code: 'BRIDGE_UNAVAILABLE'
  });
}

async function authViaBridge({ cookieString, apiBase, timeoutMs }) {
  const child = spawnBridge('auth');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });

  const result = await new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(reject, new BridgeError('Bridge auth quá thời gian chờ', { code: 'BRIDGE_TIMEOUT' }));
    }, timeoutMs || bridgeTimeoutMs());

    child.on('error', error => finish(reject, spawnFailure(error)));
    child.on('exit', code => finish(reject, new BridgeError(
      `Bridge thoát (code ${code})${stderr ? `: ${stderr.trim().slice(0, 200)}` : ''}`,
      { code: 'BRIDGE_FAILED' }
    )));
    child.stdout.on('data', chunk => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch (err) { continue; }
        finish(resolve, message);
        return;
      }
    });

    child.stdin.write(`${JSON.stringify({ cookie: cookieString, apiBase })}\n`);
    child.stdin.end();
  });
  try { child.stdin.end(); } catch (err) { /* already closed */ }

  if (!result.ok) {
    throw new BridgeError(result.message || 'Bridge auth lỗi', {
      code: result.code || 'BRIDGE_FAILED',
      status: result.status || null
    });
  }
  if (!result.accessToken || !result.vmId || !result.hatchToken) {
    throw new BridgeError('Bridge trả thiếu accessToken/vmId/hatchToken', { code: 'BRIDGE_BAD_RESPONSE' });
  }
  return {
    accessToken: result.accessToken,
    vmId: result.vmId,
    hatchToken: result.hatchToken,
    transport: 'curlcffi'
  };
}

// WebSocket-shaped adapter over the bridge process (same interface GatewayConnection uses).
class BridgeWebSocket {
  constructor(url, { timeoutMs } = {}) {
    this.listeners = new Map();
    this.closed = false;
    this.child = spawnBridge('ws');
    this.stderr = '';
    this.child.stderr.on('data', chunk => { this.stderr += chunk; });
    this.child.on('error', error => this.emit('error', spawnFailure(error)));
    this.child.on('exit', code => {
      if (!this.closed) {
        this.emit('close', { code, reason: this.stderr.trim().slice(0, 200) });
      }
    });

    this.openTimer = setTimeout(() => {
      this.emit('error', new BridgeError('Bridge WebSocket quá thời gian chờ', { code: 'MUSE_WS_TIMEOUT' }));
      this.close();
    }, timeoutMs || bridgeTimeoutMs());

    let buffer = '';
    this.child.stdout.on('data', chunk => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch (err) { continue; }
        if (message.type === 'open') {
          clearTimeout(this.openTimer);
          this.emit('open', {});
        } else if (message.type === 'message') {
          this.emit('message', { data: Buffer.from(message.data || '', 'base64') });
        } else if (message.type === 'close') {
          this.emit('close', { reason: message.reason || '' });
        } else if (message.type === 'error') {
          this.emit('error', new BridgeError(message.message || 'Bridge WebSocket lỗi', { code: 'MUSE_WS_ERROR' }));
        }
      }
    });

    this.child.stdin.write(`${JSON.stringify({ url })}\n`);
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }

  emit(type, event) {
    for (const handler of this.listeners.get(type) || []) {
      try { handler(event); } catch (err) { /* listener errors must not kill the bridge */ }
    }
  }

  send(data) {
    if (this.closed) return;
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
    try {
      this.child.stdin.write(`${JSON.stringify({ type: 'send', data: buffer.toString('base64') })}\n`);
    } catch (err) {
      this.emit('error', new BridgeError(`Gửi frame thất bại: ${err.message}`, { code: 'MUSE_WS_ERROR' }));
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.openTimer);
    try { this.child.stdin.write('{"type":"close"}\n'); } catch (err) { /* already closed */ }
    this.child.kill('SIGTERM');
  }
}

// Wake the sleeping personal VM with the same Chrome fingerprint as the auth calls.
// A plain Node POST here is exactly what the edge answers with 403 on the VPS.
async function wakeViaBridge({ cookieString, apiBase, accessToken, vmId, retryCount = 0, timeoutMs = 45000 }) {
  const child = spawnBridge('wake');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const reply = await new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(reject, new BridgeError('Bridge wake quá thời gian chờ', { code: 'BRIDGE_TIMEOUT' }));
    }, timeoutMs || bridgeTimeoutMs());
    child.on('error', error => finish(reject, spawnFailure(error)));
    child.on('exit', code => finish(reject, new BridgeError(
      `Bridge wake thoát (code ${code})${stderr ? `: ${stderr.trim().slice(0, 200)}` : ''}`,
      { code: 'BRIDGE_FAILED' }
    )));
    child.stdout.on('data', chunk => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch (err) { continue; }
        finish(resolve, message);
        return;
      }
    });
    child.stdin.write(`${JSON.stringify({ cookie: cookieString, apiBase, accessToken, vmId, retryCount })}\n`);
    child.stdin.end();
  });
  if (!reply.ok) {
    throw new BridgeError(reply.message || 'Bridge wake thất bại', {
      code: reply.code || 'BRIDGE_FAILED',
      status: reply.status ?? null
    });
  }
  return { status: reply.status ?? null, body: reply.body ?? null };
}

module.exports = {
  BridgeError,
  BridgeWebSocket,
  authViaBridge,
  wakeViaBridge,
  bridgeCommand,
  MISSING_HINT
};
