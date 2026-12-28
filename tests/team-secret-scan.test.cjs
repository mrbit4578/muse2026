'use strict';
// River round3+4: secret scan gate. Scans team/, .github/, public/team.html,
// package.json and team tests. Reports file/field names only, never values.
// JSON files are also walked structurally: a nested password/token/apiKey/
// secret/authorization field with a real value fails even when short.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const PATTERNS = [
  // (?<![A-Za-z0-9]) so 'task-review-dashboard-2026' / 'task-implementation-
  // guide.md' (sk- inside a word) are not false positives.
  /(?<![A-Za-z0-9])sk-(ant-)?[A-Za-z0-9_-]{16,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /AIza[0-9A-Za-z_-]{30,}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /Bearer\s+[A-Za-z0-9._-]{20,}/,
  /(api[_-]?key|secret|password|passwd|token|authorization)\s*[:=]\s*['"][^'"]{8,}['"]/i,
];
const SECRET_KEYS = /^(password|passwd|pwd|token|access[_-]?token|refresh[_-]?token|api[_-]?key|secret|client[_-]?secret|authorization|private[_-]?key)$/i;
const PLACEHOLDER = /^(|null|none|false|true|changeme|placeholder|example|redacted|\*+|x+|<[^>]*>)$/i;

function collect(dir, out) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) collect(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

// Returns field paths (never values) of secret-bearing JSON keys.
function secretJsonFields(node, trail, out) {
  if (Array.isArray(node)) {
    node.forEach((v, i) => secretJsonFields(v, trail + '[' + i + ']', out));
  } else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      const here = trail ? trail + '.' + k : k;
      if (SECRET_KEYS.test(k) && typeof v === 'string' && !PLACEHOLDER.test(v.trim())) {
        out.push(here);
      }
      secretJsonFields(v, here, out);
    }
  }
  return out;
}

function scanText(s) {
  return PATTERNS.some((p) => p.test(s));
}

test('secret scanner catches real shapes, ignores sk- inside words', () => {
  const fake = ['sk', 'ant', 'A1b2C3d4E5f6G7h8I9j0'].join('-');
  assert.ok(scanText('key = "' + fake + '"'), 'sk-ant key shape must be caught');
  assert.ok(!scanText('task-review-dashboard-2026'), 'sk- inside task- must not false-positive');
  assert.ok(!scanText('docs/task-implementation-guide.md'), 'sk- inside task- must not false-positive');
  assert.deepEqual(secretJsonFields({ a: [{ password: 'hunter2x' }] }, '', []), ['a[0].password']);
  assert.deepEqual(secretJsonFields({ nested: { apiKey: 'abc123' } }, '', []), ['nested.apiKey']);
  assert.deepEqual(secretJsonFields({ rules: { secretsInRepo: false } }, '', []), []);
});

test('no secret-like values in team/, .github/, public/team.html, package.json, team tests', () => {
  const files = [
    ...collect(path.join(root, 'team'), []),
    ...collect(path.join(root, '.github'), []),
    ...collect(path.join(root, 'tests'), []).filter((f) => /team-.*\.test\.cjs$/.test(f)),
  ];
  const teamHtml = path.join(root, 'public', 'team.html');
  if (fs.existsSync(teamHtml)) files.push(teamHtml);
  const pkgJson = path.join(root, 'package.json');
  if (fs.existsSync(pkgJson)) files.push(pkgJson);
  const relFiles = new Set(files.map((f) => path.relative(root, f).replace(/\\/g, '/')));
  for (const req of ['team/board.json', 'team/registry.json', '.github/workflows/team-ci.yml', 'package.json',
    'tests/team-board.test.cjs', 'tests/team-live-validate.test.cjs', 'tests/team-secret-scan.test.cjs']) {
    assert.ok(relFiles.has(req), 'secret scan scope missing required file: ' + req);
  }
  // Once the dashboard lands (PR7), its behavior test becomes mandatory too.
  if (fs.existsSync(teamHtml)) {
    assert.ok(relFiles.has('tests/team-dashboard.test.cjs'),
      'public/team.html present but tests/team-dashboard.test.cjs missing (deletion gate)');
  }
  const self = __filename;
  const bad = [];
  for (const f of files) {
    if (f === self) continue; // pattern literals live here; CODEOWNERS guards this file
    const rel = path.relative(root, f).replace(/\\/g, '/');
    const s = fs.readFileSync(f, 'utf8');
    if (scanText(s)) bad.push(rel);
    if (rel.endsWith('.json')) {
      let parsed = null;
      try { parsed = JSON.parse(s); } catch (_e) { bad.push(rel + ' (invalid JSON)'); }
      if (parsed) {
        for (const field of secretJsonFields(parsed, '', [])) bad.push(rel + ':' + field);
      }
    }
  }
  assert.deepEqual(bad, [], 'secret-like pattern in: ' + bad.join(', '));
});

// Structural checks: commented-out lines do not count.
function activeLines(text) {
  return text.split('\n').filter((l) => !/^\s*#/.test(l));
}

test('workflow structure: read-only permissions + real (uncommented) team test step', () => {
  const wfPath = path.join(root, '.github', 'workflows', 'team-ci.yml');
  assert.ok(fs.existsSync(wfPath), 'team-ci.yml must exist');
  const lines = activeLines(fs.readFileSync(wfPath, 'utf8'));
  const joined = lines.join('\n');
  assert.match(joined, /^permissions:\s*\n\s+contents:\s*read\s*$/m,
    'workflow must declare permissions: contents: read (uncommented)');
  assert.doesNotMatch(joined, /contents:\s*write/, 'workflow must not grant contents: write');
  const runLines = lines.filter((l) => /^\s*(-\s+)?run:/.test(l));
  assert.ok(runLines.some((l) => /node --test tests\/team-\*\.test\.cjs/.test(l)),
    'workflow needs an uncommented run step: node --test tests/team-*.test.cjs');
  for (const p of ['team/**', 'tests/team-*.test.cjs', 'public/team.html', 'package.json']) {
    assert.ok(lines.some((l) => l.includes("'" + p + "'") || l.includes('"' + p + '"') || l.trim() === '- ' + p),
      'workflow path filter missing: ' + p);
  }
});

test('CODEOWNERS structure: uncommented entries with owners for gate paths', () => {
  const coPath = path.join(root, '.github', 'CODEOWNERS');
  assert.ok(fs.existsSync(coPath), 'CODEOWNERS must exist');
  const entries = activeLines(fs.readFileSync(coPath, 'utf8'))
    .map((l) => l.trim()).filter(Boolean)
    .map((l) => l.split(/\s+/));
  for (const entry of ['/team/', '/tests/team-*.test.cjs', '/public/team.html',
    '/.github/workflows/', '/.github/CODEOWNERS', '/package.json']) {
    const hit = entries.find((parts) => parts[0] === entry);
    assert.ok(hit, 'CODEOWNERS missing uncommented entry: ' + entry);
    assert.ok(hit.slice(1).some((o) => /^@[A-Za-z0-9-]+(\/[A-Za-z0-9-]+)?$/.test(o)),
      'CODEOWNERS entry needs an @owner: ' + entry);
  }
});
