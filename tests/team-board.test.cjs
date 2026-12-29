'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const {
  validateBoard,
  claimTask,
  heartbeat,
  transition,
  confirmDone,
  canonicalScopeEntry,
  scopeOverlap,
  parseRfc3339,
  leaseExpired,
  prepareOperation,
  validatePrepared,
  commitPrepared,
  executeOperation,
  replayCommands,
  parseBoardStrict,
} = require('../team/lib/board.cjs');

const NOW = Date.parse('2026-12-28T00:00:00Z');
const HANDOFF = { summary: 'x', evidence: 'test pass', nextStep: 'lead review' };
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
  assert.deepEqual(validateBoard(board(), NOW), []);
  const b = board();
  b.agents[1].role = 'team_lead';
  assert.match(validateBoard(b, NOW).join(), /exactly one team_lead/);
});

test('claim prevents double ownership and scope overlap', () => {
  const b = board();
  claimTask(b, 'T1', 'muse.h', NOW);
  assert.throws(() => claimTask(b, 'T1', 'muse.sro', NOW), /already owned/);
  assert.throws(() => claimTask(b, 'T2', 'muse.sro', NOW), /scope overlaps/);
  claimTask(b, 'T3', 'muse.sro', NOW);
});

test('expired lease can be reclaimed, heartbeat renews live lease only', () => {
  const b = board();
  claimTask(b, 'T1', 'muse.h', NOW, 60);
  assert.equal(heartbeat(b, 'muse.h', NOW + 30 * 60000, 60), 1);
  claimTask(b, 'T1', 'muse.sro', NOW + 91 * 60000, 60);
  assert.equal(b.tasks[0].owner, 'muse.sro');
  assert.equal(b.tasks[0].history.at(-1).event, 'reclaim');
  assert.equal(b.tasks[0].history.at(-1).previousOwner, 'muse.h');
});

test('blocker: heartbeat cannot resurrect an expired lease', () => {
  const b = board();
  claimTask(b, 'T1', 'muse.h', NOW, 60);
  const lease = b.tasks[0].leaseUntil;
  assert.equal(heartbeat(b, 'muse.h', NOW + 61 * 60000, 60), 0);
  assert.equal(b.tasks[0].leaseUntil, lease);
  assert.throws(() => heartbeat(b, 'nobody', NOW), /unknown agent/);
  assert.throws(() => transition(b, 'T1', 'muse.h', 'in_progress', null, NOW + 61 * 60000), /lease expired/);
  claimTask(b, 'T1', 'muse.h', NOW + 61 * 60000, 60);
  assert.equal(heartbeat(b, 'muse.h', NOW + 62 * 60000, 60), 1);
});

test('blocker: null owner is explicit and cannot transition/confirm', () => {
  const b = board();
  assert.throws(() => transition(b, 'T1', 'muse.h', 'in_progress', null, NOW), /owner is null/);
  const bad = board();
  bad.tasks[0] = { ...bad.tasks[0], status: 'claimed', owner: null, leaseUntil: new Date(NOW + 60000).toISOString() };
  assert.match(validateBoard(bad, NOW).join(), /active without owner/);
  const bad2 = board();
  bad2.tasks[0].owner = '';
  assert.match(validateBoard(bad2, NOW).join(), /owner must be an agent id or null/);
  const bad3 = board();
  bad3.tasks[0].owner = 'ghost';
  assert.match(validateBoard(bad3, NOW).join(), /unknown owner ghost/);
  claimTask(b, 'T1', 'muse.h', NOW);
  transition(b, 'T1', 'muse.h', 'ready', null, NOW);
  assert.equal(b.tasks[0].owner, null);
  claimTask(b, 'T1', 'muse.sro', NOW);
  assert.equal(b.tasks[0].owner, 'muse.sro');
});

test('blocker: scope entries are validated', () => {
  for (const scope of [[], [''], ['  '], ['/etc/passwd'], ['../secret'], ['team/../x'],
    ['C:\\repo'], ['team/*'], ['.'], [42], ['team', './team/']]) {
    const b = board();
    b.tasks[0].scope = scope;
    assert.match(validateBoard(b, NOW).join(), /scope/, JSON.stringify(scope));
  }
  const b = board();
  b.tasks[0].scope = ['../secret'];
  assert.throws(() => claimTask(b, 'T1', 'muse.h', NOW), /invalid scope/);
});

