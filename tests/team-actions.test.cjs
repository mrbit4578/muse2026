'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { fixture, LEAD, H, SRO } = require('./team-control-fixture.cjs');

process.env.VERCEL = '1'; // use the exported request handler on an ephemeral port
process.env.DATA_DIR = path.join(os.tmpdir(), randomUUID());
const handler = require('../server.js');
const keys = {
  [LEAD]: process.env.MUSE_TEAM_MRBIT_TOKEN = randomUUID(),
  [H]: process.env.MUSE_TEAM_H_TOKEN = randomUUID(),
  [SRO]: process.env.MUSE_TEAM_SRO_TOKEN = randomUUID(),
};

async function setup(t, prepare = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-actions-'));
  const file = process.env.MUSE_TEAM_BOARD_PATH = path.join(dir, 'board.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const save = board => fs.writeFileSync(file, JSON.stringify(board));
  const { board } = fixture();
  board.freshUntil = Date.now() + 60000;
  prepare(board);
  save(board);
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function request(id, body, status = 200) {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/team/board', {
      method: body ? 'POST' : 'GET',
      headers: id ? { Authorization: 'Bearer ' + (keys[id] || 'unknown'), 'Content-Type': 'application/json' } : {},
      body: JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    assert.equal(data.ok, status === 200);
    return data;
  }
  async function view(id) {
    const { agentId, readId, version } = await request(id);
    assert.equal(agentId, id);
    return { agentId, readId, expectedRevision: version };
  }
  async function deny(id, body, status, reason) {
    const before = read();
    const data = await request(id, body, status);
    assert.match(data.error, reason);
    assert.deepEqual(read(), before);
  }
  async function ack(id) {
    const proof = await view(id);
    await request(id, { ...proof, action: 'ack', event: 'board_ack', taskIds: read().tasks.map(t => t.id) });
    return proof;
  }
  return { file, read, save, request, view, deny, ack };
}

test('Every screen action rejects stale data, identity substitution and revision conflicts', async t => {
  const f = await setup(t);
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const actions = [...html.matchAll(/<form data-action="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(actions.sort(), ['ack', 'block', 'brief', 'claim', 'confirmDone', 'createTask', 'decision', 'handoff',
    'heartbeat', 'issue', 'renewLeases', 'setScope', 'start', 'unblock', 'verdict']);
  const live = f.read();
  for (const action of actions) {
    const body = { ...await f.view(H), action };
    await f.deny(SRO, body, 403, /Identity/);
    await f.deny(H, { ...body, expectedRevision: 0 }, 409, /revision/);
    f.save({ ...live, freshUntil: Date.now() });
    await f.deny(H, body, 423, /locked/);
    f.save(live);
  }
});

test('Same-revision replacement and rotated credentials invalidate acknowledged writes', async t => {
  const f = await setup(t);
  const body = { ...await f.ack(LEAD), ...create };
  const changed = f.read();
  changed.tasks[2].title = 'Replaced';
  f.save(changed);
  await f.deny(LEAD, body, 409, /revision/);
  process.env.MUSE_TEAM_H_TOKEN = randomUUID();
  t.after(() => { process.env.MUSE_TEAM_H_TOKEN = keys[H]; });
  await f.deny(LEAD, body, 409, /current board/);
});

test('Screen sends locked agent and expectedRevision, surfaces 409 and stops retries', async () => {
  const vm = require('node:vm');
  const src = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
  const block = src.slice(src.indexOf('let teamToken'), src.indexOf('function initAuthModeToggles()'));
  const elements = new Map();
  function getElementById(id) {
    if (!elements.has(id)) elements.set(id, { dataset: {}, replaceChildren() {} });
    return elements.get(id);
  }
  const writes = [];
  const context = vm.createContext({
    document: { getElementById, addEventListener() {} },
    renderTeamBoardHtml: () => 'board',
    fetch: async (url, options) => {
      assert.equal(url, '/api/team/board');
      if (options.method !== 'POST') return { json: () => ({
        agentId: H, version: 7, readId: 'receipt', tasksByStatus: {}, blocked: false,
      }) };
      writes.push(JSON.parse(options.body));
      return { status: 409, ok: false, json: () => ({ error: 'conflict' }) };
    },
  });
  vm.runInContext(block, context);
  await context.loadTeamBoard();
  assert.equal(getElementById('teamActions').disabled, false);
  await context.loadTeamBoard('unblock', { taskId: 'trial', reason: 'fixed' });
  assert.deepEqual(writes, [{ action: 'unblock', taskId: 'trial', reason: 'fixed',
    agentId: H, expectedRevision: 7, readId: 'receipt' }]);
  assert.match(getElementById('teamFeedback').textContent, /Xung đột/);
  assert.equal(getElementById('teamActions').disabled, true);
});

const create = { action: 'createTask', taskId: 'T-010', title: 'Review tests', scope: ['./tests/'] };

test('Lead creates a scoped ready task, members and invalid scopes are denied', () => {
  const f = fixture();
  const add = (id, fields) => f.api.createTask(id, f.ack(id), create.taskId, fields);
  assert.throws(() => add(H, create), /team_lead/);
  for (const scope of [[], ['../bad'], ['lib', './Lib']]) {
    assert.throws(() => add(LEAD, { ...create, scope }), /scope/);
  }
  const task = add(LEAD, create);
  assert.equal(task.status, 'ready');
  assert.deepEqual(task.scope, ['tests']);
  assert.throws(() => add(LEAD, create), /duplicate/);
});

test('Stale, disconnected and sample sources lock writes after a live read', async t => {
  const f = await setup(t);
  const body = { ...await f.view(H), ...create };
  for (const bad of [{ freshUntil: Date.now() }, { connected: false }, { mode: 'sample' }, { sources: ['other'] }]) {
    const board = f.read();
    f.save({ ...board, ...bad });
    await f.deny(H, body, 423, /locked/);
    f.save(board);
  }
  await f.deny(H, body, 409, /current board/);
});

test('Wrong, unknown, missing and ambiguous identities cannot write', async t => {
  const f = await setup(t);
  const body = { ...await f.view(LEAD), ...create };
  await f.deny(H, body, 403, /Identity/);
  await f.deny('unknown', body, 403, /identity/);
  await f.deny(null, body, 401, /token/);
  await f.deny(LEAD, { ...body, role: 'team_lead' }, 400, /Unexpected/);
  process.env.MUSE_TEAM_H_TOKEN = keys[LEAD];
  t.after(() => { process.env.MUSE_TEAM_H_TOKEN = keys[H]; });
  await f.deny(LEAD, body, 403, /ambiguous/);
});

test('Missing, mistyped or mismatched expectedRevision and foreign receipts are rejected', async t => {
  const f = await setup(t);
  const body = { ...await f.view(LEAD), ...create };
  for (const expectedRevision of [undefined, '1', 2]) {
    await f.deny(LEAD, { ...body, expectedRevision }, 409, /revision/);
  }
  await f.deny(LEAD, { ...body, readId: (await f.view(H)).readId }, 409, /current board/);
  await f.deny(LEAD, body, 400, /ACK required/);
});

test('ACK rejects heartbeat, unseen IDs and incomplete Sro coverage', async t => {
  const f = await setup(t);
  const body = { ...await f.view(SRO), action: 'ack', event: 'board_ack', taskIds: ['T-003', 'T-005'] };
  await f.deny(SRO, { ...body, event: 'heartbeat' }, 400, /board ACK/);
  await f.deny(SRO, { ...body, taskIds: ['missing'] }, 400, /invalid board ACK/);
  await f.deny(SRO, { ...body, taskIds: ['T-003'] }, 400, /T-005/);
  await f.request(SRO, body);
  const state = await f.request(H);
  assert.deepEqual(state.agents.find(a => a.id === SRO).ack.taskIds, body.taskIds);
});

test('ACK enables lead task entry once, concurrent and replayed writes conflict', async t => {
  const f = await setup(t);
  await f.deny(H, { ...await f.ack(H), ...create }, 400, /team_lead/);
  const body = { ...await f.ack(LEAD), ...create };
  fs.writeFileSync(f.file + '.lock', 'publisher');
  await f.deny(LEAD, body, 409, /busy/);
  fs.unlinkSync(f.file + '.lock');
  const result = await f.request(LEAD, body);
  assert.equal(result.version, 2);
  assert.equal(f.read().tasks.at(-1).id, create.taskId);
  await f.deny(LEAD, body, 409, /revision/);
});

test('Heartbeat reports liveness without ACK, revision change or lease renewal', async t => {
  const f = await setup(t);
  const proof = await f.view(LEAD);
  const body = { ...proof, action: 'heartbeat' };
  const before = f.read();
  await f.deny(LEAD, { ...body, event: 'board_ack' }, 400, /Unexpected/);
  const beat = await f.request(LEAD, body);
  assert.equal(beat.result.alive, true);
  const state = await f.request(H);
  const member = state.agents.find(a => a.id === LEAD);
  assert.deepEqual(member.heartbeat, beat.result);
  assert.equal(member.ack.acked, false);
  assert.deepEqual(f.read(), before);
  await f.deny(LEAD, { ...proof, ...create }, 400, /ACK required/);
});

test('Scope is lead-only before claim, three ACKs enable claim, only live owners renew', async t => {
  const f = await setup(t);
  const scope = { action: 'setScope', taskId: 'trial', scope: ['src/'] };
  await f.deny(H, { ...await f.ack(H), ...scope }, 400, /team_lead/);
  await f.request(LEAD, { ...await f.ack(LEAD), ...scope });
  assert.deepEqual(f.read().tasks[2].scope, ['src']);
  const claim = { ...await f.ack(H), action: 'claim', taskId: 'trial' };
  await f.ack(LEAD);
  await f.request(SRO, { ...await f.view(SRO), action: 'heartbeat' });
  await f.deny(H, claim, 400, /muse.sro: board ACK/);
  await f.ack(SRO);
  await f.request(H, claim);
  const task = f.read().tasks[2];
  assert.equal(task.status, 'claimed');
  assert.equal(task.owner, H);
  await f.deny(SRO, { ...await f.ack(SRO), action: 'renewLeases' }, 400, /No live/);
  const lead = await f.ack(LEAD);
  await f.deny(LEAD, { ...lead, ...scope }, 400, /locked/);
  await f.deny(LEAD, { ...lead, ...scope, taskId: 'T-003', scope: ['SRC/file'] }, 400, /overlaps/);
  await f.request(H, { ...await f.ack(H), action: 'renewLeases' });
  assert.ok(Date.parse(f.read().tasks[2].leaseUntil) > Date.parse(task.leaseUntil));
});

test('Expired lease cannot be renewed and overlapping scope cannot be claimed', async t => {
  const f = await setup(t, board => {
    Object.assign(board.tasks[0], { status: 'claimed', owner: H, leaseUntil: new Date(0).toISOString() });
    Object.assign(board.tasks[1], { status: 'claimed', owner: SRO, leaseUntil: new Date(Date.now() + 60000).toISOString() });
    board.tasks[2].scope = ['T-005/file'];
  });
  const view = await f.ack(H);
  await f.deny(H, { ...view, action: 'renewLeases' }, 400, /No live/);
  await f.ack(LEAD);
  await f.ack(SRO);
  await f.deny(H, { ...view, action: 'claim', taskId: 'trial' }, 400, /overlaps/);
});

test('Unblock rejects missing reason, non-owner, bypass and non-blocked state', async t => {
  const f = await setup(t, board => Object.assign(board.tasks[2], { status: 'blocked', owner: H }));
  const action = { action: 'unblock', taskId: 'trial', reason: 'resolved' };
  await f.deny(SRO, { ...await f.ack(SRO), ...action }, 400, /owned by/);
  const proof = await f.ack(LEAD);
  for (const reason of [undefined, '   ', {}, true]) {
    await f.deny(LEAD, { ...proof, ...action, reason }, 400, /unblock reason/);
  }
  await f.deny(LEAD, { ...proof, ...action, taskId: 'T-003' }, 400, /not blocked/);
  await f.deny(LEAD, { ...proof, action: 'transition', status: 'ready', taskId: 'trial' }, 400, /Unknown action/);
});

test('Lead and owner unblock atomically with durable actor, time, reason and task', async t => {
  for (const actor of [LEAD, H]) {
    const f = await setup(t, board => Object.assign(board.tasks[2], {
      status: 'claimed', owner: H, leaseUntil: new Date(Date.now() + 60000).toISOString(),
    }));
    await f.request(H, { ...await f.ack(H), taskId: 'trial', action: 'block' });
    const proof = await f.ack(actor);
    const body = { ...proof, action: 'unblock', taskId: 'trial', reason: '  approved  ' };
    await f.request(actor, body);
    const task = f.read().tasks[2];
    assert.equal(task.status, 'ready');
    assert.equal(task.owner, null);
    assert.equal(task.leaseUntil, null);
    const entry = task.history.at(-1);
    assert.ok(Number.isFinite(Date.parse(entry.at)));
    assert.deepEqual(entry, { event: 'unblock', by: actor, at: entry.at, reason: 'approved',
      taskId: 'trial', previousOwner: H, from: 'blocked', to: 'ready' });
    assert.deepEqual((await f.request(actor)).tasksByStatus.ready.at(-1).unblocks, [entry]);
    await f.deny(actor, body, 409, /revision/);
  }
});

const brief = { action: 'brief', goal: 'Fix lock', outOfScope: 'UI', acceptance: 'tests pass',
  evidence: 'TAP', blockerRoute: LEAD, stoppingRule: 'one round' };
const verdict = { action: 'verdict', part: 'lock', verdict: 'BLOCK', evidence: 'failing test' };
const issue = { action: 'issue', issueId: 'I-1', severity: 'P1', evidence: 'trace', status: 'open', owner: H };
const decision = { action: 'decision', decision: 'deny', source: 'protocol', impact: 'older clients' };

test('Brief, handoff, issue and decision ledgers and independent verdict survive reload', async t => {
  const f = await setup(t);
  const taskId = 'trial';
  async function send(id, data) {
    return f.request(id, { ...await f.ack(id), taskId, ...data });
  }
  await send(LEAD, brief);
  await f.ack(LEAD);
  await f.ack(SRO);
  await send(H, { action: 'claim' });
  await send(H, { action: 'start' });
  await send(H, { action: 'handoff', summary: 'fix', evidence: 'TAP', nextStep: 'check' });
  await send(SRO, issue);
  await send(SRO, decision);
  await send(SRO, verdict);
  const task = (await f.request(LEAD)).tasksByStatus.review[0];
  assert.deepEqual(task.entries.map(e => e.event), ['brief', 'issue', 'decision', 'verdict']);
  assert.equal(task.handoff.by, H);
  assert.equal(task.entries.at(-1).by, SRO);
  assert.equal(task.entries.at(-1).verdict, 'BLOCK');
  assert.equal(f.read().tasks[2].status, 'review');
  await f.deny(LEAD, { ...await f.ack(LEAD), taskId, ...verdict }, 400, /duplicate verdict/);
  await f.deny(LEAD, { ...await f.ack(LEAD), taskId, action: 'confirmDone' }, 400, /blocked by review/);
});

test('Lead confirmation rejects old approval, missing evidence and member confirmation', async t => {
  const f = await setup(t, board => Object.assign(board.tasks[2], {
    status: 'review', owner: H, leaseUntil: new Date().toISOString(),
    handoff: { summary: 'fix', evidence: 'tests', nextStep: 'review' },
    history: [
      { event: 'verdict', by: SRO, verdict: 'MERGE', evidence: 'old' },
      { event: 'review', by: H },
      { event: 'verdict', by: SRO, verdict: 'MERGE', evidence: ' ' },
    ],
  }));
  const confirm = { taskId: 'trial', action: 'confirmDone' };
  await f.deny(LEAD, { ...await f.ack(LEAD), ...confirm }, 400, /approval/);
  await f.request(SRO, { ...await f.ack(SRO), taskId: 'trial', ...verdict, verdict: 'MERGE', evidence: 'tests passed' });
  await f.deny(SRO, { ...await f.ack(SRO), ...confirm }, 400, /team_lead/);
  await f.request(LEAD, { ...await f.ack(LEAD), ...confirm });
  assert.equal(f.read().tasks[2].status, 'done');
  assert.equal(f.read().tasks[2].confirmedBy, LEAD);
});

test('Brief and handoff reject unauthorized authors, wrong states and missing evidence', async t => {
  const f = await setup(t);
  const taskId = 'trial';
  const member = { ...await f.ack(H), taskId };
  await f.deny(H, { ...member, ...brief }, 400, /team_lead/);
  await f.deny(H, { ...member, ...verdict }, 400, /must be in review/);
  await f.deny(H, { ...member, action: 'start' }, 400, /no owner/);
  await f.deny(LEAD, { ...await f.ack(LEAD), taskId, ...brief, evidence: '' }, 400, /evidence/);
  await f.ack(SRO);
  await f.request(H, { ...member, action: 'claim' });
  await f.deny(LEAD, { ...await f.ack(LEAD), taskId, ...brief }, 400, /locked/);
  await f.request(H, { ...await f.ack(H), taskId, action: 'start' });
  const handoff = { action: 'handoff', taskId, summary: 'fix', evidence: 'test', nextStep: 'review' };
  await f.deny(SRO, { ...await f.ack(SRO), ...handoff }, 400, /owned by/);
  await f.deny(H, { ...await f.ack(H), ...handoff, evidence: ' ' }, 400, /evidence/);
});

test('Self-review, invalid verdicts and incomplete ledger entries fail closed', async t => {
  const f = await setup(t, board => Object.assign(board.tasks[2], {
    status: 'review', owner: H, leaseUntil: new Date().toISOString(),
    handoff: { summary: 'fix', evidence: 'tests', nextStep: 'review' },
  }));
  const taskId = 'trial';
  const author = await f.ack(H);
  for (const entry of [verdict, issue, decision]) {
    await f.deny(H, { ...author, taskId, ...entry }, 400, /self-review/);
  }
  const reviewer = await f.ack(SRO);
  for (const entry of [{ ...verdict, verdict: 'PASS' }, { ...verdict, evidence: '' },
    { ...issue, owner: 'unknown' }, { ...issue, severity: 'P4' }, { ...decision, source: '' }]) {
    await f.deny(SRO, { ...reviewer, taskId, ...entry }, 400, /invalid|required/);
  }
});
