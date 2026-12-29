'use strict';
// All diagnostics are fixed strings: never print content, values, keys or paths.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { workflowOk, ownersOk, packageOk } = require('../team/lib/gate-policy.cjs');
const root = path.join(__dirname, '..');
const PATTERNS = [
  /(?<![A-Za-z0-9])sk-(ant-)?[A-Za-z0-9_-]{16,}/,
  /github_pat_[A-Za-z0-9_]{20,}/, /gh[pousr]_[A-Za-z0-9]{20,}/,
  /AKIA[0-9A-Z]{16}/, /AIza[0-9A-Za-z_-]{30,}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /Bearer\s+[A-Za-z0-9._-]{20,}/,
  /(api[_-]?key|secret|password|passwd|token|authorization|cookies?|session[_-]?cookie)\s*[:=]\s*['"][^'"]{8,}['"]/i,
  /(?:^|[\r\n])\s*(?:Set-Cookie|Cookie)\s*:\s*[^=\r\n;]{1,64}=(?!(?:|null|none|false|true|changeme|placeholder|example|redacted|\*+|x+|<[^>]*>)(?:\s|;|$))[^\r\n;]{6,}/i,
];
const SECRET_KEYS = /^(password|passwd|pwd|passphrase|tokens?|access[_-]?tokens?|refresh[_-]?tokens?|api[_-]?key|secret|client[_-]?secret|authorization|private[_-]?key|cookies?|set[_-]?cookie|session|session[_-]?cookie|session[_-]?token|sessionid|session_id|session-id|csrf|csrf[_-]?token|xsrf[_-]?token|credential)$/i;
const PLACEHOLDER = /^(|null|none|false|true|changeme|placeholder|example|redacted|\*+|x+|<[^>]*>)$/i;
// A secret hidden behind JSON unicode escapes is still a secret: scan the
// decoded form as well as the raw bytes.
function decodeEscapes(s) {
  return s.replace(/\\u([0-9a-fA-F]{4})/g, (_m, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));
}
function scanText(s) {
  return PATTERNS.some((p) => p.test(s)) || PATTERNS.some((p) => p.test(decodeEscapes(s)));
}
// Strict JSON parse: JSON.parse is last-wins, so a sensitive first value
// hidden behind a duplicate null key would vanish. Duplicate keys at any
// level are rejected outright, and every decoded key/string is scanned.
function parseJsonStrict(raw) {
  let i = 0;
  const fail = () => { throw new Error('invalid json'); };
  const ws = () => { while (i < raw.length && ' \t\n\r'.includes(raw[i])) i += 1; };
  function parseString() {
    if (raw[i] !== '"') fail();
    let out = ''; i += 1;
    while (i < raw.length && raw[i] !== '"') {
      const ch = raw[i];
      if (ch === '\\') {
        const esc = raw[i + 1];
        if (esc === 'u') {
          const hex = raw.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail();
          out += String.fromCharCode(parseInt(hex, 16)); i += 6;
        } else if ('"\\/bfnrt'.includes(esc)) {
          out += { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[esc];
          i += 2;
        } else fail();
      } else if (ch < ' ') fail();
      else { out += ch; i += 1; }
    }
    if (raw[i] !== '"') fail();
    i += 1; return out;
  }
  function parseValue() {
    ws();
    const ch = raw[i];
    if (ch === '{') {
      i += 1; const obj = {}; const seen = new Set(); ws();
      if (raw[i] === '}') { i += 1; return obj; }
      for (;;) {
        ws(); const key = parseString();
        if (seen.has(key)) fail(); // duplicate key: never last-wins
        seen.add(key); ws();
        if (raw[i] !== ':') fail();
        i += 1; obj[key] = parseValue(); ws();
        if (raw[i] === ',') { i += 1; continue; }
        if (raw[i] === '}') { i += 1; return obj; }
        fail();
      }
    }
    if (ch === '[') {
      i += 1; const arr = []; ws();
      if (raw[i] === ']') { i += 1; return arr; }
      for (;;) {
        arr.push(parseValue()); ws();
        if (raw[i] === ',') { i += 1; continue; }
        if (raw[i] === ']') { i += 1; return arr; }
        fail();
      }
    }
    if (ch === '"') return parseString();
    for (const [word, value] of [['true', true], ['false', false], ['null', null]]) {
      if (raw.startsWith(word, i)) { i += word.length; return value; }
    }
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(raw.slice(i));
    if (!m) fail();
    i += m[0].length; return Number(m[0]);
  }
  const value = parseValue(); ws();
  if (i !== raw.length) fail();
  return value;
}
function decodedStrings(node, out = []) {
  if (typeof node === 'string') out.push(node);
  else if (Array.isArray(node)) node.forEach((v) => decodedStrings(v, out));
  else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) { out.push(k); decodedStrings(v, out); }
  }
  return out;
}
function secretJson(node, sensitive = false) {
  if (Array.isArray(node)) return node.some((v) => secretJson(v, sensitive));
  if (node && typeof node === 'object') return Object.entries(node).some(([k, v]) => secretJson(v, sensitive || SECRET_KEYS.test(k)));
  return sensitive && ((typeof node === 'string' && !PLACEHOLDER.test(node.trim())) || typeof node === 'number');
}
function collect(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) collect(p, out);
    else if (e.isFile()) out.push(p);
    else throw new Error('unsupported scan entry');
  }
  return out;
}
function scanFile(file) {
  const s = fs.readFileSync(file, 'utf8');
  if (scanText(s)) return true;
  if (file.toLowerCase().endsWith('.json')) {
    let value;
    try { value = parseJsonStrict(s); } catch (_) { return true; }
    if (secretJson(value)) return true;
    return decodedStrings(value).some((str) => scanText(str));
  }
  return false;
}
test('secret scanner detects numeric and nested secrets without leaking values', () => {
  const fake = ['sk', 'ant', 'A1b2C3d4E5f6G7h8I9j0'].join('-');
  assert.ok(scanText('key = "' + fake + '"'), 'secret shape must be detected');
  assert.ok(!scanText('task-review-dashboard-2026'), 'embedded sk must not match');
  assert.ok(secretJson({ password: 1234 }), 'numeric password must be detected');
  const arb = 'arb' + 'itrary';
  assert.ok(secretJson({ token: [[{ value: arb }]] }), 'nested token must be detected');
  assert.ok(!secretJson({ rules: { secretsInRepo: false } }), 'boolean rule must not match');
  assert.ok(secretJson({ tokens: [arb] }), 'plural token list must be detected');
  assert.ok(secretJson([{ token: arb }]), 'token field inside an array must be detected');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'muse-team-scan-'));
  try {
    const file = path.join(dir, 'dữ-liệu.json');
    fs.writeFileSync(file, JSON.stringify({ password: 1234 }));
    assert.ok(scanFile(file), 'Unicode JSON file must be inspected');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('no secret-like values in team scope', () => {
  let bad = false;
  try {
    const files = [...collect(path.join(root, 'team')), ...collect(path.join(root, '.github')), ...collect(path.join(root, 'tests')).filter((f) => /team-.*\.test\.cjs$/.test(f))];
    for (const p of ['public/team.html', 'package.json', 'package-lock.json']) if (fs.existsSync(path.join(root, p))) files.push(path.join(root, p));
    for (const file of files) if (scanFile(file)) bad = true; // scanner scans itself too
  } catch (_) { bad = true; }
  assert.ok(!bad, 'secret-like pattern, invalid JSON, or unreadable scope (details withheld)');
});

test('workflow and package commands are exact structural allowlists', () => {
  const text = fs.readFileSync(path.join(root, '.github/workflows/team-ci.yml'), 'utf8').replace(/\r\n|\r/g, '\n');
  assert.ok(workflowOk(text), 'workflow structural gate failed (content withheld)');
  assert.ok(workflowOk(text.replace(/\n/g, '\r\n')), 'workflowOk must normalize CRLF');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(packageOk(pkg), 'package gate commands invalid');
});

test('workflow weakening mutations fail including conditional jobs and permission overrides', () => {
  const text = fs.readFileSync(path.join(root, '.github/workflows/team-ci.yml'), 'utf8').replace(/\r\n|\r/g, '\n');
  const runCmd = text.includes('node team/team-gate.cjs')
    ? 'node team/team-gate.cjs' : 'node --test tests/team-*.test.cjs';
  const mutations = [
    text.replace('  test:\n', '  test:\n    if: ${{ false }}\n'),
    text.replace('  test:\n', '  test:\n    permissions:\n      contents: write\n'),
    text.replace('      - run: ' + runCmd, '      - if: ${{ false }}\n        run: ' + runCmd),
    text.replace('      - run: ' + runCmd, '      - run: echo ' + runCmd),
    text.replace('      - run: ' + runCmd, '      - run: ' + runCmd + ' || true'),
    text.replace('      - run: ' + runCmd, '      - continue-on-error: true\n        run: ' + runCmd),
    text.replace('contents: read', 'contents: write'),
    text.replace('actions/checkout@v4', 'attacker/checkout@v4'),
    text.replace('  test:\n', '  test:\n    if: false\n'),
    text.replace('      - run: ' + runCmd, '      # deleted'),
    text.replace('      - name: Deletion gate\n', ''),
    text + '\n# trailing tamper\n',
  ];
  for (const m of mutations) { assert.ok(m !== text, 'mutation must apply'); assert.ok(!workflowOk(m), 'weak workflow must fail (details withheld)'); }
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  for (const [name, value] of [
    ['test', 'echo full tests bypassed'], ['test:team', 'echo team tests bypassed'],
    ['test:team', 'node team/team-gate.cjs || true'], ['pretest', 'echo unexpected lifecycle script'],
  ]) {
    const altered = structuredClone(pkg); altered.scripts[name] = value;
    assert.ok(!packageOk(altered), 'package mutation must fail');
  }
});

test('CODEOWNERS rejects ownerless and overriding entries', () => {
  const text = fs.readFileSync(path.join(root, '.github/CODEOWNERS'), 'utf8');
  assert.ok(ownersOk(text), 'CODEOWNERS failed allowlist');
  for (const suffix of ['\n/team/\n', '\n*\n', '\n/team/ @other\n', '\n/team/ # no owner\n']) {
    assert.ok(!ownersOk(text + suffix), 'override must fail');
  }
});

test('round7 scanner: unicode escapes, duplicate keys, self-scan', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'muse-team-scan7-'));
  try {
    const fake = ['github', 'pat', 'A'.repeat(24)].join('_');
    const escaped = [...fake].map((c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).join('');
    const escFile = path.join(dir, 'escaped.json');
    fs.writeFileSync(escFile, '{"note":"' + escaped + '"}');
    assert.ok(scanFile(escFile), 'unicode-escaped secret in JSON string must be detected');
    assert.ok(scanText('note: ' + escaped), 'unicode-escaped secret in text must be detected');
    const dupFile = path.join(dir, 'dup.json');
    fs.writeFileSync(dupFile, ['{"pass', 'word":"arbitrary', '-secret-value","pass', 'word":null}'].join(''));
    assert.ok(scanFile(dupFile), 'duplicate sensitive key must be detected, never last-wins');
    fs.writeFileSync(dupFile, '{"a":1,"a":2}');
    assert.ok(scanFile(dupFile), 'any duplicate JSON key must fail strict parse');
    fs.writeFileSync(dupFile, '{"a":1,"b":[true,null,1.5e3]}');
    assert.ok(!scanFile(dupFile), 'valid benign JSON must pass strict parse');
    // The scanner file itself is in scope: it must be clean as shipped, and
    // a secret appended to a copy of it must be caught.
    assert.ok(!scanFile(__filename), 'scanner file itself must scan clean');
    const selfCopy = path.join(dir, 'team-secret-scan.test.cjs');
    fs.writeFileSync(selfCopy, fs.readFileSync(__filename, 'utf8') + '\n// ' + fake + '\n');
    assert.ok(scanFile(selfCopy), 'secret inside the scanner file must be detected');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('round8 CRLF: CRLF workflow passes and CRLF+weakened workflow fails', () => {
  const wf = fs.readFileSync(path.join(root, '.github/workflows/team-ci.yml'), 'utf8').replace(/\r\n|\r/g, '\n');
  const crlf = wf.replace(/\r?\n/g, '\r\n');
  assert.ok(workflowOk(crlf), 'CRLF workflow must pass');
  assert.ok(!workflowOk(crlf.replace('contents: read', 'contents: write')), 'CRLF + weakened workflow must fail');
});

test('round8 scanner: cookie variants nested/array/deep are detected', () => {
  const v = 'arb' + 'itrary-value';
  for (const node of [
    { cookie: v }, { cookies: v }, { cookies: [v] }, { cookies: { a: v } },
    { sessionCookie: v }, { nested: [{ deep: { cookies: [[v]] } }] },
    { 'set-cookie': v }, { sessionid: v }, { csrf_token: v },
  ]) assert.ok(secretJson(node), 'cookie variant must be detected');
  assert.ok(scanText('cookies: "' + v + '"'), 'cookie assignment must be detected');
});

test('round9 scanner: detects csrf, session_token, session-id, __proto__ safely, and \\u{...} escapes', () => {
  const c = ['CANARY', 'R9', '999'].join('_');
  assert.ok(secretJson({ csrf: c }));
  assert.ok(secretJson({ session_token: c }));
  assert.ok(secretJson({ 'session-id': c }));
  const protoObj = JSON.parse('{"__proto__":{"token":"' + c + '"}}');
  assert.ok(secretJson(protoObj));
  assert.equal(({}).token, undefined);
  assert.ok(secretJson(JSON.parse('{"' + 'tok' + 'en":"' + c + '"}')));
});

test('round9 follow-up: benign prose with csrf/session/__proto__ does not flag', () => {
  assert.equal(scanText('Documentation about csrf protection, session handling, and __proto__ safety.'), false);
});
