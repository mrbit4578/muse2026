'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../team/lib/board.cjs');
const { fixture, H, SRO, LEAD, NOW } = require('./team-control-fixture.cjs');
const SOURCE = 'team/board.json';
const HANDOFF = { summary: 'trial', evidence: 'fixture', nextStep: 'review' };
const send = (f, h, view, taskIds, task) =>
  f.api.ackBoard(h, { ...view, event: 'board_ack', taskIds }, task);

function denied(f, action, reason) {
  const before = structuredClone(f.board);
  const count = f.log.length;
  assert.throws(action, reason);
  assert.deepEqual(f.board, before);
  assert.equal(f.log.length, count + 1);
  assert.equal(f.log.at(-1).result, 'denied');
  assert.match(f.log.at(-1).reason, reason);
}

test('heartbeat cannot supply or replace a board ACK', () => {
  const f = fixture();
  f.api.claimTask(H, f.team()[H], 'T-003');
  const { view } = f.api.read(H);
  const sro = f.ack(SRO);
  f.ack(LEAD);
  assert.equal(f.api.heartbeat(H, 'T-003').visible, false);
  denied(f, () => f.api.ackBoard(H, { ...view, event: 'heartbeat', taskIds: ['T-003'] }), /board ACK required/);
  denied(f, () => f.api.claimTask(SRO, sro, 'T-005'), /muse.h: board ACK required/);
  const result = f.api.claimTask(H, f.ack(H), 'T-005');
  assert.equal(result.history.at(-1).event, 'claim');
});

test('ACK rejects wrong revisions, unseen tasks and incomplete Sro visibility', () => {
  const f = fixture();
  f.ack(LEAD);
  const { view } = f.api.read(H);
  denied(f, () => send(f, H, { ...view, version: 6 }, ['T-003']), /board view/);
  for (const ids of [[], ['unknown'], ['T-005', 'T-005']]) {
    denied(f, () => send(f, H, view, ids), /invalid board ACK/);
  }
  for (const ids of [['T-003'], ['T-005']]) {
    denied(f, () => f.ack(SRO, ids), /T-003 and T-005/);
  }
  send(f, H, view, ['T-003']);
  denied(f, () => f.api.claimTask(H, view, 'T-005'), /missing task T-005/);
  denied(f, () => f.api.claimTask(H, view, 'T-003'), /muse.sro: board ACK required/);
});

test('missing, wrong, duplicate or conflicting board sources block claims', () => {
  for (const sources of [undefined, [], ['other'], [SOURCE, SOURCE], [SOURCE, 'other'], ['other', SOURCE]]) {
    const f = fixture();
    const view = f.team()[H];
    f.board.sources = sources;
    denied(f, () => f.api.claimTask(H, view, 'T-003'), /exactly one board source/);
  }
  const f = fixture();
  f.board.source = SOURCE;
  denied(f, () => f.api.read(H), /exactly one board source/);
});

test('stale or unavailable data locks every write before mutation', () => {
  const f = fixture();
  f.api.claimTask(H, f.team()[H], 'T-003');
  const view = f.ack(H);
  f.now = f.board.freshUntil;
  denied(f, () => f.api.claimTask(H, view, 'T-005'), /stale/);
  denied(f, () => f.api.renewLeases(H, view), /stale/);
  denied(f, () => f.api.transition(H, view, 'T-003', 'in_progress'), /stale/);
  denied(f, () => send(f, H, view, ['T-003']), /stale/);
  denied(f, () => f.api.confirmDone(LEAD, view, 'T-003'), /stale/);
});

test('unknown and ambiguous identities cannot write', () => {
  for (const id of ['mrbit', 'muse.h/muse.sro', 'muse.other', null]) {
    const f = fixture();
    const view = f.team()[H];
    f.auth.get(H).agentId = id;
    denied(f, () => f.api.claimTask(H, view, 'T-003'), /unknown agent/);
  }
  const f = fixture();
  f.board.agents.push({ id: ' MESE.MRBIT ', role: 'member' });
  denied(f, () => f.api.read(H), /duplicate agent/);
  f.board.agents.pop();
  f.board.tasks[0].owner = 'muse.other';
  denied(f, () => f.api.read(H), /unknown owner/);
});

