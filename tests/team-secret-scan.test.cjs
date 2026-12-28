'use strict';
// River round3+4+5: secret scan + workflow/CODEOWNERS structural gate.
// LOG-LEAK RULE (absolute): every assertion is boolean + FIXED message.
// No assert.match/deepEqual on file content, no values, no unsanitized
// JSON keys or filenames in output — a PAT in the workflow, an inline
// comment, or a JSON key containing "password" fails without the PAT
// substring ever reaching CI logs. No js-yaml dependency: the workflow
// parser below is a small indentation parser for this file's shape,
// proven by mutation tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const PATTERNS = [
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
// Field paths are sanitized segment-by-segment: anything that is not a
// plain identifier becomes (redacted-key), so a secret-bearing key name
// can never be echoed.
function safeSegment(k) { return /^[A-Za-z0-9_-]+$/.test(k) ? k : '(redacted-key)'; }
function secretJsonFields(node, trail, out) {
  if (Array.isArray(node)) {
    node.forEach((v, i) => secretJsonFields(v, trail + '[' + i + ']', out));
  } else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      const here = trail ? trail + '.' + safeSegment(k) : safeSegment(k);
      if (SECRET_KEYS.test(k) && typeof v === 'string' && !PLACEHOLDER.test(v.trim())) out.push(here);
      secretJsonFields(v, here, out);
    }
  }
  return out;
}
function scanText(s) { return PATTERNS.some((p) => p.test(s)); }
function safeRel(rel) { return rel.split('/').map((seg) => (/^[A-Za-z0-9._-]+$/.test(seg) ? seg : '(redacted-path)')).join('/'); }

test('secret scanner catches real shapes, ignores sk- inside words, sanitizes keys', () => {
  const fake = ['sk', 'ant', 'A1b2C3d4E5f6G7h8I9j0'].join('-');
  assert.ok(scanText('key = "' + fake + '"') === true, 'sk-ant shape must be caught');
  assert.ok(scanText('task-review-dashboard-2026') === false, 'sk- inside task- must not false-positive');
  const fakePat = ['github', 'pat', 'FAKEFAKEFAKEFAKEFAKEFAKE'].join('_');
  assert.ok(scanText('# ' + fakePat) === true, 'PAT in inline comment must be caught');
  assert.ok(scanText('permissions: write-all # ' + fakePat) === true, 'PAT in wrong-permissions workflow must be caught');
  const fields = secretJsonFields({ [fakePat + ' password']: { password: 'hunter2x' } }, '', []);
  assert.ok(fields.length === 1 && fields[0] === '(redacted-key).password', 'secret JSON field path must be sanitized');
  assert.ok(!fields.join(',').includes('FAKE'), 'field path must never contain secret substring');
  assert.ok(secretJsonFields({ rules: { secretsInRepo: false } }, '', []).length === 0, 'boolean rule is not a secret');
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
    assert.ok(relFiles.has(req) === true, 'secret scan scope missing a required file (name withheld)');
  }
  // Merge-order aware deletion gate: before PR7 lands, neither dashboard
  // file exists and this passes; once either the html or its required-file
  // test has landed, BOTH html and behavior test are mandatory, so deleting
  // public/team.html + tests/team-dashboard.test.cjs after merge fails.
  const dashboardLanded = fs.existsSync(teamHtml)
    || fs.existsSync(path.join(root, 'tests', 'team-dashboard-required.test.cjs'));
  if (dashboardLanded) {
    assert.ok(relFiles.has('public/team.html') === true, 'dashboard landed but public/team.html missing (deletion gate)');
    assert.ok(relFiles.has('tests/team-dashboard.test.cjs') === true, 'dashboard landed but behavior test missing (deletion gate)');
  }
  const self = __filename;
  let badCount = 0;
  for (const f of files) {
    if (f === self) continue;
    const rel = safeRel(path.relative(root, f).replace(/\\/g, '/'));
    const s = fs.readFileSync(f, 'utf8');
    if (scanText(s)) badCount += 1;
    if (rel.endsWith('.json')) {
      let parsed = null;
      try { parsed = JSON.parse(s); } catch (_e) { badCount += 1; }
      if (parsed && secretJsonFields(parsed, '', []).length > 0) badCount += 1;
    }
  }
  assert.ok(badCount === 0, 'secret-like pattern found in scanned scope (file/field/value withheld)');
});