test('blocker: scope canonicalisation makes equivalent paths collide', () => {
  assert.equal(canonicalScopeEntry('./team//lib/'), 'team/lib');
  assert.equal(canonicalScopeEntry('team\\lib'), 'team/lib');
  assert.equal(canonicalScopeEntry('team/ONBOARDING.md'), 'team/ONBOARDING.md');
  assert.equal(canonicalScopeEntry('../x'), null);
  assert.equal(scopeOverlap(['./TEAM/'], ['team/lib']), true);
  assert.equal(scopeOverlap(['team-a'], ['team']), false);
  const b = board();
  b.tasks[1].scope = ['./TEAM//lib/'];
  claimTask(b, 'T1', 'muse.h', NOW);
  assert.deepEqual(b.tasks[0].scope, ['team']);
  assert.throws(() => claimTask(b, 'T2', 'muse.sro', NOW), /scope overlaps/);
});

test('blocker: claim only from claimable states, idempotent for same owner', () => {
  const b = board();
  claimTask(b, 'T1', 'muse.h', NOW, 60);
  transition(b, 'T1', 'muse.h', 'in_progress', null, NOW);
  const snapshot = JSON.stringify(b.tasks[0]);
  claimTask(b, 'T1', 'muse.h', NOW + 10 * 60000, 60);
  assert.equal(JSON.stringify(b.tasks[0]), snapshot);
  assert.equal(b.tasks[0].status, 'in_progress');
  for (const status of ['backlog', 'blocked', 'done', 'review']) {
    const c = board();
    c.tasks[2] = {
      ...c.tasks[2],
      status,
      owner: status === 'backlog' ? null : 'muse.h',
      leaseUntil: status === 'backlog' || status === 'done' ? null : new Date(NOW + 3600000).toISOString(),
      ...(status === 'review' || status === 'done' ? { handoff: HANDOFF } : {}),
      ...(status === 'done'
        ? {
            confirmedBy: 'mese.mrbit',
            history: [
              { at: new Date(NOW - 180000).toISOString(), by: 'muse.h', event: 'claim' },
              { at: new Date(NOW - 120000).toISOString(), by: 'muse.h', event: 'in_progress' },
              { at: new Date(NOW - 60000).toISOString(), by: 'muse.h', event: 'review' },
              { at: new Date(NOW).toISOString(), by: 'mese.mrbit', event: 'done' },
            ],
            confirmedAt: new Date(NOW).toISOString(),
            selfConfirmed: false,
          }
        : {}),
    };
    assert.throws(() => claimTask(c, 'T3', 'muse.sro', NOW), /cannot be claimed|already owned/, status);
  }
});

test('blocker: done requires review + lead confirmation', () => {
  const b = board();
  claimTask(b, 'T1', 'muse.h', NOW);
  transition(b, 'T1', 'muse.h', 'in_progress', null, NOW);
  assert.throws(() => transition(b, 'T1', 'muse.h', 'done', HANDOFF, NOW), /confirmDone/);
  assert.throws(() => confirmDone(b, 'T1', 'mese.mrbit', NOW), /must be in review/);
  assert.throws(() => transition(b, 'T1', 'muse.h', 'review', { summary: 'x' }, NOW), /handoff\.evidence/);
  transition(b, 'T1', 'muse.h', 'review', HANDOFF, NOW);
  assert.throws(() => confirmDone(b, 'T1', 'muse.h', NOW), /only the team_lead/);
  confirmDone(b, 'T1', 'mese.mrbit', NOW);
  assert.equal(b.tasks[0].status, 'done');
  assert.equal(b.tasks[0].confirmedBy, 'mese.mrbit');
  assert.equal(b.tasks[0].selfConfirmed, false);
  const snapshot = JSON.stringify(b.tasks[0]);
  confirmDone(b, 'T1', 'mese.mrbit', NOW + 60000);
  assert.equal(JSON.stringify(b.tasks[0]), snapshot);
  assert.deepEqual(validateBoard(b, NOW), []);
});

