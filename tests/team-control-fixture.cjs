'use strict';
const { createBoardControl } = require('../team/lib/board.cjs');

const LEAD = 'muse.mrbit', H = 'muse.h', SRO = 'muse.sro';
const NOW = Date.parse('2026-12-28T00:00:00Z');
const ids = [LEAD, H, SRO];

function fixture(board = {
  sources: ['team/board.json'], mode: 'live', connected: true, version: 1, freshUntil: NOW + 60000,
  agents: ids.map(id => ({ id, role: id === LEAD ? 'team_lead' : 'member' })),
  tasks: ['T-003', 'T-005', 'trial'].map(id => ({ id, title: id, scope: [id], status: 'ready', owner: null })),
}, now = NOW, allowLegacyLead = false) {
  const auth = new Map(ids.map(id => [id, { agentId: id, sessionId: 'session-' + id }]));
  const state = { board, auth, now, log: [] };
  const api = createBoardControl({
    clock: () => state.now, authenticate: handle => auth.get(handle),
    audit: state.log, authority: board, allowLegacyLead,
  });
  function ack(handle, taskIds) {
    const { view, board } = api.read(handle);
    api.ackBoard(handle, { ...view, event: 'board_ack', taskIds: taskIds ?? board.tasks.map(t => t.id) });
    return view;
  }
  function team() {
    return Object.fromEntries(ids.map(id => [id, ack(id)]));
  }
  return Object.assign(state, { api, ack, team });
}

module.exports = { fixture, LEAD, H, SRO, NOW };
