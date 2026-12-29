'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateBoard, claimTask, heartbeat, transition, confirmDone,
  canonicalScopeEntry, scopeOverlap,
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
  const b = board(); b.agents[1].role = 'team_lead';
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
});

test('blocker: heartbeat cannot resurrect an expired lease', () => {
  const b = board();
  claimTask(b, 'T1', 'muse.h', NOW, 60);
  const lease = b.tasks[0].leaseUntil;
  assert.equal(heartbeat(b, 'muse.h', NOW + 61 * 60000, 60), 0);
  assert.equal(b.tasks[0].leaseUntil, lease); // unchanged, still expired
  assert.throws(() => heartbeat(b, 'nobody', NOW), /unknown agent/);
  // owner must re-claim; transition on a dead lease is refused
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
  const bad2 = board(); bad2.tasks[0].owner = '';
  assert.match(validateBoard(bad2, NOW).join(), /owner must be an agent id or null/);
  const bad3 = board(); bad3.tasks[0].owner = 'ghost';
  assert.match(validateBoard(bad3, NOW).join(), /unknown owner ghost/);
  // release returns owner to null and task is claimable again
  claimTask(b, 'T1', 'muse.h', NOW);
  transition(b, 'T1', 'muse.h', 'ready', null, NOW);
  assert.equal(b.tasks[0].owner, null);
  claimTask(b, 'T1', 'muse.sro', NOW);
  assert.equal(b.tasks[0].owner, 'muse.sro');
});

test('blocker: scope entries are validated', () => {
  for (const scope of [[], [''], ['  '], ['/etc/passwd'], ['../secret'], ['team/../x'],
    ['C:\\repo'], ['team/*'], ['.'], [42], ['team', './team/']]) {
    const b = board(); b.tasks[0].scope = scope;
    assert.match(validateBoard(b, NOW).join(), /scope/, JSON.stringify(scope));
  }
  const b = board(); b.tasks[0].scope = ['../secret'];
  assert.throws(() => claimTask(b, 'T1', 'muse.h', NOW), /invalid scope/);
});

test('blocker: scope canonicalisation makes equivalent paths collide', () => {
  assert.equal(canonicalScopeEntry('./team//lib/'), 'team/lib');
  assert.equal(canonicalScopeEntry('team\\lib'), 'team/lib');
  assert.equal(canonicalScopeEntry('team/ONBOARDING.md'), 'team/ONBOARDING.md');
  assert.equal(canonicalScopeEntry('../x'), null);
  assert.equal(scopeOverlap(['./TEAM/'], ['team/lib']), true);
  assert.equal(scopeOverlap(['team-a'], ['team']), false); // segment-aware
  const b = board();
  b.tasks[1].scope = ['./TEAM//lib/'];
  claimTask(b, 'T1', 'muse.h', NOW);
  assert.deepEqual(b.tasks[0].scope, ['team']); // stored canonical
  assert.throws(() => claimTask(b, 'T2', 'muse.sro', NOW), /scope overlaps/);
});

