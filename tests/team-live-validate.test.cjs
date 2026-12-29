'use strict';
/**
 * Live board.json + registry.json validation via the shared compiled contract
 * (`parseLivePairStrict` / `validateLivePair` — zero generic schema interpreter).
 * All diagnostics are fixed field labels; untrusted values never enter messages.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  parseLivePairStrict,
  validateLivePair,
  validateBoard,
  claimTask,
  transition,
  confirmDone,
} = require('../team/contract/index.cjs');

const root = path.resolve(__dirname, '..');
const boardPath = path.join(root, 'team', 'board.json');
const regPath = path.join(root, 'team', 'registry.json');
const boardExPath = path.join(root, 'team', 'board.example.json');
const regExPath = path.join(root, 'team', 'registry.example.json');

test('live board.json, registry.json, and example pair exist and pass strict JSON + compiled contract', () => {
  assert.equal(fs.existsSync(boardPath), true, 'team/board.json missing');
  assert.equal(fs.existsSync(regPath), true, 'team/registry.json missing');
  const livePair = parseLivePairStrict(fs.readFileSync(boardPath), fs.readFileSync(regPath));
  assert.equal(validateLivePair(livePair.board, livePair.registry), null);

  const exPair = parseLivePairStrict(fs.readFileSync(boardExPath), fs.readFileSync(regExPath));
  assert.equal(validateLivePair(exPair.board, exPair.registry), null);
});

function fixture() {
  const agents = [
    { id: 'fixture.lead', role: 'team_lead' },
    { id: 'muse.h', role: 'member' },
  ];
  const board = {
    version: 1,
    agents,
    tasks: [
      {
        id: 'T-001',
        title: 'Fixture',
        project: 'fixture-project',
        status: 'ready',
        owner: null,
        leaseUntil: null,
        scope: ['fixtures/task.md'],
      },
    ],
  };
  const registry = {
    version: 1,
    agents: structuredClone(agents),
    teamLead: 'fixture.lead',
    projects: [{ id: 'fixture-project', name: 'Fixture project' }],
    rules: {
      secretsInRepo: false,
      noClaimNoWork: true,
      leaseMinutes: 120,
      productionNeedsOwnerApproval: true,
    },
  };
  return [board, registry];
}

test('live validator accepts empty board and genuine lead-confirmed done lifecycle', () => {
  const [b, r] = fixture();
  assert.equal(validateLivePair({ ...b, tasks: [] }, r), null);
  const now = '2026-12-28T00:00:00Z';
  claimTask(b, 'T-001', 'muse.h', now);
  transition(b, 'T-001', 'muse.h', 'in_progress', null, now);
  transition(b, 'T-001', 'muse.h', 'review', { summary: 's', evidence: 'e', nextStep: 'n' }, now);
  confirmDone(b, 'T-001', r.teamLead, now);
  assert.equal(b.tasks[0].status, 'done');
  assert.equal(b.tasks[0].leaseUntil, null);
  assert.equal(validateLivePair(b, r), null);
});

test('compiled contract violations fail by fixed field label only and never leak embedded canary secrets', () => {
  const [board, reg] = fixture();
  assert.equal(validateLivePair(board, reg), null);
  const fakeSecret = ['github', 'pat', 'FAKEFAKEFAKEFAKEFAKEFAKE'].join('_');
  const canary = ['CANARY', 'SECRET', 'LIVE987654'].join('_');

  const mutations = [
    (b) => { b.tasks[0].acceptance = [9]; },
    (b) => { b.tasks[0].confirmedAt = 42; },
    (b) => { b.tasks[0].claimedAt = []; },
    (b) => { b.tasks[0].confirmedBy = true; },
    (b) => { b.tasks[0].selfConfirmed = 'false'; },
    (b) => {
      Object.assign(b.tasks[0], {
        status: 'review',
        owner: 'muse.h',
        leaseUntil: '2999-01-01T00:00:00Z',
        handoff: { summary: 42, evidence: 'e', nextStep: 'n' },
      });
    },
    (b) => { b.tasks[0].scope = ['./team/lib']; },
    (b) => { b.tasks[0].scope = ['TEAM/lib', 'team/lib']; },
    (b) => { b.tasks[0].history = 'oops'; },
    (b) => { b.tasks[0].title = '   '; },
    (b) => {
      Object.assign(b.tasks[0], {
        status: 'done',
        owner: 'muse.h',
        leaseUntil: null,
        confirmedBy: 'fixture.lead',
        history: [],
        handoff: { summary: 's', evidence: 'e', nextStep: 'n' },
      });
    },
    (b) => {
      Object.assign(b.tasks[0], {
        status: 'in_progress',
        owner: 'muse.h',
        leaseUntil: '2999-01-01T00:00:00',
      });
    },
    (b) => { b.tasks[0].owner = fakeSecret; },
    (b) => { b.tasks[0][canary] = canary; },
    (_b, r) => { r.teamLead = fakeSecret; },
    (_b, r) => { r.rules.secretsInRepo = true; },
    (_b, r) => { r.projects[0].id = ' whitespace-id'; },
    (b, r) => {
      b.agents.push({ id: 'muse\th', role: 'member' });
      r.agents.push({ id: 'muse\th', role: 'member' });
    },
  ];

  for (const mutate of mutations) {
    const b = structuredClone(board);
    const r = structuredClone(reg);
    mutate(b, r);
    const field = validateLivePair(b, r);
    assert.ok(typeof field === 'string' && field.length > 0, 'mutation must fail validation');
    assert.equal(field.includes('FAKE'), false, 'failure label must never contain PAT substring');
    assert.equal(field.includes('LIVE987654'), false, 'failure label must never contain canary substring');
  }

  // Missing leaseUntil on done task rejected by both validateLivePair and validateBoard
  const missingLease = structuredClone(board);
  Object.assign(missingLease.tasks[0], {
    status: 'done',
    owner: 'muse.h',
    confirmedBy: reg.teamLead,
    handoff: { summary: 's', evidence: 'e', nextStep: 'n' },
  });
  delete missingLease.tasks[0].leaseUntil;
  assert.notEqual(validateLivePair(missingLease, reg), null);
  assert.ok(validateBoard(missingLease).some((e) => e.includes('leaseUntil null')));
});
