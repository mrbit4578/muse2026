'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ackBoard, claimTask, confirmDone, heartbeat, transition, validateBoard,
} = require('../team/lib/board.cjs');

const NOW = Date.parse('2026-12-28T00:00:00Z');
const ACK = { event: 'board_ack', version: 7, taskIds: ['T-003', 'T-005'] };

function board() {
  const b = {
    sources: ['team/board.json'],
    version: 7,
    freshUntil: NOW + 60000,
    agents: [
      { id: 'mese.mrbit', role: 'team_lead' },
      { id: 'muse.h', role: 'member' },
      { id: 'muse.sro', role: 'member' },
    ],
    tasks: ACK.taskIds.map((id) => ({ id, title: id, status: 'ready', scope: [id], owner: null })),
  };
  for (const agent of b.agents) ackBoard(b, agent.id, ACK, NOW);
  return b;
}

test('heartbeat cannot supply or replace a board ACK', () => {
  const b = board();
  claimTask(b, 'T-003', 'muse.h', NOW);
  b.version++;
  const current = { ...ACK, version: b.version };
  ackBoard(b, 'muse.mrbit', current, NOW);
  ackBoard(b, 'muse.sro', current, NOW);
  assert.equal(heartbeat(b, 'muse.h', NOW + 1), 1);
  assert.deepEqual(b.agents[1].boardAck, ACK);
  const beat = { ...current, event: 'heartbeat' };
  assert.throws(() => ackBoard(b, 'muse.h', beat, NOW), /board ACK required/);
  assert.throws(() => claimTask(b, 'T-005', 'muse.sro', NOW), /muse.h: board ACK required/);
  b.agents[1].boardAck = beat;
  assert.throws(() => claimTask(b, 'T-005', 'muse.h', NOW), /board ACK required/);
  ackBoard(b, 'muse.h', current, NOW);
  assert.equal(claimTask(b, 'T-005', 'muse.h', NOW).history.at(-1).event, 'claim');
});

test('ACK rejects wrong revisions, unseen tasks and incomplete Sro visibility', () => {
  const b = board();
  assert.throws(() => ackBoard(b, 'muse.h', { ...ACK, version: 6 }, NOW), /board ACK required/);
  for (const taskIds of [[], ['unknown'], ['T-005', 'T-005']]) {
    assert.throws(() => ackBoard(b, 'muse.h', { ...ACK, taskIds }, NOW), /invalid board ACK/);
  }
  for (const taskIds of [['T-003'], ['T-005']]) {
    assert.throws(() => ackBoard(b, 'muse.sro', { ...ACK, taskIds }, NOW), /T-003 and T-005/);
  }
  ackBoard(b, 'muse.h', { ...ACK, taskIds: ['T-003'] }, NOW);
  assert.throws(() => claimTask(b, 'T-005', 'muse.h', NOW), /missing task T-005/);
  delete b.agents[2].boardAck;
  assert.throws(() => claimTask(b, 'T-003', 'muse.h', NOW), /muse.sro: board ACK required/);
});

test('missing, wrong, duplicate or conflicting board sources block claims', () => {
  const canonical = 'team/board.json';
  for (const sources of [undefined, [], ['other'], [canonical, canonical], [canonical, 'other'], ['other', canonical]]) {
    const b = { ...board(), sources };
    const before = structuredClone(b);
    assert.throws(() => claimTask(b, 'T-003', 'muse.h', NOW), /exactly one board source/);
    assert.deepEqual(b, before);
  }
  const b = { ...board(), source: canonical };
  assert.throws(() => heartbeat(b, 'muse.h', NOW), /exactly one board source/);
});

test('stale or unavailable data locks every write before mutation', () => {
  const b = board();
  claimTask(b, 'T-003', 'muse.h', NOW);
  const expires = b.freshUntil;
  const before = structuredClone(b);
  assert.throws(() => claimTask(b, 'T-005', 'muse.h', expires), /stale/);
  assert.throws(() => heartbeat(b, 'muse.h', expires), /stale/);
  assert.throws(() => transition(b, 'T-003', 'muse.h', 'in_progress', null, expires), /stale/);
  assert.throws(() => ackBoard(b, 'muse.h', ACK, expires), /stale/);
  assert.deepEqual(b, before);
  for (const state of [{ stale: true }, { sample: true }, { connected: false }, { freshUntil: undefined }]) {
    assert.throws(() => claimTask({ ...b, ...state }, 'T-005', 'muse.h', NOW), /stale/);
  }
  assert.deepEqual(b, before);
  transition(b, 'T-003', 'muse.h', 'in_progress', null, NOW);
  const handoff = { summary: 'done', evidence: 'tests', nextStep: 'review' };
  transition(b, 'T-003', 'muse.h', 'review', handoff, NOW);
  assert.throws(() => confirmDone(b, { taskId: 'T-003', by: 'muse.mrbit', now: expires }), /stale/);
  assert.equal(b.tasks[0].status, 'review');
});

test('unknown and ambiguous identities cannot write', () => {
  const b = board();
  for (const id of ['mrbit', 'muse.h/muse.sro', 'muse.other', null]) {
    assert.throws(() => claimTask(b, 'T-003', id, NOW), /unknown agent/);
  }
  b.agents.push({ id: ' MUSE.MRBIT ', role: 'member' });
  assert.throws(() => heartbeat(b, 'mese.mrbit', NOW), /duplicate agent/);
  assert.throws(() => claimTask(b, 'T-003', 'muse.h', NOW), /duplicate agent/);
  b.agents.pop();
  b.agents.push({ id: 'muse.other', role: 'member' });
  assert.throws(() => claimTask(b, 'T-003', 'muse.other', NOW), /unknown agent/);
  b.agents.pop();
  b.tasks[0].owner = 'muse.other';
  assert.throws(() => heartbeat(b, 'muse.h', NOW), /unknown owner/);
});

test('known identity variants and legacy lead normalize in ownership and audit', () => {
  for (const [input, id] of [[' Mese.MrBit ', 'muse.mrbit'], [' Muse.H ', 'muse.h'], ['MUSE.Sro', 'muse.sro']]) {
    const b = board();
    const task = claimTask(b, 'T-003', input, NOW);
    assert.equal(task.owner, id);
    assert.equal(task.history.at(-1).by, id);
    task.owner = input;
    assert.equal(heartbeat(b, id, NOW + 1), 1);
    transition(b, 'T-003', id, 'in_progress', null, NOW + 1);
    assert.deepEqual(validateBoard(b, NOW + 1), []);
  }
});