// --- Minimal structural workflow parser (no js-yaml dependency).
function stripInlineComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).replace(/\s+$/, '');
  }
  return line;
}
function parseWorkflow(text) {
  const out = { permissions: {}, paths: {}, branches: {}, runs: [], uses: [], ifs: [], continueOnError: [], nodeVersion: null, runsOn: null };
  const rawLines = text.split('\n');
  const stack = []; // {indent, key}
  let event = null;
  let inPaths = false;
  let inBranches = false;
  let blockRun = null; // {indent, lines}
  const flushBlock = () => { if (blockRun) { out.runs.push(blockRun.lines.join('\n').trim()); blockRun = null; } };
  for (const raw of rawLines) {
    if (/\t/.test(raw)) return null;
    const line = stripInlineComment(raw);
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    const content = line.trim();
    if (blockRun) {
      if (indent > blockRun.indent) { blockRun.lines.push(content); continue; }
      flushBlock();
    }
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const pathKeys = stack.map((x) => x.key);
    if (content.startsWith('- ')) {
      const item = content.slice(2).trim();
      if (inPaths && event && indent >= 6) {
        (out.paths[event] = out.paths[event] || []).push(item.replace(/^['"]|['"]$/g, ''));
        continue;
      }
      if (inBranches && event && indent >= 6) {
        (out.branches[event] = out.branches[event] || []).push(item.replace(/^['"]|['"]$/g, ''));
        continue;
      }
      // step item: fall through to key parsing with the dash stripped
      const stepContent = item;
      const m = /^([A-Za-z-]+):\s*(.*)$/.exec(stepContent);
      if (m) {
        stack.push({ indent, key: '-' });
        handleKey(m[1], m[2], indent + 2);
      }
      continue;
    }
    const m = /^('on'|"on"|[A-Za-z0-9_-]+):\s*(.*)$/.exec(content);
    if (!m) return null;
    const key = m[1].replace(/['"]/g, '');
    const value = m[2].trim();
    if (indent === 0) { event = null; inPaths = false; inBranches = false; }
    if (pathKeys[0] === 'on' && indent === 2) { event = key; inPaths = false; inBranches = false; }
    if (key === 'paths' && event) inPaths = true; else if (indent <= 4 && key !== 'paths') inPaths = false;
    if (key === 'branches' && event) inBranches = true; else if (indent <= 4 && key !== 'branches') inBranches = false;
    if (pathKeys[0] === 'permissions' && indent === 2) out.permissions[key] = value;
    if (key === 'permissions' && indent === 0 && value) out.permissions.__scalar = value;
    handleKey(key, value, indent);
    stack.push({ indent, key });
  }
  flushBlock();
  function handleKey(key, value, indent) {
    if (key === 'run') {
      if (value === '|' || value === '>') blockRun = { indent, lines: [] };
      else out.runs.push(value);
    } else if (key === 'uses') out.uses.push(value);
    else if (key === 'if') out.ifs.push(value);
    else if (key === 'continue-on-error') out.continueOnError.push(value);
    else if (key === 'node-version') out.nodeVersion = value;
    else if (key === 'runs-on') out.runsOn = value;
  }
  return out;
}
const REQUIRED_PATHS = ['team/**', 'tests/team-*.test.cjs', 'public/team.html', 'package.json', '.github/workflows/team-ci.yml', '.github/CODEOWNERS'];
function workflowOk(text) {
  const w = parseWorkflow(text);
  if (!w) return false;
  const permKeys = Object.keys(w.permissions);
  if (permKeys.length !== 1 || w.permissions.contents !== 'read') return false;
  for (const ev of ['pull_request', 'push']) {
    const paths = w.paths[ev] || [];
    for (const p of REQUIRED_PATHS) if (!paths.includes(p)) return false;
  }
  if (!(w.branches.push || []).includes('main')) return false;
  if (w.runsOn !== 'ubuntu-latest') return false;
  if (w.ifs.some((v) => /^false$/i.test(v.trim()))) return false;
  if (w.continueOnError.some((v) => /^true$/i.test(v.trim()))) return false;
  if (!w.uses.some((u) => /^actions\/checkout@/.test(u))) return false;
  if (!w.uses.some((u) => /^actions\/setup-node@/.test(u))) return false;
  if (String(w.nodeVersion) !== '20') return false;
  // The gate command must be a real run step, exactly — echo placeholder,
  // comment-only, or masked with || true all fail.
  if (!w.runs.some((r) => r === 'node --test tests/team-*.test.cjs')) return false;
  if (w.runs.some((r) => r.includes('node --test') && r !== 'node --test tests/team-*.test.cjs')) return false;
  return true;
}

test('workflow structure: exact permissions, triggers, real test step (boolean only)', () => {
  const wfPath = path.join(root, '.github', 'workflows', 'team-ci.yml');
  assert.ok(fs.existsSync(wfPath) === true, 'team-ci.yml must exist');
  const text = fs.readFileSync(wfPath, 'utf8');
  assert.ok(workflowOk(text) === true, 'workflow structural gate failed (content withheld)');
  // npm test and CI run the identical team gate command: no divergence.
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(typeof pkg.scripts.test === 'string'
    && pkg.scripts.test.includes('node --test tests/team-*.test.cjs'), 'npm test must include the CI team gate command');
});

test('round5 mutation: workflow weakening fails structural gate', () => {
  const text = fs.readFileSync(path.join(root, '.github', 'workflows', 'team-ci.yml'), 'utf8');
  const mutations = [
    text.replace('run: node --test tests/team-*.test.cjs', 'run: echo "node --test tests/team-*.test.cjs"'),
    text.replace('run: node --test tests/team-*.test.cjs', '# run: node --test tests/team-*.test.cjs'),
    text.replace('run: node --test tests/team-*.test.cjs', 'run: echo hi # node --test tests/team-*.test.cjs'),
    text.replace('run: node --test tests/team-*.test.cjs', 'run: node --test tests/team-*.test.cjs || true'),
    text.replace('  test:\n', '  test:\n    if: false\n'),
    text.replace("      - 'team/**'\n", ''),
    text.replace('permissions:\n  contents: read', 'permissions: write-all'),
    text.replace('  contents: read', '  contents: write'),
    text.replace('  contents: read', '  contents: read\n  issues: write'),
    text.replace('      - run: node --test', '      - continue-on-error: true\n        run: node --test'),
  ];
  for (const mutated of mutations) {
    assert.ok(mutated !== text, 'mutation must change workflow text');
    assert.ok(workflowOk(mutated) === false, 'weakened workflow must fail structural gate (content withheld)');
  }
});

test('CODEOWNERS structure: uncommented entries with owners for gate paths', () => {
  const coPath = path.join(root, '.github', 'CODEOWNERS');
  assert.ok(fs.existsSync(coPath) === true, 'CODEOWNERS must exist');
  const entries = fs.readFileSync(coPath, 'utf8').split('\n')
    .map((l) => stripInlineComment(l).trim()).filter(Boolean)
    .map((l) => l.split(/\s+/));
  for (const entry of ['/team/', '/tests/team-*.test.cjs', '/public/team.html',
    '/.github/workflows/', '/.github/CODEOWNERS', '/package.json']) {
    const hit = entries.find((parts) => parts[0] === entry);
    assert.ok(Boolean(hit) === true, 'CODEOWNERS missing a required entry (name withheld)');
    assert.ok(hit.slice(1).some((o) => /^@[A-Za-z0-9-]+(\/[A-Za-z0-9-]+)?$/.test(o)) === true, 'CODEOWNERS entry needs an @owner');
  }
});