test('known identity variants and explicitly enabled legacy lead normalize in ownership and audit', () => {
  for (const [input, id] of [[' Mese.MrBit ', LEAD], [' Muse.H ', H], ['MUSE.Sro', SRO]]) {
    const f = fixture(undefined, NOW, true);
    f.auth.get(id).agentId = input;
    const task = f.api.claimTask(id, f.team()[id], 'T-003');
    assert.equal(task.owner, id);
    assert.equal(task.history.at(-1).by, id);
    assert.equal(f.log.at(-1).agentId, id);
    f.board.tasks[0].owner = input;
    f.board.version++;
    assert.equal(f.api.renewLeases(id, f.ack(id)), 1);
    f.api.transition(id, f.ack(id), 'T-003', 'in_progress');
    assert.deepEqual(core.validateBoard(f.board, f.now), []);
  }
});

test('G01 heartbeat alone cannot clear a blocker, ACK or renew a lease', () => {
  const f = fixture();
  Object.assign(f.board.tasks[0], {
    status: 'blocked', owner: SRO, leaseUntil: new Date(f.now + 120000).toISOString(),
  });
  const { view } = f.api.read(SRO);
  const before = structuredClone(f.board);
  assert.deepEqual(f.api.heartbeat(SRO, 'T-003'), { alive: true, visible: false });
  assert.deepEqual(f.board, before);
  denied(f, () => f.api.renewLeases(SRO, view), /board ACK/);
  denied(f, () => f.api.transition(SRO, view, 'T-003', 'ready'), /board ACK/);
  send(f, SRO, view, ['T-003', 'T-005']);
  assert.equal(f.api.heartbeat(SRO, 'T-003').visible, true);
  assert.equal(f.board.tasks[0].status, 'blocked');
});

test('G02 ACK rejects wrong source, version, session, identity and read receipt', () => {
  const f = fixture();
  const { view } = f.api.read(SRO);
  const ids = ['T-003', 'T-005'];
  for (const change of [{ source: 'other' }, { version: '1' }, { version: 2 },
    { sessionId: 'old' }, { agentId: H }, { readId: 'fake' }, { mode: 'sample' }]) {
    denied(f, () => send(f, SRO, { ...view, ...change }, ids), /board view/);
    assert.equal(f.api.heartbeat(SRO, 'T-005').visible, false);
  }
  denied(f, () => send(f, H, view, ids), /board view/);
  f.auth.get(SRO).sessionId = 'rotated';
  denied(f, () => send(f, SRO, view, ids), /board view/);
});

test('G03 ACK rejects missing Sro tasks, missing target and unknown or duplicate IDs', () => {
  const f = fixture();
  const { view } = f.api.read(SRO);
  for (const ids of [[], ['T-003'], ['T-005'], ['T-003', 'T-005', 'ghost'], ['T-003', 'T-005', 'T-005']]) {
    denied(f, () => send(f, SRO, view, ids), /invalid board ACK|T-003 and T-005|missing task/);
  }
  denied(f, () => send(f, SRO, view, ['T-003', 'T-005'], 'trial'), /invalid board ACK|T-003 and T-005|missing task/);
  const partial = ['T-003', 'T-005'];
  send(f, SRO, view, partial);
  partial.push('trial');
  denied(f, () => f.api.claimTask(SRO, view, 'trial'), /board ACK/);
});

test('G04 trial claim needs all three current, authenticated ACKs', () => {
  const f = fixture();
  f.board.agents[2].boardAck = { event: 'board_ack', version: 1, taskIds: ['T-003', 'T-005'] };
  const view = f.ack(H);
  f.ack(LEAD);
  f.api.heartbeat(SRO, 'T-005');
  denied(f, () => f.api.claimTask(H, view, 'trial'), /board ACK required/);
  f.ack(SRO);
  f.auth.get(SRO).sessionId = 'new';
  denied(f, () => f.api.claimTask(H, view, 'trial'), /board ACK required/);
  f.ack(SRO);
  assert.equal(f.api.claimTask(H, view, 'trial').owner, H);
  assert.equal(f.board.version, 2);
  assert.equal(f.board.tasks[2].status, 'claimed');
  assert.deepEqual(f.log.at(-1), { action: 'claimTask', agentId: H, taskId: 'trial', at: f.now,
    source: SOURCE, version: 1, nextVersion: 2, result: 'allowed' });
  denied(f, () => f.api.claimTask(H, view, 'trial'), /board view/);
});