test('lead can send review back for rework with a fresh lease', () => {
  const b = board();
  claimTask(b, 'T1', 'muse.h', NOW, 60);
  transition(b, 'T1', 'muse.h', 'in_progress', null, NOW);
  transition(b, 'T1', 'muse.h', 'review', HANDOFF, NOW);
  transition(b, 'T1', 'mese.mrbit', 'in_progress', null, NOW + 90 * 60000, 60);
  assert.equal(heartbeat(b, 'muse.h', NOW + 91 * 60000, 60), 1);
});

test('backlog -> ready is lead-only', () => {
  const b = board();
  b.tasks[0] = { ...b.tasks[0], status: 'backlog' };
  assert.throws(() => transition(b, 'T1', 'muse.h', 'ready', null, NOW), /team_lead/);
  transition(b, 'T1', 'mese.mrbit', 'ready', null, NOW);
  claimTask(b, 'T1', 'muse.h', NOW);
});

test('LEASE: missing/invalid leaseUntil, invalid now/leaseMinutes', () => {
  const b = board();
  b.tasks[0] = { ...b.tasks[0], status: 'claimed', owner: 'muse.h', leaseUntil: null };
  assert.equal(heartbeat(b, 'muse.h', NOW, 60), 0);
  assert.equal(b.tasks[0].leaseUntil, null);
  assert.throws(() => transition(b, 'T1', 'muse.h', 'in_progress', null, NOW), /lease expired/);
  assert.match(validateBoard(b, NOW).join(), /active without valid leaseUntil/);
  assert.throws(() => claimTask(b, 'T2', 'muse.h', NaN, 60), /now must be a valid timestamp/);
  assert.throws(() => claimTask(b, 'T2', 'muse.h', NOW, 0), /leaseMinutes must be > 0/);
  assert.throws(() => claimTask(b, 'T2', 'muse.h', NOW, Infinity), /leaseMinutes must be > 0/);
});

test('NULL: malformed board/agents/tasks do not throw TypeError', () => {
  assert.ok(validateBoard(null, NOW).length > 0);
  assert.ok(validateBoard({ agents: null, tasks: null }, NOW).length > 0);
  assert.equal(scopeOverlap(null, ['team']), true);
  assert.equal(scopeOverlap(['team'], [null, 123]), true);
  assert.throws(() => claimTask(null, 'T1', 'muse.h', NOW), /board must have agents/);
  assert.throws(() => heartbeat(null, 'muse.h', NOW), /board must have agents/);
  assert.throws(() => transition(null, 'T1', 'muse.h', 'in_progress', null, NOW), /board must have agents/);
  assert.throws(() => confirmDone(null, { taskId: 'T1', by: 'mese.mrbit', now: NOW }), /board must have agents/);
});

test('LEAD: confirmDone object-arg form and agent validation', () => {
  const b = board();
  claimTask(b, 'T1', 'muse.h', NOW);
  transition(b, 'T1', 'muse.h', 'in_progress', null, NOW);
  transition(b, 'T1', 'muse.h', 'review', HANDOFF, NOW);
  confirmDone(b, { taskId: 'T1', by: 'mese.mrbit', now: NOW + 1000 });
  assert.equal(b.tasks[0].status, 'done');
  assert.equal(b.tasks[0].leaseUntil, null);
  assert.equal(b.tasks[0].history.at(-1).event, 'done');

  const dup = board();
  dup.agents.push({ id: 'muse.h', role: 'member' });
  assert.match(validateBoard(dup, NOW).join(), /duplicate agent/);
  const badRole = board();
  badRole.agents[1].role = 'admin';
  assert.match(validateBoard(badRole, NOW).join(), /bad role/);
});

test('SCOPE: ./ segments, [ ] wildcards, and prefix boundary', () => {
  assert.equal(canonicalScopeEntry('team/./lib/'), 'team/lib');
  assert.equal(canonicalScopeEntry('team/[a]'), null);
  assert.equal(scopeOverlap(['team'], ['team2']), false);
  assert.equal(scopeOverlap(['./team//lib/'], ['TEAM/lib/x']), true);
});

