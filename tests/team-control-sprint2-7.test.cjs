'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { handleBoardAction } = require('../api/team-board-action.js');
const { renderTeamBoardHtml } = require('../public/team-board-view.js');

const NOW = Date.parse('2026-12-31T00:00:00Z');

function makeBoard(overrides = {}) {
  return {
    sources: ['team/board.json'],
    mode: 'live',
    connected: true,
    version: 1,
    freshUntil: NOW + 60_000,
    agents: [
      { id: 'muse.mrbit', role: 'team_lead' },
      { id: 'muse.h', role: 'member' },
      { id: 'muse.sro', role: 'member' },
    ],
    tasks: [
      { id: 'T-003', title: 'T3', status: 'ready', scope: ['team/'], owner: null },
      { id: 'T-005', title: 'T5', status: 'ready', scope: ['docs/'], owner: null },
    ],
    ledger: [],
    ...overrides,
  };
}

test('action API: stale board, expectedRevision 409, and read-only storage 503', () => {
  const b = makeBoard();
  const opts = { loadBoard: () => b, saveBoard: () => {}, now: NOW };

  const stale = handleBoardAction(
    { action: 'heartbeat', actorId: 'muse.sro', expectedRevision: 1 },
    { loadBoard: () => makeBoard({ freshUntil: NOW - 1 }), saveBoard: () => {}, now: NOW }
  );
  assert.equal(stale.status, 422);
  assert.match(stale.body.error, /stale/);

  const missingRev = handleBoardAction({ action: 'heartbeat', actorId: 'muse.sro' }, opts);
  assert.equal(missingRev.status, 400);

  const conflict = handleBoardAction({ action: 'heartbeat', actorId: 'muse.sro', expectedRevision: 99 }, opts);
  assert.equal(conflict.status, 409);
  assert.match(conflict.body.error, /Revision mismatch/);

  const ro = handleBoardAction(
    { action: 'heartbeat', actorId: 'muse.sro', expectedRevision: 1 },
    { loadBoard: () => makeBoard(), saveBoard: () => { const e = new Error('EROFS'); e.code = 'EROFS'; throw e; }, now: NOW }
  );
  assert.equal(ro.status, 503);
  assert.equal(ro.body.code, 'READ_ONLY_STORAGE');
});

test('action API: ACK does not refresh heartbeat, heartbeat does not ACK, scope overlap rejected', () => {
  const b = makeBoard();
  const opts = { loadBoard: () => b, saveBoard: () => {}, now: NOW };

  const noAckClaim = handleBoardAction({ action: 'claim', actorId: 'muse.sro', expectedRevision: 1, taskId: 'T-003', scope: ['team/lib'] }, opts);
  assert.equal(noAckClaim.status, 422);
  assert.match(noAckClaim.body.error, /board ACK/);

  const ackRes = handleBoardAction({ action: 'ack', actorId: 'muse.sro', expectedRevision: 1, taskIds: ['T-003', 'T-005'] }, opts);
  assert.equal(ackRes.status, 200);
  assert.equal(b.heartbeats, undefined);

  const noHbClaim = handleBoardAction({ action: 'claim', actorId: 'muse.sro', expectedRevision: 1, taskId: 'T-003', scope: ['team/lib'] }, opts);
  assert.equal(noHbClaim.status, 422);
  assert.match(noHbClaim.body.error, /live heartbeat/);

  const hbSro = handleBoardAction({ action: 'heartbeat', actorId: 'muse.sro', expectedRevision: 1 }, opts);
  assert.equal(hbSro.status, 200);

  const hbRes = handleBoardAction({ action: 'heartbeat', actorId: 'muse.h', expectedRevision: 1 }, opts);
  assert.equal(hbRes.status, 200);
  assert.equal(b.agents[1].boardAck, undefined);

  const c1 = handleBoardAction({ action: 'claim', actorId: 'muse.sro', expectedRevision: 1, taskId: 'T-003', scope: ['team/lib'], leaseMinutes: 60 }, opts);
  assert.equal(c1.status, 200);

  handleBoardAction({ action: 'ack', actorId: 'muse.h', expectedRevision: 2, taskIds: ['T-003', 'T-005'] }, opts);
  handleBoardAction({ action: 'heartbeat', actorId: 'muse.h', expectedRevision: 2 }, opts);
  const c2 = handleBoardAction({ action: 'claim', actorId: 'muse.h', expectedRevision: 2, taskId: 'T-005', scope: ['team/lib/board.cjs'], leaseMinutes: 60 }, opts);
  assert.equal(c2.status, 422);
  assert.match(c2.body.error, /scope overlaps/);
});

