'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { BASELINE, validate, preflight, baseHasDashboard } = require('../team/team-gate.cjs');
const root = path.resolve(__dirname, '..');
function fixture() {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'muse-team-gate-'));
  for (const p of BASELINE.required) {
    const dest = path.join(dir, p); fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (p === 'team/required-files.json') fs.writeFileSync(dest, JSON.stringify(BASELINE));
    else fs.copyFileSync(path.join(root, p), dest);
  }
  return dir;
}
function run(fn) { const dir = fixture(); try { fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); } }
function add(dir, p) { const dest = path.join(dir, p); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, 'fixture'); }

test('manifest gate fails for every required file deletion and altered manifest', () => run((dir) => {
  assert.ok(validate(dir, {}).length >= BASELINE.tests.length);
  for (const p of BASELINE.required) {
    const file = path.join(dir, p); const old = fs.readFileSync(file); fs.unlinkSync(file);
    assert.throws(() => validate(dir, {}), undefined, 'required deletion must fail');
    fs.writeFileSync(file, old);
  }
  const changed = structuredClone(BASELINE); changed.tests.pop();
  fs.writeFileSync(path.join(dir, 'team/required-files.json'), JSON.stringify(changed));
  assert.throws(() => validate(dir, {}), undefined, 'removing test from manifest must fail');
}));

test('any dashboard artifact activates all four required files', () => run((dir) => {
  for (const p of BASELINE.dashboard) {
    add(dir, p);
    assert.throws(() => validate(dir, {}), undefined, 'partial dashboard must fail');
    fs.unlinkSync(path.join(dir, p));
  }
  for (const p of BASELINE.dashboard) add(dir, p);
  const tests = validate(dir, {});
  assert.ok(BASELINE.dashboard.filter((p) => p.endsWith('.test.cjs')).every((p) => tests.includes(p)));
  for (const p of BASELINE.dashboard) {
    const f = path.join(dir, p); fs.unlinkSync(f);
    assert.throws(() => validate(dir, {}), undefined, 'dashboard deletion must fail'); add(dir, p);
  }
}));

test('base dashboard catches deletion of every artifact; unavailable PR base fails closed', () => run((dir) => {
  assert.throws(() => validate(dir, {}, () => true), undefined, 'base marker requires dashboard');
  assert.throws(() => validate(dir, { GITHUB_EVENT_NAME: 'pull_request' }), undefined, 'missing PR base must fail');
  const eventFile = path.join(dir, 'event.json');
  fs.writeFileSync(eventFile, JSON.stringify({ pull_request: { base: { sha: 'a'.repeat(40) } } }));
  const env = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: eventFile };
  const git = (_cmd, args) => { if (args[2].includes(':') && !args[2].endsWith(':team/dashboard-required.json')) throw new Error('not found'); };
  assert.ok(baseHasDashboard(dir, env, git), 'base marker must be detected');
  assert.throws(() => baseHasDashboard(dir, env, () => { throw new Error('no commit'); }), undefined, 'unavailable commit must fail');
}));


test('shared preflight rejects skipped workflow, missing deletion step and either npm echo substitution', () => run((dir) => {
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  const write = (p, value) => fs.writeFileSync(path.join(dir, p), value);
  const workflowPath = '.github/workflows/team-ci.yml';
  const workflow = read(workflowPath).replace(/\r\n|\r/g, '\n');
  const pkg = read('package.json');
  write(workflowPath, workflow);
  write('.github/CODEOWNERS', read('.github/CODEOWNERS'));
  write('package.json', pkg);
  assert.ok(preflight(dir, {}).length >= BASELINE.tests.length);
  const runLine = workflow.includes('node team/team-gate.cjs\n')
    ? '      - run: node team/team-gate.cjs\n'
    : '      - run: node --test tests/team-*.test.cjs\n';
  for (const mutated of [
    workflow.replace('  test:\n', '  test:\n    if: ${{ false }}\n'),
    workflow.replace('      - name: Deletion gate\n', ''),
    workflow.replace(runLine, '      - if: ${{ false }}\n' + runLine.slice(8)),
    workflow.replace('contents: read', 'contents: write'),
  ]) {
    assert.ok(mutated !== workflow, 'fixture must contain mutation target');
    write(workflowPath, mutated);
    assert.throws(() => preflight(dir, {}), /gate policy invalid/);
  }
  write(workflowPath, workflow);
  for (const name of ['test', 'test:team']) {
    const changed = JSON.parse(pkg);
    changed.scripts[name] = 'echo fake green';
    write('package.json', JSON.stringify(changed));
    assert.throws(() => preflight(dir, {}), /gate policy invalid/);
  }
}));

test('round7 dashboard in HEAD history makes all four files mandatory locally', () => run((dir) => {
  const { historyHasDashboard } = require('../team/team-gate.cjs');
  assert.equal(historyHasDashboard(dir, () => 'a'.repeat(40) + '\n'), true);
  assert.equal(historyHasDashboard(dir, () => ''), false);
  assert.equal(historyHasDashboard(dir, () => { throw new Error('no git'); }), false);
  // All four deleted, no PR base: history alone must fail the gate.
  assert.throws(() => validate(dir, {}, () => false, () => true), undefined,
    'deleting every dashboard artifact must fail when history has them');
  assert.ok(validate(dir, {}, () => false, () => false).length >= BASELINE.tests.length);
}));

