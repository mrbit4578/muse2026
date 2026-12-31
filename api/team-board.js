'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { validateBoard, leaseExpired, canonicalScopeEntry, scopeOverlap } = require('../team/lib/board.cjs');
const { createTeamGate, credentials, identify } = require('../team/lib/actions.cjs');
const { createGitHubBoardStore } = require('../team/lib/github-board-store.cjs');
const { createBlobBoardStore } = require('../team/lib/blob-board-store.cjs');
const gate = createTeamGate();

const CANONICAL_SOURCE = 'team/board.json';
const STATUS_ORDER = ['backlog', 'ready', 'claimed', 'in_progress', 'review', 'done', 'blocked'];

function normalizeIdentity(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim().toLowerCase();
  if (!id) return null;
  return id === 'mese.mrbit' ? 'muse.mrbit' : id;
}

function evaluateSource(board) {
  const hasLegacySource = Object.prototype.hasOwnProperty.call(board, 'source');
  const sources = Array.isArray(board.sources) ? board.sources : null;
  if (hasLegacySource || !sources || sources.length !== 1 || sources[0] !== CANONICAL_SOURCE) {
    return {
      ok: false,
      label: sources ? sources.join(', ') : (board.source || 'missing'),
      reason: `Nguồn bảng không hợp lệ (chỉ chấp nhận duy nhất ${CANONICAL_SOURCE})`,
    };
  }
  return { ok: true, label: CANONICAL_SOURCE, reason: null };
}

function loadTeamBoardState(options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const boardPath = options.boardPath
    || process.env.MUSE_TEAM_BOARD_PATH
    || path.join(__dirname, '..', 'team', 'board.json');

  if (!fs.existsSync(boardPath)) {
    return {
      ok: false,
      blocked: true,
      missing: true,
      error: `Không tìm thấy bảng điều phối tại ${CANONICAL_SOURCE}`,
      blockReasons: [`Thiếu tệp nguồn ${CANONICAL_SOURCE}`],
      source: { ok: false, label: 'missing' },
      agents: [],
      tasksByStatus: {},
    };
  }

  let board, raw;
  try {
    raw = fs.readFileSync(boardPath, 'utf8');
    board = JSON.parse(raw);
    if (!board || typeof board !== 'object' || Array.isArray(board)) throw new Error();
  } catch (err) {
    return {
      ok: false,
      blocked: true,
      missing: false,
      error: 'Lỗi đọc JSON bảng điều phối',
      blockReasons: ['Dữ liệu bảng không phải JSON hợp lệ'],
      source: { ok: false, label: 'invalid' },
      agents: [],
      tasksByStatus: {},
    };
  }

  const source = evaluateSource(board);
  const version = Number.isSafeInteger(board.version) ? board.version : (board.revision ?? null);
  const freshUntil = Number.isFinite(board.freshUntil) ? board.freshUntil : null;
  const updatedAt = typeof board.updatedAt === 'string' ? board.updatedAt : null;

  const blockReasons = [];
  if (!source.ok) blockReasons.push(source.reason);
  const stale = !freshUntil || freshUntil <= now || Boolean(board.stale) || Boolean(board.sample) || board.connected === false;
  if (stale) blockReasons.push('Dữ liệu bảng đã cũ (stale) hoặc mất kết nối — khóa mọi thao tác ghi');

  const validationErrors = Array.isArray(board.agents) && Array.isArray(board.tasks)
    ? validateBoard(board, now)
    : ['board must have agents[] and tasks[]'];
  if (validationErrors.length) blockReasons.push(...validationErrors);

  const ackMap = board.acks && typeof board.acks === 'object' ? board.acks : {};
  const hbMap = board.heartbeats && typeof board.heartbeats === 'object' ? board.heartbeats : {};

  const agentMap = new Map();
  for (const raw of (Array.isArray(board.agents) ? board.agents : [])) {
    const id = normalizeIdentity(raw?.id);
    if (!id) continue;
    const rawAck = raw.boardAck || ackMap[id] || null;
    const acked = Boolean(rawAck && rawAck.event === 'board_ack' && version !== null && rawAck.version === version);
    const ackTaskIds = Array.isArray(rawAck?.taskIds) ? rawAck.taskIds : [];

    const lastHb = hbMap[id] || null;
    const hasLiveLease = (Array.isArray(board.tasks) ? board.tasks : []).some(
      (t) => t && normalizeIdentity(t.owner) === id && !leaseExpired(t, now) && ['claimed', 'in_progress', 'blocked'].includes(t.status)
    );
    const alive = Boolean(lastHb) || hasLiveLease;

    if (!agentMap.has(id)) {
      agentMap.set(id, {
        id,
        role: raw.role || 'member',
        ack: { acked, version: rawAck?.version ?? null, taskIds: ackTaskIds },
        heartbeat: { alive, lastAt: lastHb },
      });
    }
  }

  const agents = Array.from(agentMap.values());
  const tasksByStatus = {};
  for (const s of STATUS_ORDER) tasksByStatus[s] = [];

  for (const t of (Array.isArray(board.tasks) ? board.tasks : [])) {
    if (!t || typeof t !== 'object') continue;
    const status = STATUS_ORDER.includes(t.status) ? t.status : 'backlog';
    const ackCoverage = agents
      .filter((a) => a.ack.acked && a.ack.taskIds.includes(t.id))
      .map((a) => a.id);
    tasksByStatus[status].push({
      id: t.id || '(no-id)',
      title: t.title || '',
      status,
      owner: normalizeIdentity(t.owner),
      leaseUntil: t.leaseUntil || null,
      leaseExpired: leaseExpired(t, now),
      scope: Array.isArray(t.scope) ? t.scope : [],
      ackCoverage,
    });
  }

  const state = {
    ok: true,
    blocked: blockReasons.length > 0,
    stale,
    source,
    version,
    freshUntil,
    updatedAt,
    blockReasons,
    agents,
    tasksByStatus,
  };
  if (!options.req) return state;
  return gate.handle(options.req, boardPath, raw, board, state);
}