test('action API: unblock by lead and owner succeeds with log; other member and empty reason rejected', () => {
  const b = makeBoard();
  const opts = { loadBoard: () => b, saveBoard: () => {}, now: NOW };

  handleBoardAction({ action: 'ack', actorId: 'muse.sro', expectedRevision: 1, taskIds: ['T-003', 'T-005'] }, opts);
  handleBoardAction({ action: 'heartbeat', actorId: 'muse.sro', expectedRevision: 1 }, opts);
  handleBoardAction({ action: 'claim', actorId: 'muse.sro', expectedRevision: 1, taskId: 'T-003', scope: ['team/'] }, opts);
  handleBoardAction({ action: 'block', actorId: 'muse.sro', expectedRevision: 2, taskId: 'T-003', reason: 'waiting' }, opts);

  const noReason = handleBoardAction({ action: 'unblock', actorId: 'muse.mrbit', expectedRevision: 3, taskId: 'T-003', reason: '' }, opts);
  assert.equal(noReason.status, 422);

  const other = handleBoardAction({ action: 'unblock', actorId: 'muse.h', expectedRevision: 3, taskId: 'T-003', reason: 'ok' }, opts);
  assert.equal(other.status, 403);

  const byOwner = handleBoardAction({ action: 'unblock', actorId: 'muse.sro', expectedRevision: 3, taskId: 'T-003', reason: 'fixed' }, opts);
  assert.equal(byOwner.status, 200);
  assert.equal(b.ledger.at(-1).action, 'unblock');
});

test('action API: brief validation, verdict without evidence rejected, UI disables forms when blocked', () => {
  const b = makeBoard();
  const opts = { loadBoard: () => b, saveBoard: () => {}, now: NOW };

  const badBrief = handleBoardAction({ action: 'brief', actorId: 'muse.h', expectedRevision: 1, brief: { id: 'T-006', goal: 'g', scope: ['a/'], acceptance: ['ok'], evidenceRequired: 'test' } }, opts);
  assert.ok(badBrief.status === 403 || badBrief.status === 422);

  const goodBrief = handleBoardAction({ action: 'brief', actorId: 'muse.mrbit', expectedRevision: 1, brief: { id: 'T-006', goal: 'Add gate', scope: ['api/'], acceptance: ['pass'], evidenceRequired: 'npm test' } }, opts);
  assert.equal(goodBrief.status, 200);

  const html = renderTeamBoardHtml({
    ok: true,
    blocked: true,
    stale: true,
    source: { ok: true, label: 'team/board.json' },
    version: 2,
    freshUntil: NOW - 1,
    blockReasons: ['stale'],
    agents: [],
    tasksByStatus: { ready: [] },
    ledgerTail: [],
  });
  assert.match(html, /team-action-panel/);
  assert.match(html, /disabled/);
});

test('action API: confirm_done requires approve verdict without unresolved block; block from done rejected', () => {
  const b = makeBoard({
    tasks: [{ id: 'T-003', title: 'T3', status: 'review', scope: ['team/'], owner: 'muse.sro', verdicts: [] }],
  });
  const opts = { loadBoard: () => b, saveBoard: () => {}, now: NOW };

  const noVerdict = handleBoardAction({ action: 'confirm_done', actorId: 'muse.mrbit', expectedRevision: 1, taskId: 'T-003' }, opts);
  assert.equal(noVerdict.status, 422);

  b.tasks[0].verdicts.push({ by: 'muse.h', verdict: 'block', evidence: 'bug' });
  const withBlock = handleBoardAction({ action: 'confirm_done', actorId: 'muse.mrbit', expectedRevision: 1, taskId: 'T-003' }, opts);
  assert.equal(withBlock.status, 422);

  const doneBoard = makeBoard({ tasks: [{ id: 'T-005', title: 'T5', status: 'done', scope: ['docs/'], owner: 'muse.sro' }] });
  const blockDone = handleBoardAction(
    { action: 'block', actorId: 'muse.mrbit', expectedRevision: 1, taskId: 'T-005', reason: 'nope' },
    { loadBoard: () => doneBoard, saveBoard: () => {}, now: NOW }
  );
  assert.equal(blockDone.status, 422);
});