test('BLOCKER Gemini: expired review/blocked cannot be hijacked by claim', () => {
  const c = board();
  c.tasks[0] = {
    ...c.tasks[0],
    status: 'review',
    owner: 'muse.h',
    leaseUntil: new Date(NOW - 1000).toISOString(),
    handoff: HANDOFF,
    history: [
      { at: new Date(NOW - 180000).toISOString(), by: 'muse.h', event: 'claim' },
      { at: new Date(NOW - 120000).toISOString(), by: 'muse.h', event: 'in_progress' },
      { at: new Date(NOW - 60000).toISOString(), by: 'muse.h', event: 'review' },
    ],
  };
  assert.throws(
    () => claimTask(c, 'T1', 'muse.sro', NOW, 60),
    (err) => err && err.code === 'ILLEGAL_CLAIM_REVIEW' && /cannot be claimed.*awaiting lead/.test(err.message),
  );
  assert.equal(c.tasks[0].owner, 'muse.h');
  confirmDone(c, 'T1', 'mese.mrbit', NOW + 86400000);
  assert.equal(c.tasks[0].status, 'done');

  const d = board();
  d.tasks[0] = {
    ...d.tasks[0],
    status: 'blocked',
    owner: 'muse.h',
    leaseUntil: new Date(NOW - 1000).toISOString(),
    history: [
      { at: new Date(NOW - 120000).toISOString(), by: 'muse.h', event: 'claim' },
      { at: new Date(NOW - 60000).toISOString(), by: 'muse.h', event: 'blocked' },
    ],
  };
  assert.throws(
    () => claimTask(d, 'T1', 'muse.sro', NOW, 60),
    (err) => err && err.code === 'ILLEGAL_CLAIM_STATUS' && /cannot be claimed.*blocked/.test(err.message),
  );
  assert.equal(d.tasks[0].owner, 'muse.h');
  transition(d, 'T1', 'muse.h', 'ready', null, NOW);
  assert.equal(d.tasks[0].owner, null);
  claimTask(d, 'T1', 'muse.sro', NOW, 60);
  assert.equal(d.tasks[0].owner, 'muse.sro');
});

test('BLOCKER Gemini: blocked heartbeat keeps owner, lead rescue release', () => {
  const b = board();
  claimTask(b, 'T1', 'muse.h', NOW, 60);
  transition(b, 'T1', 'muse.h', 'blocked', null, NOW);
  assert.equal(heartbeat(b, 'muse.h', NOW + 30 * 60000, 60), 1);
  assert.throws(() => claimTask(b, 'T1', 'muse.sro', NOW + 30 * 60000), /cannot be claimed/);
  assert.throws(() => transition(b, 'T1', 'muse.sro', 'ready', null, NOW), /owned by muse\.h/);
  transition(b, 'T1', 'mese.mrbit', 'ready', null, NOW);
  assert.equal(b.tasks[0].owner, null);
  const c = board();
  c.tasks[0] = { ...c.tasks[0], status: 'blocked', owner: null, leaseUntil: null };
  assert.match(validateBoard(c, NOW).join(), /blocked without owner/);
  transition(c, 'T1', 'mese.mrbit', 'ready', null, NOW);
  assert.equal(c.tasks[0].status, 'ready');
});

test('BLOCKER Gemini: review scope stays reserved, rework cannot collide', () => {
  const b = board();
  claimTask(b, 'T1', 'muse.h', NOW, 60);
  transition(b, 'T1', 'muse.h', 'in_progress', null, NOW);
  transition(b, 'T1', 'muse.h', 'review', HANDOFF, NOW);
  assert.throws(() => claimTask(b, 'T2', 'muse.sro', NOW + 86400000), /scope overlaps/);
  claimTask(b, 'T3', 'muse.sro', NOW + 86400000);
  transition(b, 'T1', 'mese.mrbit', 'in_progress', null, NOW + 86400000, 60);
  assert.deepEqual(validateBoard(b, NOW + 86400000), []);
});

