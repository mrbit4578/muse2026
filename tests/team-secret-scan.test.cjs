'use strict';
// River round3: secret scan gate. Scans team/, .github/, public/team.html and
// team tests; reports file names only, never the matched value.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const PATTERNS = [
  /sk-(ant-)?[A-Za-z0-9_-]{16,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /AIza[0-9A-Za-z_-]{30,}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /Bearer\s+[A-Za-z0-9._-]{20,}/,
  /(api[_-]?key|secret|password|passwd|token)\s*[:=]\s*['"][^'"]{12,}['"]/i,
];

function collect(dir, out) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) collect(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

test('no secret-like values in team/, .github/, public/team.html, team tests', () => {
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
  for (const req of ['team/board.json', 'team/registry.json', '.github/workflows/team-ci.yml', 'package.json']) {
    assert.ok(relFiles.has(req), 'secret scan scope missing required file: ' + req);
  }
  const self = __filename;
  const bad = [];
  for (const f of files) {
    if (f === self) continue; // pattern literals live here; CODEOWNERS guards this file
    const s = fs.readFileSync(f, 'utf8');
    if (PATTERNS.some((p) => p.test(s))) bad.push(path.relative(root, f));
  }
  assert.deepEqual(bad, [], 'secret-like pattern in: ' + bad.join(', '));
});

test('workflow-deletion/weakening gate and CODEOWNERS coverage', () => {
  const wfPath = path.join(root, '.github', 'workflows', 'team-ci.yml');
  assert.equal(fs.existsSync(wfPath), true, 'team-ci.yml must exist');
  const wf = fs.readFileSync(wfPath, 'utf8');
  assert.match(wf, /permissions:\s*\n\s*contents:\s*read/);
  assert.match(wf, /node --test tests\/team-\*\.test\.cjs/);

  const coPath = path.join(root, '.github', 'CODEOWNERS');
  assert.equal(fs.existsSync(coPath), true, 'CODEOWNERS must exist');
  const co = fs.readFileSync(coPath, 'utf8');
  for (const entry of ['/team/', '/tests/team-*.test.cjs', '/public/team.html', '/.github/workflows/']) {
    assert.ok(co.includes(entry), 'CODEOWNERS missing entry: ' + entry);
  }
});