module.exports = async function teamBoardHandler(req, res, options = {}) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (!['GET', 'POST'].includes(req.method)) {
    res.statusCode = 405;
    return res.end(JSON.stringify({ ok: false, error: 'GET or POST required' }));
  }
  const store = options.blobStore
    || options.githubStore
    || (process.env.BLOB_READ_WRITE_TOKEN ? createBlobBoardStore() : null)
    || (process.env.TEAM_BOARD_GITHUB_TOKEN ? createGitHubBoardStore() : null);
  if (req.method === 'POST' && !store && !options.boardPath && !process.env.MUSE_TEAM_BOARD_PATH) {
    res.statusCode = 503;
    return res.end(JSON.stringify({ ok: false, code: 'DURABLE_STORAGE_NOT_CONFIGURED', error: 'TEAM_BOARD_GITHUB_TOKEN is not configured' }));
  }
  try {
    if (store) {
      const { board, sha } = await store.load();
      if (req.method === 'GET') {
        res.statusCode = 200;
        return res.end(JSON.stringify({ ok: true, board, storageSha: sha, blocked: false }));
      }
      const extraHashes = typeof store.loadHashes === 'function' ? await store.loadHashes() : {};
      const actor = identify(req, credentials(extraHashes));
      const body = req.body || {};
      if (body.expectedRevision === undefined || body.expectedRevision === null || !Number.isSafeInteger(Number(body.expectedRevision))) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ ok: false, error: 'expectedRevision (integer) is required' }));
      }
      if (Number(body.expectedRevision) !== board.version) {
        res.statusCode = 409;
        return res.end(JSON.stringify({ ok: false, error: `Revision mismatch: expected ${body.expectedRevision}, current is ${board.version}` }));
      }
      const now = Date.now();
      const errs = validateBoard(board, now);
      if (errs.length) {
        res.statusCode = 422;
        return res.end(JSON.stringify({ ok: false, error: errs.join('; ') }));
      }
      const next = structuredClone(board);
      const agent = (next.agents || []).find((a) => normalizeIdentity(a.id) === actor);
      if (!agent) {
        res.statusCode = 403;
        return res.end(JSON.stringify({ ok: false, error: `unknown agent: ${actor}` }));
      }
      if (body.action === 'ack') {
        const taskIds = Array.isArray(body.taskIds) ? [...new Set(body.taskIds.map(String))] : [];
        if (!taskIds.length) throw Object.assign(new Error('ACK requires non-empty taskIds'), { status: 400 });
        agent.boardAck = { event: 'board_ack', version: next.version, taskIds, ackedAt: new Date(now).toISOString() };
      } else if (body.action === 'heartbeat') {
        if (!next.heartbeats || typeof next.heartbeats !== 'object') next.heartbeats = {};
        next.heartbeats[actor] = new Date(now).toISOString();
      } else if (body.action === 'claim') {
        const task = (next.tasks || []).find((t) => t && t.id === body.taskId);
        if (!task) throw Object.assign(new Error(`unknown task: ${body.taskId}`), { status: 404 });
        if (!agent.boardAck || agent.boardAck.event !== 'board_ack' || !Array.isArray(agent.boardAck.taskIds) || !agent.boardAck.taskIds.includes(task.id)) {
          throw Object.assign(new Error(`${actor}: board ACK covering ${task.id} required`), { status: 422 });
        }
        if (!next.heartbeats || !next.heartbeats[actor]) {
          throw Object.assign(new Error(`${actor}: live heartbeat required before claim`), { status: 422 });
        }
        if (task.status !== 'ready' && !(leaseExpired(task, now) && ['claimed', 'in_progress'].includes(task.status))) {
          throw Object.assign(new Error(`task ${task.id} in status ${task.status} cannot be claimed`), { status: 422 });
        }
        const scope = Array.isArray(body.scope) && body.scope.length ? body.scope : task.scope;
        if (!Array.isArray(scope) || !scope.length || scope.some((s) => !canonicalScopeEntry(s))) {
          throw Object.assign(new Error('claim requires valid non-empty scope'), { status: 422 });
        }
        const clash = (next.tasks || []).find((t) => t && t.id !== task.id && ['claimed', 'in_progress', 'review'].includes(t.status)
          && t.owner && normalizeIdentity(t.owner) !== actor && !leaseExpired(t, now) && scopeOverlap(t.scope, scope));
        if (clash) throw Object.assign(new Error(`scope overlaps active task ${clash.id}`), { status: 422 });
        const mins = Number.isFinite(body.leaseMinutes) && body.leaseMinutes > 0 ? body.leaseMinutes : 120;
        task.owner = actor;
        task.status = 'claimed';
        task.scope = scope.map(canonicalScopeEntry);
        task.leaseUntil = new Date(now + mins * 60000).toISOString();
      } else if (body.action === 'transition') {
        const task = (next.tasks || []).find((t) => t && t.id === body.taskId);
        if (!task) throw Object.assign(new Error(`unknown task: ${body.taskId}`), { status: 404 });
        if (normalizeIdentity(task.owner) !== actor && agent.role !== 'team_lead') {
          throw Object.assign(new Error(`task ${task.id} owned by ${task.owner}, not ${actor}`), { status: 403 });
        }
        if (!['in_progress', 'review', 'blocked', 'ready'].includes(body.status)) {
          throw Object.assign(new Error(`invalid transition status: ${body.status}`), { status: 422 });
        }
        if (body.status === 'review' && (!body.handoff || !String(body.handoff.summary || '').trim() || !String(body.handoff.evidence || '').trim())) {
          throw Object.assign(new Error('review requires handoff.summary and handoff.evidence'), { status: 422 });
        }
        if (body.handoff) task.handoff = { ...body.handoff, by: actor, at: new Date(now).toISOString() };
        task.status = body.status;
        if (body.status === 'ready') { task.owner = null; task.leaseUntil = null; }
      } else if (body.action === 'verdict') {
        const task = (next.tasks || []).find((t) => t && t.id === body.taskId);
        if (!task) throw Object.assign(new Error(`unknown task: ${body.taskId}`), { status: 404 });
        if (task.status !== 'review') throw Object.assign(new Error(`task ${task.id} must be in review`), { status: 422 });
        if (normalizeIdentity(task.owner) === actor) throw Object.assign(new Error(`self-review blocked: ${actor}`), { status: 422 });
        if (!['approve', 'request_changes', 'block'].includes(body.verdict) || !String(body.evidence || '').trim()) {
          throw Object.assign(new Error('verdict and non-empty evidence required'), { status: 422 });
        }
        if (!Array.isArray(task.verdicts)) task.verdicts = [];
        task.verdicts.push({ at: new Date(now).toISOString(), by: actor, verdict: body.verdict, evidence: String(body.evidence).trim() });
      } else if (body.action === 'confirm_done') {
        const task = (next.tasks || []).find((t) => t && t.id === body.taskId);
        if (!task) throw Object.assign(new Error(`unknown task: ${body.taskId}`), { status: 404 });
        if (agent.role !== 'team_lead') throw Object.assign(new Error('only team_lead can confirm_done'), { status: 403 });
        if (normalizeIdentity(task.owner) === actor) throw Object.assign(new Error('lead cannot self-confirm own task'), { status: 422 });
        if (task.status !== 'review') throw Object.assign(new Error(`task ${task.id} must be in review`), { status: 422 });
        const verdicts = Array.isArray(task.verdicts) ? task.verdicts : [];
        if (!verdicts.some((v) => v && v.verdict === 'approve' && String(v.evidence || '').trim() && normalizeIdentity(v.by) !== normalizeIdentity(task.owner))
          || verdicts.some((v) => v && (v.verdict === 'block' || v.verdict === 'request_changes'))) {
          throw Object.assign(new Error('confirm_done requires non-owner approve verdict with evidence and no unresolved block'), { status: 422 });
        }
        task.status = 'done';
        task.confirmedBy = actor;
        task.confirmedAt = new Date(now).toISOString();
        task.leaseUntil = null;
      } else if (body.action === 'create_member_key') {
        if (agent.role !== 'team_lead') throw Object.assign(new Error('only team_lead can create_member_key'), { status: 403 });
        const memberId = String(body.memberId || '').trim().toLowerCase();
        if (!/^muse\.[a-z0-9-]+$/.test(memberId) || memberId === 'muse.mrbit') {
          throw Object.assign(new Error('invalid memberId: must match muse.<slug>'), { status: 400 });
        }
        const role = body.role === 'reviewer' ? 'reviewer' : (body.role === 'member' ? 'member' : null);
        if (!role) throw Object.assign(new Error('role must be member or reviewer'), { status: 400 });
        const token = crypto.randomBytes(24).toString('hex');
        const hash = crypto.createHash('sha256').update(token).digest('hex');
        if (typeof store.saveHashes === 'function') {
          await store.saveHashes({ ...extraHashes, [memberId]: hash });
        }
        const existing = (next.agents || []).find((a) => normalizeIdentity(a.id) === memberId);
        if (existing) {
          existing.role = role;
          if (body.displayName) existing.displayName = String(body.displayName).trim();
        } else {
          if (!Array.isArray(next.agents)) next.agents = [];
          next.agents.push({ id: memberId, role, ...(body.displayName ? { displayName: String(body.displayName).trim() } : {}) });
        }
        if (!Array.isArray(next.ledger)) next.ledger = [];
        next.ledger.push({ seq: next.ledger.length + 1, revision: next.version, at: new Date(now).toISOString(), actor, action: 'member_key_created', taskId: memberId });
        next.freshUntil = now + 24 * 3600 * 1000;
        next.version = (next.version || 1) + 1;
        const saved = await store.save(next, sha, { action: 'member_key_created', taskId: memberId, actor });
        res.statusCode = 200;
        return res.end(JSON.stringify({ ok: true, memberId, token, version: next.version, storageSha: saved.sha }));
      } else {
        throw Object.assign(new Error(`unsupported action: ${body.action}`), { status: 400 });
      }
      if (!Array.isArray(next.ledger)) next.ledger = [];
      next.ledger.push({ seq: next.ledger.length + 1, revision: next.version, at: new Date(now).toISOString(), actor, action: body.action, taskId: body.taskId || null });
      next.freshUntil = now + 24 * 3600 * 1000;
      next.version = (next.version || 1) + 1;
      const saved = await store.save(next, sha, { action: body.action, taskId: body.taskId, actor });
      res.statusCode = 200;
      return res.end(JSON.stringify({ ok: true, actor, version: next.version, storageSha: saved.sha }));
    }
    const state = loadTeamBoardState({ req, ...options });
    if (!state.ok) gate.reset();
    res.statusCode = state.missing ? 404 : (state.ok ? 200 : 500);
    res.end(JSON.stringify(state));
  } catch (err) {
    const storage = Boolean(err.code && !err.status);
    const conflict = /board revision mismatch|stale board view|stale write/.test(err.message);
    res.statusCode = err.status || (storage ? 503 : conflict ? 409 : 400);
    res.end(JSON.stringify({ ok: false, code: err.code, error: storage ? 'Board storage unavailable' : err.message }));
  }
};

module.exports.loadTeamBoardState = loadTeamBoardState;
module.exports.normalizeIdentity = normalizeIdentity;