test('blocker: claim only from claimable states, idempotent for same owner', () => {
  const b = board();
  claimTask(b, 'T1', 'muse.h', NOW, 60);
  transition(b, 'T1', 'muse.h', 'in_progress', null, NOW);
  const snapshot = JSON.stringify(b.tasks[0]);
  claimTask(b, 'T1', 'muse.h', NOW + 10 * 60000, 60); // idempotent, no downgrade
  assert.equal(JSON.stringify(b.tasks[0]), snapshot);
  assert.equal(b.tasks[0].status, 'in_progress');
  for (const status of ['backlog', 'blocked', 'done', 'review']) {
    const c = board();
    c.tasks[2] = {
      ...c.tasks[2], status,
      owner: status === 'backlog' ? null : 'muse.h',
      leaseUntil: status === 'backlog' || status === 'done' ? null : new Date(NOW + 3600000).toISOString(),
      ...(status === 'review' || status === 'done' ? { handoff: HANDOFF } : {}),
      ...(status === 'done' ? { confirmedBy: 'mese.mrbit', history: [
        { at: new Date(NOW - 180000).toISOString(), by: 'muse.h', event: 'claim' },
        { at: new Date(NOW - 120000).toISOString(), by: 'muse.h', event: 'in_progress' },
        { at: new Date(NOW - 60000).toISOString(), by: 'muse.h', event: 'review' },
        { at: new Date(NOW).toISOString(), by: 'mese.mrbit', event: 'done' },
      ], confirmedAt: new Date(NOW).toISOString(), selfConfirmed: false } : {}),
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
  confirmDone(b, 'T1', 'mese.mrbit', NOW + 60000); // idempotent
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

  // Expired review/blocked are NOT reclaimable (see hijack test below).
});

test('NULL: malformed board/agents/tasks do not throw TypeError', () => {
  assert.ok(validateBoard(null, NOW).length > 0);
  assert.ok(validateBoard({ agents: null, tasks: null }, NOW).length > 0);
  // Fail closed: unknown/invalid scope overlaps everything.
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
  c.tasks[0] = { ...c.tasks[0], status: 'review', owner: 'muse.h', leaseUntil: new Date(NOW - 1000).toISOString(), handoff: HANDOFF };
  assert.throws(() => claimTask(c, 'T1', 'muse.sro', NOW, 60), /cannot be claimed.*awaiting lead/);
  assert.equal(c.tasks[0].owner, 'muse.h');
  // Lead can still confirm long after the lease timestamp passes.
  confirmDone(c, 'T1', 'mese.mrbit', NOW + 86400000);
  assert.equal(c.tasks[0].status, 'done');

  const d = board();
  d.tasks[0] = { ...d.tasks[0], status: 'blocked', owner: 'muse.h', leaseUntil: new Date(NOW - 1000).toISOString() };
  assert.throws(() => claimTask(d, 'T1', 'muse.sro', NOW, 60), /cannot be claimed.*blocked/);
  assert.equal(d.tasks[0].owner, 'muse.h');
  // No deadlock: owner releases expired blocked work, then it is claimable.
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
  // Lead can release someone else's blocked task; a member cannot.
  assert.throws(() => transition(b, 'T1', 'muse.sro', 'ready', null, NOW), /owned by muse\.h/);
  transition(b, 'T1', 'mese.mrbit', 'ready', null, NOW);
  assert.equal(b.tasks[0].owner, null);
  // Ownerless blocked (corrupt board) is lead-rescuable, and flagged.
  const c = board();
  c.tasks[0] = { ...c.tasks[0], status: 'blocked', owner: null, leaseUntil: null };
  assert.match(validateBoard(c, NOW).join(), /blocked without owner/);
  transition(c, 'T1', 'mese.mrbit', 'ready', null, NOW);
  assert.equal(c.tasks[0].status, 'ready');
});

test('BLOCKER Gemini: review scope stays reserved, rework cannot collide', () => {
  const b = board();
  claimTask(b, 'T1', 'muse.h', NOW, 60); // scope team
  transition(b, 'T1', 'muse.h', 'in_progress', null, NOW);
  transition(b, 'T1', 'muse.h', 'review', HANDOFF, NOW);
  // Lease timestamp passes while awaiting lead: overlapping ready task
  // still cannot claim (no scope freeing, no later rework collision).
  assert.throws(() => claimTask(b, 'T2', 'muse.sro', NOW + 86400000), /scope overlaps/);
  claimTask(b, 'T3', 'muse.sro', NOW + 86400000); // unrelated docs/ is fine
  transition(b, 'T1', 'mese.mrbit', 'in_progress', null, NOW + 86400000, 60);
  assert.deepEqual(validateBoard(b, NOW + 86400000), []);
});

test('BLOCKER Gemini: pre-existing scope conflict does not deadlock ready claim', () => {
  const b = board();
  const live = new Date(NOW + 3600000).toISOString();
  b.tasks[0] = { ...b.tasks[0], status: 'in_progress', owner: 'muse.h', leaseUntil: live };
  b.tasks[1] = { ...b.tasks[1], status: 'in_progress', owner: 'muse.sro', leaseUntil: live };
  assert.match(validateBoard(b, NOW).join(), /scope conflict: T1 vs T2/);
  claimTask(b, 'T3', 'muse.h', NOW); // unrelated ready task still claimable
  assert.equal(b.tasks[2].owner, 'muse.h');
  // The conflicting pair can still be released to resolve the board.
  transition(b, 'T2', 'muse.sro', 'ready', null, NOW);
  assert.deepEqual(validateBoard(b, NOW), []);
});

test('BLOCKER Gemini: scopeOverlap fails closed, case/alias forms collide', () => {
  for (const bad of [null, undefined, [], [''], ['../team'], ['team/*'], [42], 'team']) {
    assert.equal(scopeOverlap(bad, ['docs']), true, JSON.stringify(bad));
    assert.equal(scopeOverlap(['docs'], bad), true, JSON.stringify(bad));
  }
  assert.equal(scopeOverlap(['TEAM/LIB'], ['team/lib/x']), true); // case
  assert.equal(scopeOverlap(['ＴＥＡＭ/lib'], ['team/lib']), false); // NFC: fullwidth is a different path
  assert.equal(scopeOverlap(['straße.md'], ['strasse.md']), false); // no ß->ss fold: different files
  assert.equal(scopeOverlap(['STRASSE.md'], ['strasse.md']), true); // case-insensitive
  assert.equal(canonicalScopeEntry('team./lib'), null); // Windows trailing dot
  assert.equal(canonicalScopeEntry('team /lib'), null); // Windows trailing space
  assert.equal(canonicalScopeEntry('team/lib:ads'), null); // ADS colon
  assert.equal(canonicalScopeEntry('team/{a,b}'), null); // brace glob
  assert.equal(scopeOverlap(['team./lib'], ['docs']), true); // invalid => closed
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


test('real claims: blocked never reserves scope; same owner overlap is allowed', () => {
  const b = board();
  claimTask(b, 'T1', 'muse.h', NOW);
  transition(b, 'T1', 'muse.h', 'blocked', null, NOW);
  claimTask(b, 'T2', 'muse.sro', NOW);
  assert.deepEqual(validateBoard(b, NOW), []);
  const c = board();
  claimTask(c, 'T1', 'muse.h', NOW);
  claimTask(c, 'T2', 'muse.h', NOW);
  assert.deepEqual(validateBoard(c, NOW), []);
});

test('strict RFC3339 parser and now apply uniformly to core operations', () => {
  const { parseRfc3339, leaseExpired } = require('../team/lib/board.cjs');
  for (const value of ['2026-12-28', '2026-12-28T00:00:00', '2026-02-29T00:00:00Z', '2026-01-01T24:00:00Z', '2026-01-01T00:00:00+24:00', '1']) {
    assert.ok(Number.isNaN(parseRfc3339(value)));
    const b = board(); b.tasks[0] = { ...b.tasks[0], status: 'claimed', owner: 'muse.h', leaseUntil: value };
    assert.ok(validateBoard(b, NOW).length > 0);
    assert.equal(leaseExpired(b.tasks[0], NOW), true);
  }
  assert.equal(parseRfc3339('2026-12-28T07:00:00+07:00'), NOW);
  assert.ok(Number.isFinite(parseRfc3339('2000-02-29T00:00:00Z')));
  assert.ok(Number.isNaN(parseRfc3339('1900-02-29T00:00:00Z')));
  const b = board();
  claimTask(b, 'T1', 'muse.h', '2026-12-28T07:00:00+07:00');
  assert.equal(b.tasks[0].claimedAt, '2026-12-28T00:00:00.000Z');
  assert.equal(heartbeat(b, 'muse.h', '2026-12-28T00:01:00Z'), 1);
  transition(b, 'T1', 'muse.h', 'in_progress', null, '2026-12-28T00:02:00Z');
  transition(b, 'T1', 'muse.h', 'review', HANDOFF, '2026-12-28T00:03:00Z');
  confirmDone(b, 'T1', 'mese.mrbit', '2026-12-28T00:04:00Z');
  assert.deepEqual(validateBoard(b, '2026-12-28T00:05:00Z'), []);
  for (const bad of ['2026-12-28T00:00:00', NaN, Infinity]) {
    assert.throws(() => claimTask(board(), 'T1', 'muse.h', bad), /now must be a valid timestamp/);
    assert.ok(validateBoard(board(), bad).length);
  }
});

test('handoff type and complete strings, non-active leases', () => {
  for (const handoff of [null, [], 'text', 1]) {
    const b = board(); b.tasks[0].status = 'backlog'; b.tasks[0].handoff = handoff;
    assert.match(validateBoard(b, NOW).join(), /handoff must be an object/);
  }
  const b = board(); b.tasks[0].status = 'done'; b.tasks[0].confirmedBy = 'mese.mrbit';
  b.tasks[0].handoff = HANDOFF; b.tasks[0].leaseUntil = '2999-01-01T00:00:00Z';
  assert.match(validateBoard(b, NOW).join(), /done task must have leaseUntil null/);
  b.tasks[0].leaseUntil = null; b.tasks[0].handoff = { ...HANDOFF, summary: 42 };
  assert.match(validateBoard(b, NOW).join(), /handoff.summary/);
});

test('round7: done needs owner + history, title needs non-whitespace', () => {
  const genuine = () => {
    const b = board();
    Object.assign(b.tasks[0], { status: 'done', owner: 'muse.h', leaseUntil: null,
      confirmedBy: 'mese.mrbit', handoff: HANDOFF, history: [
        { at: new Date(NOW - 180000).toISOString(), by: 'muse.h', event: 'claim' },
        { at: new Date(NOW - 120000).toISOString(), by: 'muse.h', event: 'in_progress' },
        { at: new Date(NOW - 60000).toISOString(), by: 'muse.h', event: 'review' },
        { at: new Date(NOW).toISOString(), by: 'mese.mrbit', event: 'done' },
      ], confirmedAt: new Date(NOW).toISOString(), selfConfirmed: false });
    return b;
  };
  assert.deepEqual(validateBoard(genuine(), NOW), []);
  const noOwner = genuine(); noOwner.tasks[0].owner = null;
  assert.match(validateBoard(noOwner, NOW).join(), /done without owner/);
  for (const history of [[], undefined, 'x']) {
    const b = genuine(); b.tasks[0].history = history;
    assert.match(validateBoard(b, NOW).join(), /done without history|history must be an array/);
  }
  for (const title of ['', '   ', '\t\n', 42, undefined]) {
    const b = board(); b.tasks[0].title = title;
    assert.match(validateBoard(b, NOW).join(), /title must be a non-empty string/);
  }
});

test('round8: done history proves claim/review/lead confirmation and metadata', () => {
  const at = (m) => `2026-12-28T00:0${m}:00Z`;
  const genuine = () => ({
    version: 1,
    agents: [{ id: 'mese.mrbit', role: 'team_lead' }, { id: 'muse.h', role: 'member' }],
    tasks: [{
      id: 'T-1', title: 'Valid title', project: 'p1', status: 'done', owner: 'muse.h',
      confirmedBy: 'mese.mrbit', confirmedAt: at(3), selfConfirmed: false,
      leaseUntil: null, scope: ['team/README.md'],
      handoff: { summary: 's', evidence: 'e', nextStep: 'n' },
      history: [
        { at: at(0), by: 'muse.h', event: 'claim' },
        { at: at(1), by: 'muse.h', event: 'in_progress' },
        { at: at(2), by: 'muse.h', event: 'review' },
        { at: at(3), by: 'mese.mrbit', event: 'done' },
      ],
    }],
  });
  assert.deepEqual(validateBoard(genuine()), []);
  const mutations = [
    (t) => { t.history = [null]; },
    (t) => { t.history = t.history.slice(0, 1); },
    (t) => { t.history.at(-1).by = 'muse.h'; },
    (t) => { t.history.splice(2, 1); },
    (t) => { t.history.push({ at: at(4), by: 'muse.h', event: 'blocked' }); },
    (t) => { t.confirmedAt = at(4); },
    (t) => { t.selfConfirmed = true; },
    (t) => { delete t.confirmedAt; },
    (t) => { delete t.selfConfirmed; },
    (t) => { t.history[1].at = '2025-12-28T00:00:00Z'; },
    (t) => { t.history[0].at = 'not-a-date'; },
    (t) => { t.history[0].by = 'unknown'; },
    (t) => { t.history[0].event = 'invented'; },
  ];
  for (const mutate of mutations) {
    const b = genuine(); mutate(b.tasks[0]);
    assert.ok(validateBoard(b).length > 0, 'done history mutation must fail');
  }
});

test('round9: done history rejects duplicate done events and intervening events between review and done', () => {
  const mkDone = (history) => ({
    version: 1,
    agents: [{ id: 'mese.mrbit', role: 'team_lead' }, { id: 'muse.h', role: 'member' }],
    tasks: [{
      id: 'T-1', title: 'Valid title', project: 'p1', status: 'done', owner: 'muse.h',
      confirmedBy: 'mese.mrbit', confirmedAt: '2026-12-28T00:02:00Z', selfConfirmed: false,
      leaseUntil: null, scope: ['team/README.md'],
      handoff: { summary: 's', evidence: 'e', nextStep: 'n' },
      history,
    }],
  });
  const dupDone = mkDone([
    { at: '2026-12-28T00:00:00Z', by: 'muse.h', event: 'claim' },
    { at: '2026-12-28T00:01:00Z', by: 'mese.mrbit', event: 'done' },
    { at: '2026-12-28T00:01:30Z', by: 'muse.h', event: 'review' },
    { at: '2026-12-28T00:02:00Z', by: 'mese.mrbit', event: 'done' },
  ]);
  assert.ok(validateBoard(dupDone).some((e) => e.includes('duplicate done')));
  const intervening = mkDone([
    { at: '2026-12-28T00:00:00Z', by: 'muse.h', event: 'claim' },
    { at: '2026-12-28T00:01:00Z', by: 'muse.h', event: 'review' },
    { at: '2026-12-28T00:01:30Z', by: 'muse.h', event: 'in_progress' },
    { at: '2026-12-28T00:02:00Z', by: 'mese.mrbit', event: 'done' },
  ]);
  assert.ok(validateBoard(intervening).some((e) => e.includes('intervening')));
});
