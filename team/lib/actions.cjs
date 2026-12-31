'use strict';
const fs = require('node:fs');
const { createHash, randomUUID, timingSafeEqual } = require('node:crypto');
const { createBoardControl, validateBoard } = require('./board.cjs');

function reject(status, message) {
  throw Object.assign(new Error(message), { status });
}

function credentials(extraHashes = {}) {
  const entries = [
    ['muse.mrbit', process.env.MUSE_TEAM_MRBIT_TOKEN_HASH, process.env.MUSE_TEAM_MRBIT_TOKEN],
    ['muse.h', process.env.MUSE_TEAM_H_TOKEN_HASH, process.env.MUSE_TEAM_H_TOKEN],
    ['muse.sro', process.env.MUSE_TEAM_SRO_TOKEN_HASH, process.env.MUSE_TEAM_SRO_TOKEN],
  ];
  for (const [id, hash] of Object.entries(extraHashes || {})) {
    if (!entries.some(([eId]) => eId === id)) entries.push([id, hash, null]);
  }
  return new Map(entries.map(([id, hash, plain]) => {
    const h = extraHashes?.[id] || hash;
    if (h && /^[a-f0-9]{64}$/i.test(h.trim())) return [id, `sha256:${h.trim().toLowerCase()}`];
    if (plain && !/\s/.test(plain)) return [id, `plain:${plain}`];
    return [id, null];
  }).filter(([, v]) => v));
}

function identify(req, keys) {
  const token = /^Bearer\s+(\S+)\s*$/i.exec(String(req.headers.authorization || '').trim())?.[1];
  if (!token) reject(401, 'Team bearer token required');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const matches = [...keys].filter(([, value]) => {
    const candidate = value.startsWith('sha256:') ? tokenHash : token;
    const expected = value.replace(/^(sha256:|plain:)/, '');
    return Buffer.byteLength(expected) === Buffer.byteLength(candidate)
      && timingSafeEqual(Buffer.from(expected), Buffer.from(candidate));
  });
  if (matches.length !== 1) reject(403, 'Unknown or ambiguous team identity');
  return matches[0][0];
}

function apply(api, id, view, body) {
  const { action, taskId } = body;
  const fields = {
    createTask: ['taskId', 'title', 'scope'],
    ack: ['event', 'taskIds'],
    heartbeat: [],
    claim: ['taskId'],
    renewLeases: [],
    setScope: ['taskId', 'scope'],
    unblock: ['taskId', 'reason'],
    block: ['taskId'],
    start: ['taskId'],
    confirmDone: ['taskId'],
    handoff: ['taskId', 'summary', 'evidence', 'nextStep'],
    brief: ['taskId', 'goal', 'outOfScope', 'acceptance', 'evidence', 'blockerRoute', 'stoppingRule'],
    verdict: ['taskId', 'part', 'verdict', 'evidence'],
    issue: ['taskId', 'issueId', 'severity', 'status', 'owner', 'evidence'],
    decision: ['taskId', 'decision', 'source', 'impact'],
  };
  if (typeof action !== 'string' || !Object.hasOwn(fields, action)) reject(400, 'Unknown action');
  const allowed = ['action', 'agentId', 'expectedRevision', 'readId', ...fields[action]];
  if (Object.keys(body).some(key => !allowed.includes(key))) reject(400, 'Unexpected action field');
  switch (action) {
    case 'brief':
    case 'verdict':
    case 'issue':
    case 'decision':
      return api.entry(id, view, taskId, action, body);
    case 'start':
      return api.transition(id, view, taskId, 'in_progress');
    case 'confirmDone':
      return api.confirmDone(id, view, taskId);
    case 'handoff': {
      const { summary, evidence, nextStep } = body;
      if (![summary, evidence, nextStep].every(value => typeof value === 'string')) reject(400, 'Invalid handoff');
      return api.transition(id, view, taskId, 'review', { summary, evidence, nextStep });
    }
    case 'block':
      return api.transition(id, view, taskId, 'blocked');
    case 'unblock':
      return api.unblock(id, view, taskId, body.reason);
    case 'claim':
      return api.claimTask(id, view, taskId);
    case 'renewLeases': {
      const renewed = api.renewLeases(id, view);
      if (!renewed) reject(400, 'No live owned lease to renew');
      return renewed;
    }
    case 'setScope':
      return api.setScope(id, view, taskId, body.scope);
    case 'heartbeat':
      return api.heartbeat(id, null, view);
    case 'ack':
      return api.ackBoard(id, { ...view, event: body.event, taskIds: body.taskIds });
    case 'createTask':
      return api.createTask(id, view, taskId, { title: body.title, scope: body.scope });
    default:
      reject(400, 'Unknown action');
  }
}