test('BLOCKER Gemini: pre-existing scope conflict does not deadlock ready claim', () => {
  const b = board();
  const live = new Date(NOW + 3600000).toISOString();
  b.tasks[0] = {
    ...b.tasks[0],
    status: 'in_progress',
    owner: 'muse.h',
    leaseUntil: live,
    history: [
      { at: new Date(NOW - 120000).toISOString(), by: 'muse.h', event: 'claim' },
      { at: new Date(NOW - 60000).toISOString(), by: 'muse.h', event: 'in_progress' },
    ],
  };
  b.tasks[1] = {
    ...b.tasks[1],
    status: 'in_progress',
    owner: 'muse.sro',
    leaseUntil: live,
    history: [
      { at: new Date(NOW - 120000).toISOString(), by: 'muse.sro', event: 'claim' },
      { at: new Date(NOW - 60000).toISOString(), by: 'muse.sro', event: 'in_progress' },
    ],
  };
  assert.match(validateBoard(b, NOW).join(), /scope conflict: T1 vs T2/);
  claimTask(b, 'T3', 'muse.h', NOW);
  assert.equal(b.tasks[2].owner, 'muse.h');
  transition(b, 'T2', 'muse.sro', 'ready', null, NOW);
  assert.deepEqual(validateBoard(b, NOW), []);
});

test('BLOCKER Gemini: scopeOverlap fails closed, NFC preserves distinct filenames while case/alias forms collide', () => {
  for (const bad of [null, undefined, [], [''], ['../team'], ['team/*'], [42], 'team']) {
    assert.equal(scopeOverlap(bad, ['docs']), true, JSON.stringify(bad));
    assert.equal(scopeOverlap(['docs'], bad), true, JSON.stringify(bad));
  }
  assert.equal(scopeOverlap(['TEAM/LIB'], ['team/lib/x']), true);
  assert.equal(scopeOverlap(['ＴＥＡＭ/lib'], ['team/lib']), false); // NFC: fullwidth is distinct path
  assert.equal(scopeOverlap(['straße.md'], ['strasse.md']), false); // distinct files on disk
  assert.equal(scopeOverlap(['STRASSE.md'], ['strasse.md']), true); // case-insensitive match
  assert.equal(canonicalScopeEntry('team./lib'), null);
  assert.equal(canonicalScopeEntry('team /lib'), null);
  assert.equal(canonicalScopeEntry('team/lib:ads'), null);
  assert.equal(canonicalScopeEntry('team/{a,b}'), null);
  assert.equal(scopeOverlap(['team./lib'], ['docs']), true);
  const b = board();
  b.tasks[0].scope = ['TEAM'];
  claimTask(b, 'T1', 'muse.h', NOW);
  assert.throws(() => claimTask(b, 'T2', 'muse.sro', NOW), /scope overlaps/);
});

test('BLOCKER Gemini: ready/backlog must be ownerless (no ready hijack)', () => {
  const b = board();
  b.tasks[0].owner = 'muse.h';
  assert.match(validateBoard(b, NOW).join(), /ready task must have owner null/);
  assert.throws(() => claimTask(b, 'T1', 'muse.sro', NOW), /owner null/);
  const c = board();
  c.tasks[0] = { ...c.tasks[0], status: 'backlog', leaseUntil: new Date(NOW + 60000).toISOString() };
  assert.match(validateBoard(c, NOW).join(), /backlog task must have leaseUntil null/);
});

