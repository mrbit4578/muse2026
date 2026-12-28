'use strict';
// River round3: deleting live board/registry must FAIL CI, never skip.
// (Round2 skipped when files were absent, so `git rm team/board.json` passed.)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { validateBoard } = require('../team/lib/board.cjs');

const boardPath = path.join(__dirname, '..', 'team', 'board.json');
const regPath = path.join(__dirname, '..', 'team', 'registry.json');

test('live board.json + registry.json exist (deletion is a failure, not a skip)', () => {
  assert.equal(fs.existsSync(boardPath), true, 'team/board.json missing — live board deleted?');
  assert.equal(fs.existsSync(regPath), true, 'team/registry.json missing — live registry deleted?');
});

test('live board.json + registry.json validate (one lead, agents match, no secrets)', () => {
  const board = JSON.parse(fs.readFileSync(boardPath, 'utf8'));
  const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
  assert.deepEqual(validateBoard(board), []);
  assert.ok(Array.isArray(reg.agents) && reg.agents.length > 0, 'registry agents[] required');
  const regIds = reg.agents.map((a) => a && a.id);
  assert.equal(new Set(regIds).size, regIds.length, 'registry agent ids unique');
  for (const a of reg.agents) assert.ok(['team_lead', 'member'].includes(a.role), 'registry role valid: ' + a.id);
  const leads = reg.agents.filter((a) => a.role === 'team_lead');
  assert.equal(leads.length, 1, 'exactly one team_lead in registry');
  assert.equal(reg.teamLead, leads[0].id);
  const boardMap = new Map(board.agents.map((a) => [a.id, a.role]));
  const regMap = new Map(reg.agents.map((a) => [a.id, a.role]));
  assert.equal(boardMap.size, regMap.size, 'board and registry agent counts match');
  for (const [id, role] of regMap) {
    assert.equal(boardMap.get(id), role, 'registry agent id+role matches board: ' + id);
  }
  for (const t of board.tasks) {
    assert.ok(t.owner === null || regMap.has(t.owner), 'task owner is null or in registry: ' + t.id);
  }
  assert.equal(reg.rules && reg.rules.secretsInRepo, false);
});
