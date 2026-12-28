'use strict';
// River round3+4: deleting live board/registry must FAIL CI, never skip.
// Schema-equivalent validation of the live files. Failure messages name
// file/field only — values are never printed (a secret pasted into
// task.owner or registry.teamLead must not leak into CI logs).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { validateBoard } = require('../team/lib/board.cjs');

const boardPath = path.join(__dirname, '..', 'team', 'board.json');
const regPath = path.join(__dirname, '..', 'team', 'registry.json');

function readJsonFieldOnly(file, label) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (_e) {
    assert.fail(label + ' missing/unreadable (deletion is a failure, not a skip)');
  }
  try {
    return JSON.parse(raw);
  } catch (_e) {
    assert.fail(label + ' is not valid JSON (content withheld)');
  }
  return null;
}

function dupIds(items) {
  const seen = new Set();
  const dups = [];
  for (const it of items) {
    const id = it && it.id;
    if (typeof id !== 'string' || !id) { dups.push('(missing id)'); continue; }
    if (seen.has(id)) dups.push(id);
    seen.add(id);
  }
  return dups;
}

test('live board.json + registry.json exist (deletion is a failure, not a skip)', () => {
  assert.ok(fs.existsSync(boardPath), 'team/board.json missing — live board deleted?');
  assert.ok(fs.existsSync(regPath), 'team/registry.json missing — live registry deleted?');
});

test('live board.json + registry.json validate (schema-equivalent, values withheld)', () => {
  const board = readJsonFieldOnly(boardPath, 'team/board.json');
  const reg = readJsonFieldOnly(regPath, 'team/registry.json');
  const bad = (field) => assert.fail('live validation failed at field: ' + field);

  if (!board || typeof board !== 'object' || Array.isArray(board)) bad('board');
  if (board.version !== 1) bad('board.version (must be number 1)');
  if (!Array.isArray(board.agents) || board.agents.length === 0) bad('board.agents');
  if (!Array.isArray(board.tasks)) bad('board.tasks');
  if (dupIds(board.agents).length) bad('board.agents[].id duplicate/missing');
  if (dupIds(board.tasks).length) bad('board.tasks[].id duplicate/missing');
  // board.cjs core validation; report count only, its messages embed values.
  const coreErrors = validateBoard(board);
  if (coreErrors.length) bad('board (validateBoard: ' + coreErrors.length + ' error(s), values withheld)');

  if (!reg || typeof reg !== 'object' || Array.isArray(reg)) bad('registry');
  if (reg.version !== 1) bad('registry.version (must be number 1)');
  if (!Array.isArray(reg.agents) || reg.agents.length === 0) bad('registry.agents');
  if (dupIds(reg.agents).length) bad('registry.agents[].id duplicate/missing');
  for (const a of reg.agents) {
    if (!['team_lead', 'member'].includes(a && a.role)) bad('registry.agents[].role');
  }
  const leads = reg.agents.filter((a) => a.role === 'team_lead');
  if (leads.length !== 1) bad('registry.agents team_lead count');
  if (reg.teamLead !== leads[0].id) bad('registry.teamLead');

  if (!Array.isArray(reg.projects) || reg.projects.length === 0) bad('registry.projects');
  if (dupIds(reg.projects).length) bad('registry.projects[].id duplicate/missing');
  const projectIds = new Set(reg.projects.map((p) => p.id));
  for (const p of reg.projects) {
    if (typeof p.name !== 'string' || !p.name.trim()) bad('registry.projects[].name');
  }

  const rules = reg.rules || {};
  if (rules.secretsInRepo !== false) bad('registry.rules.secretsInRepo');
  if (rules.noClaimNoWork !== true) bad('registry.rules.noClaimNoWork');
  if (!Number.isFinite(rules.leaseMinutes) || rules.leaseMinutes <= 0) bad('registry.rules.leaseMinutes');
  if (rules.productionNeedsOwnerApproval !== true) bad('registry.rules.productionNeedsOwnerApproval');

  const boardMap = new Map(board.agents.map((a) => [a.id, a.role]));
  const regMap = new Map(reg.agents.map((a) => [a.id, a.role]));
  if (boardMap.size !== regMap.size) bad('board.agents vs registry.agents count');
  for (const [id, role] of regMap) {
    if (boardMap.get(id) !== role) bad('board.agents/registry.agents id+role match');
  }
  for (const t of board.tasks) {
    if (typeof t.title !== 'string' || !t.title.trim()) bad('board.tasks[].title');
    if (!projectIds.has(t.project)) bad('board.tasks[].project (unknown project)');
    if (t.owner !== null && !regMap.has(t.owner)) bad('board.tasks[].owner');
  }
});
