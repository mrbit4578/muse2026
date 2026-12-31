'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {
  canonicalScopeEntry, scopeOverlap, leaseExpired,
  createTaskBrief, submitVerdict, unblockTask, appendLedger,
} = require('../team/lib/board.cjs');

const TEAM = ['muse.mrbit', 'muse.h', 'muse.sro'];

function canonicalId(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim().toLowerCase();
  if (id === 'mese.mrbit') return 'muse.mrbit';
  return TEAM.includes(id) ? id : null;
}

function defaultLoadBoard(boardPath) {
  return JSON.parse(fs.readFileSync(boardPath, 'utf8'));
}

function defaultSaveBoard(boardPath, board) {
  const tmp = `${boardPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(board, null, 2), 'utf8');
  fs.renameSync(tmp, boardPath);
}

/**
 * NOTE: actorId is currently client-supplied (client-side identity lock is UX only).
 * Real server-side authentication of identity is a remaining blocker.
 */
function checkWritable(board, now) {
  if (!board || !Array.isArray(board.agents) || !Array.isArray(board.tasks)) {
    throw new Error('board must have agents[] and tasks[]');
  }
  if (!Array.isArray(board.sources) || board.sources.length !== 1 || board.sources[0] !== 'team/board.json' || Object.hasOwn(board, 'source')) {
    throw new Error('exactly one board source required: team/board.json');
  }
  if (board.mode !== 'live' || board.connected !== true || !Number.isFinite(board.freshUntil) || board.freshUntil <= now || board.stale || board.sample) {
    throw new Error('stale or unavailable board: writes locked');
  }
}

function handleBoardAction(body, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const boardPath = options.boardPath
    || process.env.MUSE_TEAM_BOARD_PATH
    || path.join(__dirname, '..', 'team', 'board.json');
  const loadBoard = options.loadBoard || (() => defaultLoadBoard(boardPath));
  const saveBoard = options.saveBoard || ((b) => defaultSaveBoard(boardPath, b));

  const { action, actorId, expectedRevision } = body || {};
  if (!action || !actorId) {
    return { status: 400, body: { ok: false, error: 'action and actorId are required' } };
  }

  let board;
  try {
    board = loadBoard();
  } catch (err) {
    return { status: 404, body: { ok: false, error: `Cannot load board: ${err.message}` } };
  }

  if (expectedRevision === undefined || expectedRevision === null || !Number.isSafeInteger(Number(expectedRevision))) {
    return { status: 400, body: { ok: false, error: 'expectedRevision (integer) is required' } };
  }
  if (Number(expectedRevision) !== board.version) {
    return {
      status: 409,
      body: { ok: false, error: `Revision mismatch: expected ${expectedRevision}, current is ${board.version}` },
    };
  }

  try {
    checkWritable(board, now);
    const actor = canonicalId(actorId);
    const agent = actor && board.agents.find((a) => canonicalId(a.id) === actor);
    if (!agent) {
      return { status: 403, body: { ok: false, error: `unknown agent: ${actorId}` } };
    }

    let result = null;
    if (action === 'brief') {
      result = createTaskBrief(board, actor, body.brief, now);
    } else if (action === 'ack') {
      const taskIds = Array.isArray(body.taskIds) ? [...new Set(body.taskIds.map(String))] : [];
      if (!taskIds.length) throw new Error('ACK requires non-empty taskIds');
      agent.boardAck = { event: 'board_ack', version: board.version, taskIds };
      appendLedger(board, { actor, action: 'ack', note: `v${board.version}: ${taskIds.join(',')}`, now });
      result = agent.boardAck;
    } else if (action === 'heartbeat') {
      if (!board.heartbeats || typeof board.heartbeats !== 'object') board.heartbeats = {};
      board.heartbeats[actor] = new Date(now).toISOString();
      const mins = Number.isFinite(body.leaseMinutes) && body.leaseMinutes > 0 ? body.leaseMinutes : 120;
      let renewed = 0;
      for (const t of board.tasks) {
        if (t && canonicalId(t.owner) === actor && !leaseExpired(t, now) && ['claimed', 'in_progress', 'blocked'].includes(t.status)) {
          t.leaseUntil = new Date(now + mins * 60000).toISOString();
          renewed += 1;
        }
      }
      appendLedger(board, { actor, action: 'heartbeat', note: `renewed=${renewed}`, now });
      result = { alive: true, renewed };
    } else if (action === 'claim') {
      const task = board.tasks.find((t) => t && t.id === body.taskId);
      if (!task) throw new Error(`unknown task: ${body.taskId}`);
      if (!agent.boardAck || agent.boardAck.event !== 'board_ack' || agent.boardAck.version !== board.version || !Array.isArray(agent.boardAck.taskIds) || !agent.boardAck.taskIds.includes(task.id)) {
        throw new Error(`${actor}: board ACK covering ${task.id} at revision ${board.version} required`);
      }
      if (!board.heartbeats || !board.heartbeats[actor]) {
        throw new Error(`${actor}: live heartbeat required before claim`);
      }
      if (task.status !== 'ready' && !(leaseExpired(task, now) && ['claimed', 'in_progress'].includes(task.status))) {
        throw new Error(`task ${task.id} in status ${task.status} cannot be claimed`);
      }
      const scope = Array.isArray(body.scope) && body.scope.length ? body.scope : task.scope;
      if (!Array.isArray(scope) || !scope.length || scope.some((s) => !canonicalScopeEntry(s))) {
        throw new Error('claim requires valid non-empty scope');
      }
      const clash = board.tasks.find((t) => t && t.id !== task.id && ['claimed', 'in_progress', 'review'].includes(t.status)
        && t.owner && canonicalId(t.owner) !== actor && !leaseExpired(t, now)
        && t.scope.some((p) => scope.some((q) => p === q || p.startsWith(q + '/') || q.startsWith(p + '/'))));
      if (clash) throw new Error(`scope overlaps active task ${clash.id} owned by ${clash.owner}`);
      const mins = Number.isFinite(body.leaseMinutes) && body.leaseMinutes > 0 ? body.leaseMinutes : 120;
      task.owner = actor;
      task.status = 'claimed';
      task.scope = scope.map(canonicalScopeEntry);
      task.leaseUntil = new Date(now + mins * 60000).toISOString();
      appendLedger(board, { actor, action: 'claim', taskId: task.id, from: 'ready', to: 'claimed', now });
      result = task;
    } else if (action === 'block') {
      const task = board.tasks.find((t) => t && t.id === body.taskId);
      if (!task) throw new Error(`unknown task: ${body.taskId}`);
      if (!['claimed', 'in_progress', 'review'].includes(task.status)) {
        throw new Error(`task ${task.id} in status ${task.status} cannot be blocked`);
      }
      if (agent.role !== 'team_lead' && canonicalId(task.owner) !== actor) {
        return { status: 403, body: { ok: false, error: `permission denied: ${actor} is neither team_lead nor owner of ${task.id}` } };
      }
      if (!body.reason || !String(body.reason).trim()) throw new Error('block requires non-empty reason');
      const prev = task.status;
      task.status = 'blocked';
      task.blocker = { reason: String(body.reason).trim(), blockedBy: actor, since: new Date(now).toISOString() };
      appendLedger(board, { actor, action: 'block', taskId: task.id, from: prev, to: 'blocked', note: task.blocker.reason, now });
      result = task;
    } else if (action === 'unblock') {
      const task = board.tasks.find((t) => t && t.id === body.taskId);
      if (!task) throw new Error(`unknown task: ${body.taskId}`);
      if (agent.role !== 'team_lead' && canonicalId(task.owner) !== actor) {
        return { status: 403, body: { ok: false, error: `permission denied: ${actor} is neither team_lead nor owner of ${task.id}` } };
      }
      if (!body.reason || !String(body.reason).trim()) throw new Error('unblock requires a non-empty reason');
      if (task.status !== 'blocked') throw new Error(`task ${task.id} is ${task.status}, not blocked`);
      task.status = 'ready';
      task.owner = null;
      task.leaseUntil = null;
      task.blocker = null;
      appendLedger(board, { actor, action: 'unblock', taskId: task.id, from: 'blocked', to: 'ready', note: String(body.reason).trim(), now });
      result = task;
    } else if (action === 'verdict') {
      result = submitVerdict(board, body.taskId, actor, { verdict: body.verdict, evidence: body.evidence }, now);
    } else if (action === 'confirm_done') {
      const task = board.tasks.find((t) => t && t.id === body.taskId);
      if (!task) throw new Error(`unknown task: ${body.taskId}`);
      if (agent.role !== 'team_lead') return { status: 403, body: { ok: false, error: 'only team_lead can confirm_done' } };
      if (canonicalId(task.owner) === actor) throw new Error('lead cannot self-confirm own task');
      if (task.status !== 'review') throw new Error(`task ${task.id} must be in review`);
      const verdicts = Array.isArray(task.verdicts) ? task.verdicts : [];
      const hasApprove = verdicts.some((v) => v && v.verdict === 'approve' && String(v.evidence || '').trim() && canonicalId(v.by) !== canonicalId(task.owner));
      const hasBlocker = verdicts.some((v) => v && (v.verdict === 'block' || v.verdict === 'request_changes'));
      if (!hasApprove || hasBlocker) {
        throw new Error('confirm_done requires at least one non-owner approve verdict with evidence and no unresolved block/request_changes');
      }
      task.status = 'done';
      task.confirmedBy = actor;
      task.confirmedAt = new Date(now).toISOString();
      appendLedger(board, { actor, action: 'confirm_done', taskId: task.id, from: 'review', to: 'done', now });
      result = task;
    } else {
      return { status: 400, body: { ok: false, error: `unknown action: ${action}` } };
    }

    if (action !== 'ack' && action !== 'heartbeat') {
      board.version = (board.version || 1) + 1;
    }
    saveBoard(board);
    return { status: 200, body: { ok: true, version: board.version, result, ledgerTail: (board.ledger || []).slice(-10) } };
  } catch (err) {
    if (err && (err.code === 'EROFS' || err.code === 'EACCES' || err.code === 'EPERM')) {
      return { status: 503, body: { ok: false, code: 'READ_ONLY_STORAGE', error: 'Storage is read-only; cannot persist board/ledger' } };
    }
    const status = /permission denied|unknown agent/.test(err.message) ? 403 : 422;
    return { status, body: { ok: false, error: err.message } };
  }
}

module.exports = function teamBoardActionHandler(req, res) {
  if (req.method !== 'POST') {
    res.statusCode = 405;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
    return;
  }
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
      return;
    }
    const resObj = handleBoardAction(body);
    res.statusCode = resObj.status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(resObj.body));
  });
};

module.exports.handleBoardAction = handleBoardAction;
