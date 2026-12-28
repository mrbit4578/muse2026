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
  /(api[_-]?key|secret|password|passwd|token|authorization)\s*[:=]\s*['"][^'"]{8,}['"]/i,
];
const SECRET_KEYS = /^(password|passwd|pwd|tokens?|access[_-]?tokens?|refresh[_-]?tokens?|api[_-]?key|secret|client[_-]?secret|authorization|private[_-]?key)$/i;
const PLACEHOLDER = /^(|null|none|false|true|changeme|placeholder|example|redacted|\*+|x+|<[^>]*>)$/i;
function scanText(s) { return PATTERNS.some((p) => p.test(s)); }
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
    try { return secretJson(JSON.parse(s)); } catch (_) { return true; }
  }
  return false;
}
test('secret scanner detects numeric and nested secrets without leaking values', () => {
  const fake = ['sk', 'ant', 'A1b2C3d4E5f6G7h8I9j0'].join('-');
  assert.ok(scanText('key = "' + fake + '"'), 'secret shape must be detected');
  assert.ok(!scanText('task-review-dashboard-2026'), 'embedded sk must not match');
  assert.ok(secretJson({ password: 1234 }), 'numeric password must be detected');
  assert.ok(secretJson({ token: [[{ value: 'arbitrary' }]] }), 'nested token must be detected');
  assert.ok(!secretJson({ rules: { secretsInRepo: false } }), 'boolean rule must not match');
  assert.ok(secretJson({ tokens: ['arbitrary'] }), 'plural token list must be detected');
  assert.ok(secretJson([{ token: 'arbitrary' }]), 'token field inside an array must be detected');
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
    for (const file of files) if (file !== __filename && scanFile(file)) bad = true;
  } catch (_) { bad = true; }
  assert.ok(!bad, 'secret-like pattern, invalid JSON, or unreadable scope (details withheld)');
});

test('workflow and package commands are exact structural allowlists', () => {
  const text = fs.readFileSync(path.join(root, '.github/workflows/team-ci.yml'), 'utf8');
  assert.ok(workflowOk(text), 'workflow structural gate failed (content withheld)');
  assert.ok(workflowOk(text.replace(/\n/g, '\r\n')), 'workflowOk must normalize CRLF');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(packageOk(pkg), 'package gate commands invalid');
});

test('workflow weakening mutations fail including conditional jobs and permission overrides', () => {
  const text = fs.readFileSync(path.join(root, '.github/workflows/team-ci.yml'), 'utf8');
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
