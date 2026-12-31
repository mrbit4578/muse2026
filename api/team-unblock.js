'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { unblockTask } = require('../team/lib/board.cjs');

function defaultLoadBoard(boardPath) {
  return JSON.parse(fs.readFileSync(boardPath, 'utf8'));
}

function defaultSaveBoard(boardPath, board) {
  const tmp = `${boardPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(board, null, 2), 'utf8');
  fs.renameSync(tmp, boardPath);
}

function handleUnblock(body, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const boardPath = options.boardPath
    || process.env.MUSE_TEAM_BOARD_PATH
    || path.join(__dirname, '..', 'team', 'board.json');
  const loadBoard = options.loadBoard || (() => defaultLoadBoard(boardPath));
  const saveBoard = options.saveBoard || ((b) => defaultSaveBoard(boardPath, b));

  const { taskId, actorId, reason } = body || {};
  if (!taskId || !actorId || !reason) {
    return { status: 400, body: { ok: false, error: 'taskId, actorId, and reason are required' } };
  }

  let board;
  try {
    board = loadBoard();
  } catch (err) {
    return { status: 404, body: { ok: false, error: `Cannot load board: ${err.message}` } };
  }

  try {
    const task = unblockTask(board, taskId, actorId, reason, now);
    saveBoard(board);
    return { status: 200, body: { ok: true, task, ledgerTail: (board.ledger || []).slice(-10) } };
  } catch (err) {
    if (err && (err.code === 'EROFS' || err.code === 'EACCES' || err.code === 'EPERM')) {
      return {
        status: 503,
        body: { ok: false, code: 'READ_ONLY_STORAGE', error: 'Storage is read-only; cannot persist board/ledger' },
      };
    }
    const status = /permission denied|unknown agent/.test(err.message) ? 403 : 422;
    return { status, body: { ok: false, error: err.message } };
  }
}

module.exports = function teamUnblockHandler(req, res) {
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
    const result = handleUnblock(body);
    res.statusCode = result.status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(result.body));
  });
};

module.exports.handleUnblock = handleUnblock;
