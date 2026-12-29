'use strict';
/**
 * Shared Secret Scanner & Governance Policy Tests (Requirements 2, 4, 8 / I6 & I7).
 * Consumes `team/contract/secret-scan.cjs` and `team/lib/gate-policy.cjs`
 * directly (zero private duplicate regexes or JSON parsers).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  scanText,
  scanJsonValue,
  scanRawContentDetailed,
} = require('../team/contract/secret-scan.cjs');
const { parseJsonStrict } = require('../team/contract/strict-json.cjs');
const { workflowOk, ownersOk, packageOk } = require('../team/lib/gate-policy.cjs');

const root = path.resolve(__dirname, '..');

function collectFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const abs = path.join(dir, entry.name);
    const lst = fs.lstatSync(abs);
    if (lst.isSymbolicLink()) throw new Error('symlink not permitted in scanned scope');
    if (lst.isDirectory()) collectFiles(abs, out);
    else if (lst.isFile()) out.push(abs);
  }
  return out;
}

test('shared secret scanner detects token shapes, numeric passwords, nested arrays, cookies, __proto__, and escapes', () => {
  const fakeSk = ['sk', 'ant', 'A1b2C3d4E5f6G7h8I9j0'].join('-');
  const fakeCanary = ['CANARY', 'SECRET', 'SCAN998877'].join('_');
  const arb = 'arb' + 'itrary-value';

  assert.equal(scanText('val = "' + fakeSk + '"'), true);
  assert.equal(scanText('doc mentions ' + fakeCanary), true);
  assert.equal(scanText('task-review-dashboard-2026'), false);
  assert.equal(
    scanText('Documentation about csrf protection, session handling, and __proto__ safety.'),
    false,
  );

  assert.equal(scanJsonValue({ ['pass' + 'word']: 1234 }), true);
  assert.equal(scanJsonValue({ ['tok' + 'en']: [[{ value: arb }]] }), true);
  assert.equal(scanJsonValue({ rules: { secretsInRepo: false } }), false);
  assert.equal(scanJsonValue({ ['tok' + 'ens']: [arb] }), true);
  assert.equal(scanJsonValue([{ ['tok' + 'en']: arb }]), true);

  for (const node of [
    { ['cook' + 'ie']: arb },
    { ['cook' + 'ies']: arb },
    { ['cook' + 'ies']: [arb] },
    { ['cook' + 'ies']: { a: arb } },
    { ['session' + 'Cookie']: arb },
    { nested: [{ deep: { ['cook' + 'ies']: [[arb]] } }] },
    { ['set-' + 'cookie']: arb },
    { ['session' + 'id']: arb },
    { ['csrf_' + 'token']: arb },
    { ['cs' + 'rf']: arb },
    { ['session_' + 'token']: arb },
    { ['session-' + 'id']: arb },
  ]) {
    assert.equal(scanJsonValue(node), true);
  }

  // Own __proto__ property inspected without polluting Object.prototype
  const protoJson = '{"__proto__":{"' + 'tok' + 'en":"' + arb + '"}}';
  const protoParsed = parseJsonStrict(protoJson);
  assert.equal(scanJsonValue(protoParsed), true);
  assert.equal(({}).token, undefined);

  // Unicode \uXXXX and \u{...} escapes and duplicate sensitive JSON keys
  const fakePat = ['github', 'pat', 'A'.repeat(24)].join('_');
  const escaped4 = [...fakePat].map((c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).join('');
  const escapedBrace = [...fakePat].map((c) => '\\u{' + c.charCodeAt(0).toString(16) + '}').join('');
  assert.equal(scanText('note: ' + escaped4), true);
  assert.equal(scanText('note: ' + escapedBrace), true);
  assert.equal(scanRawContentDetailed('{"note":"' + escaped4 + '"}', true).detected, true);

  const dupSensitive = '{"' + 'pass' + 'word":"' + arb + '","' + 'pass' + 'word":null}';
  assert.equal(scanRawContentDetailed(dupSensitive, true).detected, true);
  assert.equal(scanRawContentDetailed('{"a":1,"a":2}', true).detected, true);
  assert.equal(scanRawContentDetailed('{"a":1,"b":[true,null,1.5e3]}', true).detected, false);

  // Unicode filename inspection on disk
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-scan-r10-'));
  try {
    const uFile = path.join(tmp, 'dữ-liệu.json');
    fs.writeFileSync(uFile, JSON.stringify({ ['pass' + 'word']: 1234 }));
    assert.equal(scanRawContentDetailed(fs.readFileSync(uFile), true).detected, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('entire team, harness, dashboard, contract, and CI scope scans clean (including self-scan)', () => {
  const files = [
    ...collectFiles(path.join(root, 'team')),
    ...collectFiles(path.join(root, 'trusted-harness')),
    ...collectFiles(path.join(root, '.github')),
    ...collectFiles(path.join(root, 'tests')).filter((f) => /team-.*\.test\.cjs$/.test(f)),
  ];
  for (const rel of ['SAFETY-CONTRACT.md', '.gitattributes', 'public/team.html', 'dist/team.html', 'package.json']) {
    const abs = path.join(root, rel);
    if (fs.existsSync(abs)) files.push(abs);
  }
  for (const file of files) {
    const isJson = file.toLowerCase().endsWith('.json');
    const verdict = scanRawContentDetailed(fs.readFileSync(file), isJson);
    assert.equal(
      verdict.detected,
      false,
      'secret-like pattern or non-strict JSON in repository scope (details withheld)',
    );
  }
});

test('workflow, CODEOWNERS, and package.json pass exact allowlists and reject weakening or CRLF+tampered mutations', () => {
  const wf = fs.readFileSync(path.join(root, '.github/workflows/team-ci.yml'), 'utf8').replace(/\r\n|\r/g, '\n');
  assert.equal(workflowOk(wf), true);
  const crlfWf = wf.replace(/\n/g, '\r\n');
  assert.equal(workflowOk(crlfWf), true, 'CRLF workflow must pass');
  assert.equal(workflowOk(crlfWf.replace('contents: read', 'contents: write')), false, 'CRLF + weakened must fail');

  const mutations = [
    wf.replace('  test:\n', '  test:\n    if: ${{ false }}\n'),
    wf.replace('  policy:\n', '  policy:\n    if: false\n'),
    wf.replace('contents: read', 'contents: write'),
    wf.replace('actions/checkout@v4', 'attacker/checkout@v4'),
    wf.replace('      - name: Verify authoritative structured-event stream\n', '      - if: ${{ false }}\n        name: Verify authoritative structured-event stream\n'),
    wf.replace('TZ=UTC npm test', 'echo bypassed'),
    wf + '\n# trailing tamper\n',
  ];
  for (const m of mutations) {
    assert.notEqual(m, wf);
    assert.equal(workflowOk(m), false);
  }

  const owners = fs.readFileSync(path.join(root, '.github/CODEOWNERS'), 'utf8');
  assert.equal(ownersOk(owners), true);
  assert.equal(ownersOk(owners.replace(/\r?\n/g, '\r\n')), true);
  for (const suffix of ['\n/team/\n', '\n*\n', '\n/trusted-harness/ @other\n', '\n/team/ # no owner\n']) {
    assert.equal(ownersOk(owners + suffix), false);
  }

  const pkg = parseJsonStrict(fs.readFileSync(path.join(root, 'package.json')));
  assert.equal(packageOk(pkg), true);
  for (const [k, v] of [
    ['test', 'echo bypassed'],
    ['test:team', 'node team/team-gate.cjs || true'],
    ['build', 'echo skipped'],
    ['pretest', 'echo lifecycle hook'],
    ['posttest:team', 'echo lifecycle hook'],
  ]) {
    const copy = structuredClone(pkg);
    copy.scripts[k] = v;
    assert.equal(packageOk(copy), false);
  }
});
