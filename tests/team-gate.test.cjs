'use strict';
/**
 * Out-of-Tree Trusted Harness, Candidate Isolation & Structured-Event Tests (I7).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { BASELINE, tapOutputOk, runOutOfTreeGate } = require('../team/team-gate.cjs');
const { verifyEventStreamBytes } = require('../trusted-harness/verify-events.cjs');
const contract = require('../team/contract/index.cjs');

const root = path.resolve(__dirname, '..');
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

function makeCandidateFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-cand-fixture-'));
  const allFiles = new Set([...BASELINE.required, ...BASELINE.dashboard]);
  for (const rel of allFiles) {
    const dst = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(root, rel), dst);
  }
  return dir;
}

test('out-of-tree preflight passes on valid candidate and emits verified strict-JSON structured events', () => {
  const cand = makeCandidateFixture();
  try {
    const res = runOutOfTreeGate(cand, {
      mode: 'preflight',
      trustedSourceRoot: root,
      headSha: SHA_A,
    });
    assert.equal(res.ok, true);
    const verified = verifyEventStreamBytes(res.eventsRaw, {
      mode: 'preflight',
      expectedHeadSha: SHA_A,
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.checksVerified, contract.spec.HARNESS_PREFLIGHT_CHECKS.length);
  } finally {
    fs.rmSync(cand, { recursive: true, force: true });
  }
});

test('trusted harness rejects candidate tampering even when candidate also tampers with its own trusted-harness copy', () => {
  const cand = makeCandidateFixture();
  try {
    // Candidate tries to weaken its own copy of run-harness.cjs AND corrupts board.json / public/team.html
    fs.writeFileSync(path.join(cand, 'trusted-harness/run-harness.cjs'), 'process.exit(0);\n');
    fs.writeFileSync(path.join(cand, 'public/team.html'), fs.readFileSync(path.join(cand, 'public/team.html'), 'utf8') + '\n<!-- drift -->\n');

    // Trusted harness executes from `root` (simulating pinned BASE_SHA), NOT from `cand`
    const res = runOutOfTreeGate(cand, {
      mode: 'preflight',
      trustedSourceRoot: root,
      headSha: SHA_A,
    });
    assert.equal(res.ok, false, 'pinned trusted harness must reject drifted bundle despite candidate harness tamper');
  } finally {
    fs.rmSync(cand, { recursive: true, force: true });
  }
});

test('trusted harness fails closed on in-tree execution attempt, symlinks, missing files, schema drift, and inactive tests', () => {
  // 1) Running run-harness.cjs directly inside candidateRoot (not out-of-tree) is refused
  const directRun = spawnSync(
    process.execPath,
    [path.join(root, 'trusted-harness/run-harness.cjs'), '--mode', 'preflight', '--candidate', root, '--head-sha', SHA_A],
    { encoding: 'utf8' },
  );
  assert.notEqual(directRun.status, 0, 'in-tree execution must be blocked');

  const cand = makeCandidateFixture();
  try {
    // 2) Required file deletion fails
    const boardPath = path.join(cand, 'team/board.json');
    const origBoard = fs.readFileSync(boardPath);
    fs.unlinkSync(boardPath);
    assert.equal(runOutOfTreeGate(cand, { mode: 'preflight', trustedSourceRoot: root, headSha: SHA_A }).ok, false);

    // 3) Symlink in place of required file fails
    fs.symlinkSync(path.join(cand, 'package.json'), boardPath);
    assert.equal(runOutOfTreeGate(cand, { mode: 'preflight', trustedSourceRoot: root, headSha: SHA_A }).ok, false);
    fs.unlinkSync(boardPath);
    fs.writeFileSync(boardPath, origBoard);

    // 4) Schema drift fails CHK-I5-CODEGEN-SYNC
    const schemaPath = path.join(cand, 'team/board.schema.json');
    const origSchema = fs.readFileSync(schemaPath, 'utf8');
    fs.writeFileSync(schemaPath, origSchema.replace('"Muse team board"', '"Tampered title"'));
    const driftRes = runOutOfTreeGate(cand, { mode: 'preflight', trustedSourceRoot: root, headSha: SHA_A });
    assert.equal(driftRes.ok, false);
    assert.match(driftRes.eventsRaw, /"checkId":"CHK-I5-CODEGEN-SYNC".*"verdict":"fail"/);
    fs.writeFileSync(schemaPath, origSchema);

    // 5) testFileHasActiveTests rejects empty, skipped, todo, if(false), empty callback, and de-wired markers
    const { testFileHasActiveTests } = require('../trusted-harness/run-harness.cjs');
    const testRel = 'tests/team-board.test.cjs';
    const testAbs = path.join(cand, testRel);
    const origTest = fs.readFileSync(testAbs, 'utf8');
    for (const badTest of [
      '',
      '// comment only\n/* block */\n',
      origTest + "\ntest.skip('skipped', () => {});\n",
      origTest + "\ntest.todo('todo');\n",
      "const test = require('node:test');\nconst m = ['validateBoard','confirmDone','replayCommands','prepareOperation'];\nif (false) { test('x', () => { require('node:assert').ok(1); }); }\n",
      "const test = require('node:test'); test('dewired', () => { require('node:assert').ok(1); });\n",
    ]) {
      fs.writeFileSync(testAbs, badTest);
      assert.equal(testFileHasActiveTests(testAbs, testRel), false);
    }
    fs.writeFileSync(testAbs, origTest);
    assert.equal(testFileHasActiveTests(testAbs, testRel), true);
  } finally {
    fs.rmSync(cand, { recursive: true, force: true });
  }
});

