'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createTaskBrief, submitVerdict, restoreBoardRevision,
} = require('../team/lib/board.cjs');
const { fixture, LEAD, H, SRO } = require('./team-control-fixture.cjs');
const NOW = Date.parse('2026-12-28T00:00:00Z');
const { handleUnblock } = require('../api/team-unblock.js');
const { renderTeamBoardHtml } = require('../public/team-board-view.js');

function setup() {
  const f = fixture();
  const views = f.team();
  f.board.snapshots = { 1: { tasks: JSON.parse(JSON.stringify(f.board.tasks)) } };
  f.board.ledger = [];
  return { f, views };
}

test('Sprint 2: brief validation, role permissions, and immutable monotonic ledger', () => {
  const { f } = setup();
  const b = f.board;
  assert.throws(() => createTaskBrief(b, H, { id: 'T-006', goal: 'g', scope: ['a/'], acceptance: ['ok'], evidenceRequired: 'test' }, NOW), /permission denied/);
  assert.throws(() => createTaskBrief(b, LEAD, { id: 'T-006', goal: '', scope: ['a/'], acceptance: ['ok'], evidenceRequired: 'test' }, NOW), /brief\.goal required/);
  const t = createTaskBrief(b, LEAD, { id: 'T-006', goal: 'Add gate', scope: ['api/'], acceptance: ['pass'], evidenceRequired: 'npm test' }, NOW);
  assert.equal(t.status, 'ready');
  assert.equal(b.ledger.length, 1);
  assert.equal(b.ledger[0].seq, 1);
  assert.equal(Object.isFrozen(b.ledger[0]), true);
});

test('Sprint 3-4: cross-review requires non-owner with evidence; self-review blocked', () => {
  const { f, views } = setup();
  const b = f.board;
  f.api.claimTask(SRO, views[SRO], 'T-003');
  f.api.transition(SRO, views[SRO], 'T-003', 'in_progress');
  f.api.transition(SRO, views[SRO], 'T-003', 'review', { summary: 's', evidence: 'e', nextStep: 'r' });
  assert.throws(() => submitVerdict(b, 'T-003', SRO, { verdict: 'approve', evidence: 'ok' }, NOW + 3000), /self-review blocked/);
  assert.throws(() => submitVerdict(b, 'T-003', H, { verdict: 'approve', evidence: '   ' }, NOW + 3000), /non-empty evidence/);
  const v = submitVerdict(b, 'T-003', H, { verdict: 'approve', evidence: '27/27 passed' }, NOW + 3000);
  assert.equal(v.verdict, 'approve');
  const done = f.api.confirmDone(LEAD, views[LEAD], 'T-003');
  assert.equal(done.status, 'done');
});

test('Sprint 6: unblock requires reason, permission, fresh board, and fails explicitly on read-only storage', () => {
  const { f, views } = setup();
  const b = f.board;
  f.api.claimTask(SRO, views[SRO], 'T-003');
  f.api.transition(SRO, views[SRO], 'T-003', 'blocked');

  const noReason = handleUnblock({ taskId: 'T-003', actorId: LEAD, reason: '' }, { loadBoard: () => b, saveBoard: () => {}, now: NOW });
  assert.equal(noReason.status, 400);

  const denied = handleUnblock({ taskId: 'T-003', actorId: H, reason: 'unblock' }, { loadBoard: () => b, saveBoard: () => {}, now: NOW });
  assert.equal(denied.status, 403);

  const ro = handleUnblock(
    { taskId: 'T-003', actorId: LEAD, reason: 'resolved' },
    { loadBoard: () => structuredClone(b), saveBoard: () => { const e = new Error('EROFS'); e.code = 'EROFS'; throw e; }, now: NOW }
  );
  assert.equal(ro.status, 503);
  assert.equal(ro.body.code, 'READ_ONLY_STORAGE');

  const ok = handleUnblock({ taskId: 'T-003', actorId: LEAD, reason: 'resolved' }, { loadBoard: () => b, saveBoard: () => {}, now: NOW + 2000 });
  assert.equal(ok.status, 200);
  assert.equal(b.tasks[0].status, 'ready');
  assert.equal(b.ledger.at(-1).action, 'unblock');
});

test('Sprint 5 & 7: UI disables unblock when blocked/stale, escapes XSS, and rollback restores snapshot', () => {
  const html = renderTeamBoardHtml({
    ok: true,
    blocked: true,
    stale: true,
    source: { ok: true, label: 'team/board.json' },
    version: 1,
    freshUntil: NOW - 1000,
    blockReasons: ['stale'],
    agents: [],
    tasksByStatus: {
      blocked: [{ id: 'T-003', title: '<script>alert(1)</script>', owner: 'muse.sro', leaseUntil: null, leaseExpired: false, ackCoverage: [] }],
    },
    ledgerTail: [],
  });
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /disabled/);

  const { f, views } = setup();
  const b = f.board;
  f.api.claimTask(SRO, views[SRO], 'T-005');
  b.version = 2;
  restoreBoardRevision(b, 1, LEAD, 'revert pilot', NOW + 5000);
  assert.equal(b.version, 1);
  assert.equal(b.tasks[1].status, 'ready');
  assert.equal(b.ledger.at(-1).action, 'rollback');
});