test('round8 gate: preflight fails if any mandatory test file is empty, comment-only, or skipped/todo', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { BASELINE, preflight } = require('../team/team-gate.cjs');
  const root = path.join(__dirname, '..');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-gate-empty-'));
  try {
    for (const rel of BASELINE.required) {
      const dst = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(root, rel), dst);
    }
    assert.ok(preflight(tmp, {}).length >= 4);
    for (const t of BASELINE.tests) {
      const p = path.join(tmp, t);
      const orig = fs.readFileSync(p, 'utf8');
      for (const bad of ['', '   \n// only comment\n/* block */\n', "const test = require('node:test'); test.skip('x', () => { assert.ok(1); });", "const test = require('node:test'); test.todo('x');"]) {
        fs.writeFileSync(p, bad);
        assert.throws(() => preflight(tmp, {}), /empty or skipped test file/);
      }
      fs.writeFileSync(p, orig);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('round8 gate: de-wired required tests and one skip fail preflight', () => run((dir) => {
  assert.ok(preflight(dir, {}).length >= BASELINE.tests.length);
  for (const t of BASELINE.tests) {
    const file = path.join(dir, t);
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, "const test = require('node:test'); test('trivial', () => { assert.ok(1); });\n");
    assert.throws(() => preflight(dir, {}), /empty or skipped test file/, 'de-wired test must fail');
    fs.writeFileSync(file, original + "\ntest.skip('one skipped required case', () => { assert.ok(1); });\n");
    assert.throws(() => preflight(dir, {}), /empty or skipped test file/, 'one skip must fail');
    fs.writeFileSync(file, original);
  }
  const boardFile = path.join(dir, 'team/board.json');
  const board = JSON.parse(fs.readFileSync(boardFile, 'utf8'));
  board.tasks[0].project = 'unknown-project';
  fs.writeFileSync(boardFile, JSON.stringify(board));
  assert.throws(() => preflight(dir, {}), /live registry invalid/, 'gate independently validates registry/project');
}));

test('round9 gate: rejects if(false), empty callbacks, symlinks, malformed/CR TAP, accepts CRLF TAP', () => {
  const { BASELINE, preflight, tapOutputOk } = require('../team/team-gate.cjs');
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'muse-gate-r9-'));
  try {
    for (const rel of BASELINE.required) {
      const dst = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(root, rel), dst);
    }
    const boardTest = path.join(tmp, 'tests/team-board.test.cjs');
    const orig = fs.readFileSync(boardTest, 'utf8');
    fs.writeFileSync(boardTest, "const test = require('node:test');\nconst _m = ['validateBoard', 'confirmDone', 'round8: done history'];\n" + 'if (' + "false) { test('x', () => { require('node:assert').ok(1); }); }");
    assert.throws(() => preflight(tmp, {}), /empty or skipped test file/);
    fs.writeFileSync(boardTest, "const test = require('node:test'); test('x', () => { assert.ok(1); });");
    assert.throws(() => preflight(tmp, {}), /empty or skipped test file/);
    fs.writeFileSync(boardTest, orig);
    fs.unlinkSync(boardTest);
    fs.symlinkSync(path.join(tmp, 'package.json'), boardTest);
    assert.throws(() => preflight(tmp, {}), /required file missing/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }

  const goodTap = 'TAP version 13\n1..2\nok 1 - a\nok 2 - b\n# tests 2\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  assert.equal(tapOutputOk(goodTap), true);
  assert.equal(tapOutputOk(goodTap.replace(/\n/g, '\r\n')), true);
  assert.equal(tapOutputOk(goodTap + '\r# fail 1\n'), false);
  assert.equal(tapOutputOk(goodTap + 'Bail out! boom\n'), false);
  assert.equal(tapOutputOk('TAP version 13\n1..0\n# tests 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n'), false);
});

test('round9 follow-up: de-wired validateBoard, duplicate registry agent, duplicate TAP numbers, and dangling/inside symlinks fail', () => {
  const { BASELINE, preflight, tapOutputOk } = require('../team/team-gate.cjs');
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'muse-gate-r9f-'));
  try {
    for (const rel of BASELINE.required) {
      const dst = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(root, rel), dst);
    }
    const lv = path.join(tmp, 'tests/team-live-validate.test.cjs');
    const origLv = fs.readFileSync(lv, 'utf8');
    fs.writeFileSync(lv, "const test = require('node:test');\nconst _m = ['validateLive', 'board.schema.json', 'round8 schema'];\ntest('x', () => { require('node:assert').ok(1); });");
    assert.throws(() => preflight(tmp, {}), /empty or skipped test file/);
    fs.writeFileSync(lv, origLv);

    const regPath = path.join(tmp, 'team/registry.json');
    const origReg = fs.readFileSync(regPath, 'utf8');
    const reg = JSON.parse(origReg);
    reg.agents.push({ ...reg.agents[1] });
    fs.writeFileSync(regPath, JSON.stringify(reg));
    assert.throws(() => preflight(tmp, {}), /duplicate registry agent/);
    fs.writeFileSync(regPath, origReg);

    const boardPath = path.join(tmp, 'team/board.json');
    fs.unlinkSync(boardPath);
    fs.symlinkSync(path.join(tmp, 'nonexistent.json'), boardPath);
    assert.throws(() => preflight(tmp, {}), /required file missing/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }

  const dupTap = 'TAP version 13\n1..2\nok 1 - a\nok 1 - b\n# tests 2\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  assert.equal(tapOutputOk(dupTap), false);
});