test('G05 stale, disconnected, sample, cache, fallback and alternate sources lock reads and writes', () => {
  for (const bad of [{ mode: 'sample' }, { mode: 'cache' }, { mode: 'fallback' }, { mode: undefined },
    { connected: false }, { connected: 'true' }, { source: 'team/board.example.json' }, { source: 'mirror' },
    { freshUntil: NaN }, { freshUntil: undefined }, { sample: true }, { stale: true }, { cached: true }, { version: 0 }]) {
    const f = fixture();
    const views = f.team();
    Object.assign(f.board, bad);
    denied(f, () => f.api.read(H), /source|stale|version/);
    denied(f, () => f.api.claimTask(H, views[H], 'trial'), /source|stale|version/);
  }
  const f = fixture();
  const views = f.team();
  f.board.sources = ['mirror'];
  denied(f, () => f.api.claimTask(H, views[H], 'trial'), /board source/);
});

test('G06 heartbeat or refreshing the source cannot extend an expired receipt', () => {
  const f = fixture();
  const views = f.team();
  f.now = f.board.freshUntil - 1;
  assert.equal(f.api.heartbeat(H, 'trial').visible, true);
  f.board.freshUntil += 60000;
  f.now++;
  assert.equal(f.api.heartbeat(H, 'trial').visible, false);
  denied(f, () => f.api.claimTask(H, views[H], 'trial'), /board view/);
  f.board.freshUntil = NaN;
  denied(f, () => f.api.read(H), /stale/);
});

test('G07 revision drift, same-revision replacement and rollback cannot authorize writes', () => {
  const f = fixture();
  const stamped = f.team()[H];
  f.board.tasks[2].title = 'different payload';
  denied(f, () => f.api.claimTask(H, stamped, 'trial'), /revision/);
  f.board.version++;
  denied(f, () => f.api.claimTask(H, stamped, 'trial'), /board view/);
  const fresh = f.team()[H];
  f.board.version--;
  denied(f, () => f.api.claimTask(H, fresh, 'trial'), /revision/);
});

test('G08 raw mutators are private and every direct write rejects missing or foreign proof', () => {
  const f = fixture();
  for (const key of ['claimTask', 'transition', 'renewLeases', 'heartbeat', 'confirmDone', 'ackBoard']) {
    assert.equal(core[key], undefined);
  }
  const other = fixture();
  const foreign = other.team()[H];
  const own = f.api.read(H);
  for (const invoke of [
    proof => f.api.claimTask(H, proof, 'trial'),
    proof => f.api.transition(H, proof, 'trial', 'in_progress'),
    proof => f.api.renewLeases(H, proof),
    proof => f.api.confirmDone(H, proof, 'trial'),
  ]) {
    denied(f, () => invoke(own.view), /board ACK/);
    denied(f, () => invoke(own.board), /board view/);
    denied(f, () => invoke(foreign), /board view/);
    denied(f, () => invoke({ ...own.view, source: 'mirror' }), /board view/);
  }
  assert.throws(() => core.createBoardControl({ authority: f.board, audit: [], authenticate() {} }), /duplicate/);
});

test('G09 canonical identity forbids ambiguous registry, implicit mese aliases and role elevation', () => {
  for (const id of ['mese.mrbit', ' MESE.H ', 'muse.ghost', '', null, 'muse.h.extra']) {
    const f = fixture();
    f.auth.get(H).agentId = id;
    denied(f, () => f.api.read(H), /unknown agent/);
  }
  for (const [change, error] of [[{ id: ' MUSE.SRO ' }, /duplicate/],
    [{ id: 'mese.h' }, /unknown agent/], [{ role: 'team_lead' }, /bad role/]]) {
    const f = fixture();
    Object.assign(f.board.agents[1], change);
    denied(f, () => f.api.read(H), error);
  }
  const f = fixture();
  f.auth.get(H).agentId = '  MUSE.H ';
  f.auth.get(H).role = 'team_lead';
  f.board.tasks[2].status = 'backlog';
  const view = f.ack(H);
  assert.equal(view.agentId, H);
  denied(f, () => f.api.transition(H, view, 'trial', 'ready'), /only the team_lead/);
  denied(f, () => f.api.confirmDone(H, view, 'trial'), /only the team_lead/);
});

