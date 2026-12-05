// Test double for api/lib/muse_auth_bridge.py: same line protocol, no curl_cffi.
// Used to prove the fallback and the bridge WebSocket adapter without Python.
'use strict';

const fs = require('node:fs');
const readline = require('node:readline');

const mode = process.argv[2];

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function readJsonLine() {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin });
    rl.once('line', line => { rl.close(); resolve(JSON.parse(line)); });
  });
}

async function runAuth() {
  const info = await readJsonLine();
  const base = (info.apiBase || 'https://muse.ai').replace(/\/+$/, '');
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36',
    'Referer': 'https://muse.ai/',
    'Origin': 'https://muse.ai',
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'Cookie': info.cookie || '',
    'x-muse-bridge-test': '1'
  };

  const authResponse = await fetch(`${base}/api/auth/check`, {
    method: 'POST', headers, body: '', signal: AbortSignal.timeout(10000)
  });
  if (!authResponse.ok) {
    emit({ ok: false, code: 'MUSE_AUTH_FAILED', status: authResponse.status, message: `auth/check trả HTTP ${authResponse.status}` });
    return;
  }
  const { access_token: accessToken } = await authResponse.json();

  const sessionResponse = await fetch(`${base}/api/session`, { headers, signal: AbortSignal.timeout(10000) });
  if (!sessionResponse.ok) {
    emit({ ok: false, code: 'MUSE_AUTH_FAILED', status: sessionResponse.status, message: `api/session trả HTTP ${sessionResponse.status}` });
    return;
  }
  const { vm_id: vmId } = await sessionResponse.json();

  const tokenResponse = await fetch(`${base}/api/hatch/token`, {
    method: 'POST',
    headers: { ...headers, Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ vmAddress: `wss://${vmId}.metaaivm.com/`, vmName: vmId }),
    signal: AbortSignal.timeout(10000)
  });
  if (!tokenResponse.ok) {
    emit({ ok: false, code: 'MUSE_AUTH_FAILED', status: tokenResponse.status, message: `hatch/token trả HTTP ${tokenResponse.status}` });
    return;
  }
  const { token } = await tokenResponse.json();
  emit({ ok: true, accessToken, vmId, hatchToken: token, impersonate: 'chrome' });
}

async function runWs() {
  const info = await readJsonLine();
  const ws = new WebSocket(info.url);
  ws.binaryType = 'arraybuffer';
  ws.addEventListener('open', () => emit({ type: 'open' }));
  ws.addEventListener('message', event => {
    emit({ type: 'message', data: Buffer.from(event.data).toString('base64') });
  });
  ws.addEventListener('close', () => emit({ type: 'close', reason: 'closed' }));
  ws.addEventListener('error', () => emit({ type: 'error', message: 'ws error' }));

  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch (err) { return; }
    if (message.type === 'send') {
      try { ws.send(Buffer.from(message.data || '', 'base64')); } catch (err) { /* closed */ }
    } else if (message.type === 'close') {
      try { ws.close(); } catch (err) { /* closed */ }
      rl.close();
      setTimeout(() => process.exit(0), 50);
    }
  });
}

async function runWake() {
  const info = await readJsonLine();
  const base = (info.apiBase || 'https://muse.ai').replace(/\/+$/, '');
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36',
    'Referer': 'https://muse.ai/',
    'Origin': 'https://muse.ai',
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'Cookie': info.cookie || '',
    'Authorization': `Bearer ${info.accessToken || ''}`,
    'x-muse-bridge-test': '1'
  };
  const response = await fetch(`${base}/api/hatch/vm/wake`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ vm_id: info.vmId, retry_count: Number(info.retryCount) || 0 }),
    signal: AbortSignal.timeout(10000)
  });
  emit({ ok: true, status: response.status, body: (await response.text()).slice(0, 300) });
}

if (mode === 'auth') {
  runAuth().catch(error => { emit({ ok: false, code: 'BRIDGE_FAILED', message: String(error) }); });
} else if (mode === 'wake') {
  runWake().catch(error => { emit({ ok: false, code: 'BRIDGE_FAILED', message: String(error) }); });
} else if (mode === 'ws') {
  runWs().catch(error => { emit({ type: 'error', message: String(error) }); });
} else {
  fs.writeSync(2, 'unknown mode\n');
  process.exit(2);
}