test('Round 10 I3: strict RFC3339 parser and multi-timezone invariance', () => {
  for (const value of ['2026-12-28', '2026-12-28T00:00:00', '2026-02-29T00:00:00Z', '1900-02-29T00:00:00Z', '2026-01-01T24:00:00Z', '2026-01-01T00:00:00+24:00', '1']) {
    assert.ok(Number.isNaN(parseRfc3339(value)));
    const b = board();
    b.tasks[0] = { ...b.tasks[0], status: 'claimed', owner: 'muse.h', leaseUntil: value };
    assert.ok(validateBoard(b, NOW).length > 0);
    assert.equal(leaseExpired(b.tasks[0], NOW), true);
  }
  assert.equal(parseRfc3339('2026-12-28T07:00:00+07:00'), NOW);
  assert.ok(Number.isFinite(parseRfc3339('2000-02-29T00:00:00Z')));

  // Subprocess check under UTC, Asia/Saigon, and America/New_York
  const probeCode = `
    const { parseRfc3339, claimTask, transition, confirmDone, validateBoard } = require(${JSON.stringify(path.join(__dirname, '..', 'team', 'lib', 'board.cjs'))});
    const b = {
      version: 1,
      agents: [{ id: 'mese.mrbit', role: 'team_lead' }, { id: 'muse.h', role: 'member' }],
      tasks: [{ id: 'T1', title: 'TZ check', status: 'ready', scope: ['team/README.md'], owner: null, leaseUntil: null, history: [] }],
    };
    claimTask(b, 'T1', 'muse.h', '2026-12-28T07:00:00+07:00', 60);
    transition(b, 'T1', 'muse.h', 'in_progress', null, '2026-12-28T00:10:00Z');
    transition(b, 'T1', 'muse.h', 'review', { summary: 's', evidence: 'e', nextStep: 'n' }, '2026-12-27T19:20:00-05:00');
    confirmDone(b, 'T1', 'mese.mrbit', '2026-12-28T00:30:00Z');
    console.log(JSON.stringify({ errs: validateBoard(b, '2026-12-28T01:00:00Z'), task: b.tasks[0] }));
  `;
  const outputs = ['UTC', 'Asia/Saigon', 'America/New_York'].map((tz) =>
    execFileSync(process.execPath, ['-e', probeCode], {
      env: { ...process.env, TZ: tz },
      encoding: 'utf8',
    }).trim(),
  );
  assert.equal(outputs[0], outputs[1]);
  assert.equal(outputs[1], outputs[2]);
  assert.deepEqual(JSON.parse(outputs[0]).errs, []);
});

test('Round 10 I4: prepareOperation -> validatePrepared -> commitPrepared atomicity & unvalidated commit guard', () => {
  const b = board();
  claimTask(b, 'T1', 'muse.h', NOW, 60);
  const before = JSON.stringify(b);

  // Prepare does NOT mutate `b` until commitPrepared is called
  const prepared = prepareOperation(b, {
    op: 'transition',
    taskId: 'T1',
    agentId: 'muse.h',
    status: 'in_progress',
    now: NOW + 1000,
  });
  assert.equal(JSON.stringify(b), before, 'prepareOperation must not mutate caller board');
  assert.throws(() => commitPrepared(b, prepared), /cannot commit unvalidated/);
  assert.equal(JSON.stringify(b), before, 'rejected unvalidated commit must not mutate caller board');

  validatePrepared(prepared);
  commitPrepared(b, prepared);
  assert.equal(b.tasks[0].status, 'in_progress');

  // Rework colliding with another active owner's scope fails atomically without altering handoff/status/history
  transition(b, 'T1', 'muse.h', 'review', HANDOFF, NOW + 2000);
  // Pre-seed active conflicting task from muse.sro to force rework clash check
  b.tasks[1] = {
    ...b.tasks[1],
    status: 'in_progress',
    owner: 'muse.sro',
    leaseUntil: new Date(NOW + 3600000).toISOString(),
  };
  const snapClash = JSON.stringify(b);
  assert.throws(
    () => transition(b, 'T1', 'mese.mrbit', 'in_progress', null, NOW + 3000, 60),
    /scope overlaps active task/,
  );
  assert.equal(JSON.stringify(b), snapClash, 'failed rework transition must leave zero partial mutation');
});

