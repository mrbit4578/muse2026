'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const contract = require('../team/contract/index.cjs');
const { runPropertySuite } = require('../team/oracle/property-oracle.cjs');

const root = path.resolve(__dirname, '..');
const corpus = contract.parseJsonStrict(
  fs.readFileSync(path.join(root, 'team', 'golden', 'corpus.json')),
);

test('Golden corpus: strict-JSON boundary cases match independently authored outcomes', () => {
  assert.ok(corpus.json_cases.length >= 20);
  for (const c of corpus.json_cases) {
    if (c.expectOk) {
      const val = contract.parseJsonStrict(c.raw);
      assert.notEqual(val, undefined, c.id);
      assert.equal(({}).safe, undefined, 'no prototype pollution on ' + c.id);
    } else {
      assert.throws(
        () => contract.parseJsonStrict(c.raw),
        (err) => err && err.code === c.expectCode,
        `${c.id} expected ${c.expectCode}`,
      );
    }
  }
});

test('Golden corpus: board invariant cases match independently authored verdicts', () => {
  assert.ok(corpus.board_cases.length >= 8);
  for (const c of corpus.board_cases) {
    const errors = contract.validateBoard(c.board, c.now);
    if (c.expectValid) {
      assert.deepEqual(errors, [], c.id);
    } else {
      assert.ok(errors.length > 0, c.id + ' must fail');
      if (c.expectErrorMatch) {
        assert.ok(
          errors.join('; ').includes(c.expectErrorMatch),
          `${c.id} expected substring ${c.expectErrorMatch}`,
        );
      }
    }
  }
});

test('Golden corpus: history & transition lifecycles satisfy live-vs-replay equivalence and atomicity', () => {
  assert.ok(corpus.history_cases.length >= 6);
  for (const c of corpus.history_cases) {
    const initialSnapshot = contract.canonicalJson(c.initialBoard);
    const liveBoard = contract.cloneJsonValue(c.initialBoard);

    if (c.expectOk) {
      for (const cmd of c.commands) {
        contract.executeOperation(liveBoard, cmd);
      }
      const replayedBoard = contract.replayCommands(c.initialBoard, c.commands);
      assert.equal(contract.canonicalJson(c.initialBoard), initialSnapshot, c.id + ' initialBoard untouched');
      assert.equal(contract.canonicalJson(replayedBoard), contract.canonicalJson(liveBoard), c.id + ' replay == live');

      const t = liveBoard.tasks[0];
      assert.equal(t.status, c.expectedTask.status, c.id);
      assert.equal(t.owner, c.expectedTask.owner, c.id);
      assert.equal(t.leaseUntil, c.expectedTask.leaseUntil, c.id);
      if (c.expectedTask.confirmedBy !== undefined) {
        assert.equal(t.confirmedBy, c.expectedTask.confirmedBy, c.id);
        assert.equal(t.confirmedAt, c.expectedTask.confirmedAt, c.id);
        assert.equal(t.selfConfirmed, c.expectedTask.selfConfirmed, c.id);
      }
      assert.deepEqual(
        t.history.map((h) => h.event),
        c.expectedTask.historyEvents,
        c.id,
      );
      assert.deepEqual(contract.validateBoard(liveBoard, '2026-12-28T10:00:00Z'), [], c.id);
    } else {
      assert.throws(() => contract.replayCommands(c.initialBoard, c.commands), undefined, c.id);
      assert.equal(contract.canonicalJson(c.initialBoard), initialSnapshot, c.id + ' failed replay must be atomic');
    }
  }
});

test('Golden corpus: dashboard intake & supervision alert cases match expected outcomes', () => {
  assert.ok(corpus.dashboard_cases.length >= 4);
  for (const dc of corpus.dashboard_cases) {
    if (dc.accepted) {
      const parsed = contract.parseBoardStrict(dc.rawJson, dc.now, { allowActiveScopeConflicts: true });
      const alerts = contract.computeSupervisionAlerts(parsed, contract.parseNow(dc.now));
      const joined = alerts.map((a) => a.text).join(' | ');
      for (const sub of dc.expectedAlertSubstrings || []) {
        assert.ok(joined.includes(sub), `${dc.id} missing alert: ${sub}`);
      }
      for (const bad of dc.forbiddenAlertSubstrings || []) {
        assert.equal(joined.toLowerCase().includes(bad.toLowerCase()), false, `${dc.id} forbidden alert: ${bad}`);
      }
    } else {
      assert.throws(
        () => contract.parseBoardStrict(dc.rawJson, dc.now, { allowActiveScopeConflicts: true }),
        undefined,
        `${dc.id} must be rejected at boundary`,
      );
    }
  }
});

test('Deterministic Property Oracle: transition legality, replay equivalence, atomicity, strict JSON, canary non-leakage, and bundle determinism', () => {
  const summary = runPropertySuite(contract, { rootDir: root });
  assert.equal(summary.ok, true);
  assert.ok(summary.totalCommandsChecked >= 360);
  assert.ok(summary.atomicRejectionsChecked >= 150);
  assert.equal(summary.replayRunsChecked, 12);
  assert.ok(summary.strictJsonRejectionsChecked >= 140);
  assert.equal(summary.canaryProbesChecked, 12);
  assert.match(summary.bundleDigest, /^[a-f0-9]{64}$/);
});