test('verify-events.cjs fails closed on missing, malformed, duplicate-key, SHA-mismatched, count-mismatched, secret-bearing, or failing events', () => {
  const validChecks = contract.spec.HARNESS_PREFLIGHT_CHECKS.map((c, idx) => ({
    schemaVersion: 1,
    seq: idx + 1,
    eventType: 'check_result',
    checkId: c.checkId,
    invariantId: c.invariantId,
    verdict: 'pass',
    headSha: SHA_A,
    harnessSource: 'trusted_out_of_tree',
    evidenceRefs: ['team/board.json'],
    reasonCode: 'OK',
  }));
  const validSummary = {
    schemaVersion: 1,
    seq: validChecks.length + 1,
    eventType: 'run_summary',
    checkId: 'HARNESS-SUMMARY',
    invariantId: 'ALL',
    verdict: 'pass',
    headSha: SHA_A,
    harnessSource: 'trusted_out_of_tree',
    evidenceRefs: ['team/harness-event.schema.json'],
    reasonCode: 'ALL_CHECKS_PASSED',
    expectedCheckCount: validChecks.length,
    observedCheckCount: validChecks.length,
    passedCount: validChecks.length,
    failedCount: 0,
  };
  const toStream = (list) => list.map((e) => JSON.stringify(e)).join('\n') + '\n';

  assert.equal(verifyEventStreamBytes(toStream([...validChecks, validSummary]), { mode: 'preflight', expectedHeadSha: SHA_A }).ok, true);
  // CRLF event stream accepted; standalone CR rejected
  assert.equal(
    verifyEventStreamBytes(toStream([...validChecks, validSummary]).replace(/\n/g, '\r\n'), { mode: 'preflight', expectedHeadSha: SHA_A }).ok,
    true,
  );
  assert.equal(
    verifyEventStreamBytes(toStream([...validChecks, validSummary]) + '\r', { mode: 'preflight', expectedHeadSha: SHA_A }).code,
    'STANDALONE_CR_IN_STREAM',
  );

  // Empty stream
  assert.equal(verifyEventStreamBytes('', { mode: 'preflight', expectedHeadSha: SHA_A }).code, 'EMPTY_EVENT_STREAM');

  // Wrong head SHA
  assert.equal(
    verifyEventStreamBytes(toStream([...validChecks, validSummary]), { mode: 'preflight', expectedHeadSha: SHA_B }).code,
    'HEAD_SHA_MISMATCH',
  );

  // Missing one required check
  assert.equal(
    verifyEventStreamBytes(toStream([...validChecks.slice(1), validSummary]), { mode: 'preflight', expectedHeadSha: SHA_A }).code,
    'EVENT_COUNT_MISMATCH',
  );

  // Duplicate checkId
  const dupChecks = structuredClone(validChecks);
  dupChecks[1].checkId = dupChecks[0].checkId;
  dupChecks[1].invariantId = dupChecks[0].invariantId;
  assert.equal(
    verifyEventStreamBytes(toStream([...dupChecks, validSummary]), { mode: 'preflight', expectedHeadSha: SHA_A }).code,
    'DUPLICATE_CHECK_ID',
  );

  // Out-of-order seq
  const badSeq = structuredClone(validChecks);
  badSeq[0].seq = 99;
  assert.equal(
    verifyEventStreamBytes(toStream([...badSeq, validSummary]), { mode: 'preflight', expectedHeadSha: SHA_A }).code,
    'SEQUENCE_MISMATCH',
  );

  // Duplicate JSON key in raw event line
  const rawLines = [...validChecks, validSummary].map((e) => JSON.stringify(e));
  rawLines[0] = rawLines[0].replace('"verdict":"pass"', '"verdict":"fail","verdict":"pass"');
  assert.equal(
    verifyEventStreamBytes(rawLines.join('\n') + '\n', { mode: 'preflight', expectedHeadSha: SHA_A }).code,
    'DUPLICATE_KEY',
  );

  // Unknown extra field on closed event schema
  const extraField = structuredClone(validChecks);
  extraField[0].extra = 1;
  assert.equal(
    verifyEventStreamBytes(toStream([...extraField, validSummary]), { mode: 'preflight', expectedHeadSha: SHA_A }).code,
    'UNKNOWN_FIELD',
  );

  // Secret in evidenceRefs rejected
  const secretEv = structuredClone(validChecks);
  secretEv[0].evidenceRefs = [['CANARY', 'SECRET', 'EVENTLEAK11'].join('_')];
  assert.equal(
    verifyEventStreamBytes(toStream([...secretEv, validSummary]), { mode: 'preflight', expectedHeadSha: SHA_A }).code,
    'SECRET_DETECTED',
  );

  // Failing verdict rejected even if exit code were 0
  const failCheck = structuredClone(validChecks);
  failCheck[0].verdict = 'fail';
  const failSummary = { ...validSummary, passedCount: validChecks.length - 1, failedCount: 1 };
  assert.equal(
    verifyEventStreamBytes(toStream([...failCheck, failSummary]), { mode: 'preflight', expectedHeadSha: SHA_A }).code,
    'NON_PASS_VERDICT',
  );
});

test('tapOutputOk accepts clean LF/CRLF TAP and rejects CR spoofing, Bail out!, 0 tests, duplicate numbers, skips, and todos', () => {
  const goodTap = 'TAP version 13\n1..2\nok 1 - a\nok 2 - b\n# tests 2\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  assert.equal(tapOutputOk(goodTap), true);
  assert.equal(tapOutputOk(goodTap.replace(/\n/g, '\r\n')), true);
  assert.equal(tapOutputOk(goodTap + '\r# fail 1\n'), false);
  assert.equal(tapOutputOk(goodTap + 'Bail out! boom\n'), false);
  assert.equal(tapOutputOk('TAP version 13\n1..0\n# tests 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n'), false);
  assert.equal(tapOutputOk('TAP version 13\n1..2\nok 1 - a\nok 1 - b\n# tests 2\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n'), false);
  assert.equal(tapOutputOk(goodTap.replace('# skipped 0', '# skipped 1')), false);
  assert.equal(tapOutputOk(goodTap.replace('# todo 0', '# todo 1')), false);
});