test('Round 10 I4: replayCommands equivalence with live API and strict transition-table history replay', () => {
  const init = {
    version: 1,
    agents: [
      { id: 'mese.mrbit', role: 'team_lead' },
      { id: 'muse.h', role: 'member' },
      { id: 'muse.sro', role: 'member' },
    ],
    tasks: [
      { id: 'T1', title: 'Task 1', status: 'backlog', scope: ['team/README.md'], owner: null, leaseUntil: null, history: [] },
    ],
  };
  const commands = [
    { op: 'transition', taskId: 'T1', agentId: 'mese.mrbit', status: 'ready', now: '2026-12-28T00:00:00Z' },
    { op: 'claim', taskId: 'T1', agentId: 'muse.h', now: '2026-12-28T00:01:00Z', leaseMinutes: 30 },
    { op: 'claim', taskId: 'T1', agentId: 'muse.sro', now: '2026-12-28T00:35:00Z', leaseMinutes: 60 },
    { op: 'heartbeat', agentId: 'muse.sro', now: '2026-12-28T01:00:00Z', leaseMinutes: 60 },
    { op: 'transition', taskId: 'T1', agentId: 'muse.sro', status: 'in_progress', now: '2026-12-28T01:10:00Z' },
    { op: 'transition', taskId: 'T1', agentId: 'muse.sro', status: 'review', handoff: HANDOFF, now: '2026-12-28T01:20:00Z' },
    { op: 'confirmDone', taskId: 'T1', agentId: 'mese.mrbit', now: '2026-12-28T01:30:00Z' },
  ];

  const live = JSON.parse(JSON.stringify(init));
  for (const cmd of commands) executeOperation(live, cmd);
  const replayed = replayCommands(init, commands);
  assert.deepEqual(replayed, live);
  assert.deepEqual(validateBoard(replayed, '2026-12-28T02:00:00Z'), []);

  // Forged persisted histories rejected by unified transition-table replay:
  // 1) Skipping in_progress (claim -> review -> done)
  const skipInProgress = JSON.parse(JSON.stringify(replayed));
  skipInProgress.tasks[0].history = [
    { at: '2026-12-28T00:01:00Z', by: 'muse.sro', event: 'claim' },
    { at: '2026-12-28T01:20:00Z', by: 'muse.sro', event: 'review' },
    { at: '2026-12-28T01:30:00Z', by: 'mese.mrbit', event: 'done' },
  ];
  assert.ok(validateBoard(skipInProgress, '2026-12-28T02:00:00Z').some((e) => e.includes('history replay failed')));

  // 2) Duplicate done events
  const dupDone = JSON.parse(JSON.stringify(replayed));
  dupDone.tasks[0].history = [
    { at: '2026-12-28T00:01:00Z', by: 'muse.sro', event: 'claim' },
    { at: '2026-12-28T00:10:00Z', by: 'muse.sro', event: 'in_progress' },
    { at: '2026-12-28T01:00:00Z', by: 'mese.mrbit', event: 'done' },
    { at: '2026-12-28T01:20:00Z', by: 'muse.sro', event: 'review' },
    { at: '2026-12-28T01:30:00Z', by: 'mese.mrbit', event: 'done' },
  ];
  assert.ok(validateBoard(dupDone, '2026-12-28T02:00:00Z').some((e) => e.includes('duplicate done')));

  // 3) Intervening event between review and done
  const intervening = JSON.parse(JSON.stringify(replayed));
  intervening.tasks[0].history = [
    { at: '2026-12-28T00:01:00Z', by: 'muse.sro', event: 'claim' },
    { at: '2026-12-28T00:10:00Z', by: 'muse.sro', event: 'in_progress' },
    { at: '2026-12-28T01:20:00Z', by: 'muse.sro', event: 'review' },
    { at: '2026-12-28T01:25:00Z', by: 'muse.sro', event: 'in_progress' },
    { at: '2026-12-28T01:30:00Z', by: 'mese.mrbit', event: 'done' },
  ];
  assert.ok(validateBoard(intervening, '2026-12-28T02:00:00Z').some((e) => e.includes('intervening')));

  // 4) Out-of-order history timestamps
  const outOfOrder = JSON.parse(JSON.stringify(replayed));
  outOfOrder.tasks[0].history[2].at = '2026-12-27T00:00:00Z';
  assert.ok(validateBoard(outOfOrder, '2026-12-28T02:00:00Z').some((e) => e.includes('out of order')));

  // 5) Mismatched selfConfirmed / confirmedAt metadata
  const badSelf = JSON.parse(JSON.stringify(replayed));
  badSelf.tasks[0].selfConfirmed = true;
  assert.ok(validateBoard(badSelf, '2026-12-28T02:00:00Z').some((e) => e.includes('selfConfirmed')));

  const badConfirmedAt = JSON.parse(JSON.stringify(replayed));
  badConfirmedAt.tasks[0].confirmedAt = '2026-12-28T05:00:00Z';
  assert.ok(validateBoard(badConfirmedAt, '2026-12-28T02:00:00Z').some((e) => e.includes('confirmedAt')));

  // 6) CRLF & mixed LF/CRLF board JSON intake parses identically
  const crlfRaw = JSON.stringify(replayed, null, 2).replace(/\n/g, '\r\n');
  assert.deepEqual(parseBoardStrict(crlfRaw, '2026-12-28T02:00:00Z'), replayed);
});