// One synchronous controller per publisher file. Receipts stay in this
// process. A restart loses proofs, never a committed task or its history.
function createTeamGate() {
  let current;
  function bind(file, board, keys) {
    const sessions = new Map([...keys.keys()].map(agentId => [agentId, { agentId, sessionId: randomUUID() }]));
    const audit = [];
    const api = createBoardControl({
      authority: board, authenticate: id => sessions.get(id), audit, requireApproval: true,
    });
    current = { file, board, keys, api, audit, views: new Map(), heartbeats: new Map() };
  }

  function handle(req, file, raw, board, state) {
    const keys = credentials();
    const write = req.method === 'POST';
    if (current && (file !== current.file || keys.size !== current.keys.size ||
        [...keys].some(([agent, token]) => current.keys.get(agent) !== token))) current = null;
    if (state.blocked) {
      current = null;
      if (write) reject(423, 'Board locked: stale, invalid or unavailable source');
      return state;
    }
    const id = write || req.headers.authorization ? identify(req, keys) : null;
    if (!current) bind(file, board, keys);
    const { api, views, audit, heartbeats } = current;
    if (board.version !== current.board.version) views.clear();
    for (const key of Object.keys(current.board)) {
      if (!Object.hasOwn(board, key)) delete current.board[key];
    }
    Object.assign(current.board, board);
    if (!write) {
      // Stored ACK fields are display metadata only. On a live read show
      // just authenticated receipts from this controller.
      const { view, acks } = id ? api.read(id) : { acks: {} };
      if (id) views.set(id, view);
      for (const agent of state.agents) {
        agent.ack = acks[agent.id] || { acked: false, taskIds: [] };
        const beat = heartbeats.get(agent.id);
        if (beat && beat.until > Date.now()) agent.heartbeat = beat.result;
      }
      const tasks = new Map(board.tasks.map(task => [task.id, task]));
      for (const task of Object.values(state.tasksByStatus).flat()) {
        task.ackCoverage = state.agents.filter(a => a.ack.taskIds.includes(task.id)).map(a => a.id);
        if (!id) continue;
        const source = tasks.get(task.id);
        const history = source.history || [];
        task.unblocks = history.filter(e => e.event === 'unblock');
        task.entries = history.filter(e => ['brief', 'verdict', 'issue', 'decision'].includes(e.event));
        if (source.status === 'review') task.handoff = source.handoff;
      }
      return id ? { ...state, agentId: id, readId: view.readId } : state;
    }
    const body = req.body;
    if (body?.agentId !== id) reject(403, 'Identity does not match locked session');
    if (body.expectedRevision !== board.version) reject(409, 'Board revision conflict');
    const view = views.get(id);
    if (!view || view.readId !== body.readId) reject(409, 'Read the current board first');

    // Exclusive staging file serializes cooperating writers. Compare the
    // original bytes again before atomically publishing the complete draft.
    const stage = file + '.lock';
    let fd;
    let published = false;
    try {
      fd = fs.openSync(stage, 'wx', 0o600);
      if (fs.readFileSync(file, 'utf8') !== raw) reject(409, 'Board revision conflict');
      const result = apply(api, id, view, body);
      if (body.action === 'heartbeat') heartbeats.set(id, { result, until: board.freshUntil });
      const next = current.board;
      if (next.version !== body.expectedRevision) {
        fs.writeFileSync(fd, JSON.stringify(next, null, 2) + '\n');
        if (fs.readFileSync(file, 'utf8') !== raw) reject(409, 'Board revision conflict');
        const errors = validateBoard(next);
        if (errors.length) reject(423, errors.join(', '));
        fs.renameSync(stage, file);
        published = true;
        views.clear();
      }
      return { ok: true, version: next.version, result };
    } catch (error) {
      if (current.board.version !== body.expectedRevision) current = null;
      if (error.code === 'EEXIST') reject(409, 'Board busy, reload before retrying');
      throw error;
    } finally {
      audit.length = 0;
      if (fd !== undefined) {
        fs.closeSync(fd);
        if (!published) fs.unlinkSync(stage);
      }
    }
  }
  return { handle, reset() { current = null; } };
}

module.exports = { createTeamGate, credentials, identify };
