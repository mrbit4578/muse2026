'use strict';
// River round2: CI must validate the LIVE board/registry, not only unit tests.
// Skips on branches without live files (e.g. main before PR8 merges); strict when present.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { validateBoard } = require('../team/lib/board.cjs');

const boardPath = path.join(__dirname, '..', 'team', 'board.json');
const regPath = path.join(__dirname, '..', 'team', 'registry.json');
const hasLive = fs.existsSync(boardPath) && fs.existsSync(regPath);

test('live board.json + registry.json validate (one lead, agents match, no secrets)', { skip: !hasLive && 'no live board/registry on this branch' }, () => {
  const board = JSON.parse(fs.readFileSync(boardPath, 'utf8'));
  const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
  assert.deepEqual(validateBoard(board), []);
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
  const raw = fs.readFileSync(boardPath, 'utf8') + fs.readFileSync(regPath, 'utf8');
  assert.equal(/sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}/.test(raw), false, 'no secret-like value in live files');
});