test('G10 owner, handoff and prior implementer cannot self-review across sessions or spelling changes', () => {
  const lead = ' MUSE.Mrbit ';
  for (const data of [{ owner: lead }, { implementer: lead }, { handoff: { ...HANDOFF, by: lead } },
    { history: [{ event: 'claim', by: lead }] }, { history: [{ event: 'claim', by: 'mese.mrbit' }] },
    { history: [{ event: 'reclaim', by: H, previousOwner: lead }] }]) {
    const f = fixture();
    Object.assign(f.board.tasks[2], { status: 'review', owner: H, handoff: HANDOFF, ...data });
    f.auth.set('new', { sessionId: 'another', agentId: 'Muse.MRBIT' });
    const view = f.ack('new');
    denied(f, () => f.api.confirmDone('new', view, 'trial'), /self-review/);
    denied(f, () => f.api.transition('new', view, 'trial', 'in_progress'), /self-review/);
  }
  const f = fixture();
  f.board.tasks[2].history = [{ by: 'mese.h', event: 'claim' }];
  denied(f, () => f.api.read(LEAD), /unknown agent/);
});

test('G11 changed identity or revoked session invalidates an existing ACK', () => {
  const f = fixture();
  const view = f.team()[H];
  f.auth.get(H).agentId = LEAD;
  denied(f, () => f.api.claimTask(H, view, 'trial'), /ambiguous session/);
  f.auth.delete(H);
  denied(f, () => f.api.claimTask(H, view, 'trial'), /invalid session/);
});

test('G12 real claim, scoped lease, handoff, lead rework and independent confirmation', () => {
  const f = fixture();
  const v = f.team()[SRO];
  const result = f.api.claimTask(SRO, v, 'trial');
  result.owner = LEAD;
  const snapshot = f.api.read(H);
  snapshot.board.tasks[2].owner = LEAD;
  assert.equal(f.board.tasks[2].owner, SRO);
  const partial = f.ack(SRO, ['T-003', 'T-005']);
  denied(f, () => f.api.renewLeases(SRO, partial), /board ACK/);
  f.now++;
  assert.equal(f.api.renewLeases(SRO, f.ack(SRO)), 1);
  f.api.transition(SRO, f.ack(SRO), 'trial', 'in_progress');
  f.api.transition(SRO, f.ack(SRO), 'trial', 'review', HANDOFF);
  f.api.transition(LEAD, f.ack(LEAD), 'trial', 'in_progress');
  f.api.transition(SRO, f.ack(SRO), 'trial', 'review', HANDOFF);
  f.api.confirmDone(LEAD, f.ack(LEAD), 'trial');
  assert.equal(f.api.read(H).board.tasks[2].confirmedBy, LEAD);
  assert.equal(f.board.version, 8);
});

test('G13 disconnect preserves liveness but invalidates visibility through reconnect', () => {
  const f = fixture();
  const view = f.team()[H];
  f.board.connected = false;
  assert.deepEqual(f.api.heartbeat(H, 'trial'), { alive: true, visible: false });
  f.board.connected = true;
  assert.equal(f.api.heartbeat(H, 'trial').visible, false);
  denied(f, () => f.api.claimTask(H, view, 'trial'), /board view/);
});

test('G14 stale direct transition, renewal and lead confirmation never commit', () => {
  const f = fixture();
  f.api.claimTask(H, f.team()[H], 'trial');
  const view = f.ack(H);
  f.now = f.board.freshUntil;
  denied(f, () => f.api.renewLeases(H, view), /stale/);
  denied(f, () => f.api.transition(H, view, 'trial', 'in_progress'), /stale/);
  f.board.freshUntil = f.now + 60000;
  f.api.transition(H, f.ack(H), 'trial', 'in_progress');
  f.api.transition(H, f.ack(H), 'trial', 'review', HANDOFF);
  const leadView = f.ack(LEAD);
  f.now = f.board.freshUntil;
  denied(f, () => f.api.confirmDone(LEAD, leadView, 'trial'), /stale/);
});

test('G15 revision change while preparing a write discards the draft', () => {
  const f = fixture();
  f.api.claimTask(H, f.team()[H], 'trial');
  f.api.transition(H, f.ack(H), 'trial', 'in_progress');
  const view = f.ack(H);
  const handoff = { ...HANDOFF, get evidence() { f.board.version++; return 'fixture'; } };
  const before = structuredClone(f.board);
  assert.throws(() => f.api.transition(H, view, 'trial', 'review', handoff), /stale write/);
  assert.deepEqual(f.board, { ...before, version: before.version + 1 }); // publisher change only
  assert.equal(f.log.at(-1).result, 'denied');
});

test('G16 one session cannot represent two agents in the team ACK', () => {
  const f = fixture();
  f.ack(H);
  f.auth.get(SRO).sessionId = f.auth.get(H).sessionId;
  denied(f, () => f.api.read(SRO), /ambiguous session/);
});
