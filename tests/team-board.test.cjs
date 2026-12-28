'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateBoard, claimTask, heartbeat, transition } = require('../team/lib/board.cjs');

const board = () => ({
  agents: [
    { id: 'mese.mrbit', role: 'team_lead' },
    { id: 'muse.h', role: 'member' },
    { id: 'muse.sro', role: 'member' },
  ],
  tasks: [
    { id: 'T1', title: 'A', status: 'ready', scope: ['team/'], owner: null },
    { id: 'T2', title: 'B', status: 'ready', scope: ['team/lib'], owner: null },
    { id: 'T3', title: 'C', status: 'ready', scope: ['docs/'], owner: null },
  ],
});

test('valid board, exactly one lead', () => {
  assert.deepEqual(validateBoard(board()), []);
  const b = board(); b.agents[1].role = 'team_lead';
  assert.match(validateBoard(b).join(), /exactly one team_lead/);
});

test('claim prevents double ownership and scope overlap', () => {
  const b = board(); const now = Date.parse('2026-12-28T00:00:00Z');
  claimTask(b, 'T1', 'muse.h', now);
  assert.throws(() => claimTask(b, 'T1', 'muse.sro', now), /already owned/);
  assert.throws(() => claimTask(b, 'T2', 'muse.sro', now), /scope overlaps/);
  claimTask(b, 'T3', 'muse.sro', now);
});

test('expired lease can be reclaimed, heartbeat renews', () => {
  const b = board(); const now = Date.parse('2026-12-28T00:00:00Z');
  claimTask(b, 'T1', 'muse.h', now, 60);
  assert.equal(heartbeat(b, 'muse.h', now + 30 * 60000, 60), 1);
  claimTask(b, 'T1', 'muse.sro', now + 91 * 60000, 60);
  assert.equal(b.tasks[0].owner, 'muse.sro');
});

test('done requires owner and handoff evidence', () => {
  const b = board(); const now = Date.parse('2026-12-28T00:00:00Z');
  claimTask(b, 'T1', 'muse.h', now);
  assert.throws(() => transition(b, 'T1', 'muse.sro', 'done', {}), /owned by/);
  assert.throws(() => transition(b, 'T1', 'muse.h', 'done', { summary: 'x' }), /handoff\.evidence/);
  transition(b, 'T1', 'muse.h', 'done', { summary: 'x', evidence: 'test 4/4', nextStep: 'lead review' });
  assert.equal(b.tasks[0].status, 'done');
});
