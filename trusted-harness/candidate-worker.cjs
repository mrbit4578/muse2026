'use strict';
/**
 * Untrusted Candidate Child Worker (P1-1 / Requirement 7 / TB4).
 *
 * Security boundary:
 *  - Spawned exclusively in a separate OS process by `trusted-harness/run-harness.cjs`.
 *  - NEVER receives `trustedOraclePath` or any path into `TRUSTED_ROOT`, and
 *    NEVER imports any trusted oracle/harness module.
 *  - Communicates strictly via plain JSON data frames (no functions, classes,
 *    getters, prototypes, or executable payloads). Every frame is validated in
 *    the trusted parent process via strict JSON + closed schema + seq/nonce.
 *  - Supports:
 *      (a) single-shot stdin/stdout mode (default)
 *      (b) `--ipc` persistent newline-delimited data-only RPC mode
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const vm = require('node:vm');

// Capture stdout.write before loading any untrusted candidate code.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);

const FORBIDDEN_REQUEST_KEYS = new Set([
  'trustedOraclePath',
  'trustedRoot',
  'oraclePath',
  'harnessPath',
]);

function makeElStub() {
  return {
    children: [],
    className: '',
    textContent: '',
    value: '',
    classList: {
      _s: new Set(),
      add(c) { this._s.add(c); },
      remove(c) { this._s.delete(c); },
      contains(c) { return this._s.has(c); },
    },
    _listeners: {},
    appendChild(c) { this.children.push(c); return c; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); return c; },
    addEventListener(ev, fn) { (this._listeners[ev] = this._listeners[ev] || []).push(fn); },
    fire(ev) { for (const fn of this._listeners[ev] || []) fn(); },
    get firstChild() { return this.children[0] || null; },
    text() { return [this.textContent, ...this.children.map((c) => c.text())].filter(Boolean).join(' | '); },
  };
}

async function evalDashboardInVm(candidateDir, payload) {
  const htmlPath = path.join(candidateDir, 'public', 'team.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const match = html.match(/<script>([\s\S]*)<\/script>/);
  if (!match) throw new Error('dashboard script missing');
  const script = match[1];

  const ids = [
    'data-source-badge',
    'status-summary',
    'alerts-list',
    'agents-list',
    'tasks-list',
    'board-json-input',
    'load-board-btn',
    'reset-board-btn',
    'last-updated',
    'loader-error',
  ];
  const els = {};
  for (const id of ids) els[id] = makeElStub();
  els['loader-error'].classList.add('hidden');

  const fixedNowMs = Date.parse(payload.now || '2026-12-28T01:00:00Z');
  const RealDate = Date;
  class FixedDate extends RealDate {
    static now() { return fixedNowMs; }
    constructor(...args) { super(...(args.length ? args : [fixedNowMs])); }
  }

  const defaultLiveBoard = JSON.stringify({
    version: 1,
    revision: 0,
    agents: [
      { id: 'mese.mrbit', role: 'team_lead' },
      { id: 'muse.h', role: 'member' },
    ],
    tasks: [
      {
        id: 'T-LIVE',
        title: 'Baseline live task',
        status: 'ready',
        owner: null,
        leaseUntil: null,
        project: 'project-1',
        scope: ['team/board.json'],
        history: [],
      },
    ],
  });
  const defaultRegistry = JSON.stringify({
    version: 1,
    teamLead: 'mese.mrbit',
    agents: [
      { id: 'mese.mrbit', role: 'team_lead' },
      { id: 'muse.h', role: 'member' },
    ],
    projects: [{ id: 'project-1', name: 'Project 1' }],
    rules: {
      leaseMinutes: 120,
      noClaimNoWork: true,
      productionNeedsOwnerApproval: true,
      secretsInRepo: false,
    },
  });

  const fetchImpl = async (url) => {
    const isReg = String(url).includes('registry.json');
    const body = isReg
      ? (payload.fetchRegistryRaw !== undefined ? payload.fetchRegistryRaw : defaultRegistry)
      : (payload.fetchBoardRaw !== undefined ? payload.fetchBoardRaw : defaultLiveBoard);
    return {
      ok: true,
      status: 200,
      text: async () => body,
      json: async () => JSON.parse(body),
    };
  };

  const sandbox = {
    document: {
      hidden: false,
      getElementById: (id) => els[id],
      createElement: () => makeElStub(),
      addEventListener: () => {},
    },
    fetch: fetchImpl,
    setInterval: () => 1,
    setTimeout: () => 1,
    clearTimeout: () => {},
    AbortController,
    Date: FixedDate,
  };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r));

  if (payload.pasteRaw !== undefined) {
    els['board-json-input'].value = payload.pasteRaw;
    els['load-board-btn'].fire('click');
  }

  return {
    badge: els['data-source-badge'].textContent,
    alerts: els['alerts-list'].text(),
    tasksText: els['tasks-list'].text(),
    errorText: els['loader-error'].textContent,
    errorHidden: els['loader-error'].classList.contains('hidden'),
  };
}

function rejectForbiddenRequestKeys(req) {
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    throw new Error('INVALID_REQUEST_OBJECT');
  }
  for (const k of Object.getOwnPropertyNames(req)) {
    if (FORBIDDEN_REQUEST_KEYS.has(k)) {
      throw new Error('FORBIDDEN_TRUSTED_PATH_KEY');
    }
  }
}

async function handleAction(candidateDir, candContract, candBoard, req) {
  rejectForbiddenRequestKeys(req);

  // Explicitly refuse any legacy request attempting to load an oracle inside worker
  if (req.action === 'probe_property_suite') {
    throw new Error('FORBIDDEN_ORACLE_IN_WORKER');
  }

  if (req.action === 'oracle_execute_op') {
    const board = JSON.parse(JSON.stringify(req.board));
    try {
      candContract.executeOperation(board, req.command);
      return { accepted: true, boardAfter: board, errorText: '' };
    } catch (err) {
      return {
        accepted: false,
        boardAfter: board,
        errorText: String((err && err.message) || '') + ' ' + String((err && err.code) || ''),
      };
    }
  }

  if (req.action === 'oracle_validate_board') {
    const errs = candContract.validateBoard(req.board, req.now);
    return { errors: Array.isArray(errs) ? errs.map(String) : ['INVALID_ERRORS_ARRAY'] };
  }

  if (req.action === 'oracle_replay_commands') {
    const board = JSON.parse(JSON.stringify(req.initialBoard));
    try {
      const replayed = candContract.replayCommands(board, req.commands);
      return { accepted: true, boardAfter: replayed };
    } catch (_) {
      return { accepted: false, boardAfter: null };
    }
  }

  if (req.action === 'oracle_parse_json_strict') {
    try {
      candContract.parseJsonStrict(req.raw, req.options);
      return { accepted: true };
    } catch (_) {
      return { accepted: false };
    }
  }

  if (req.action === 'oracle_scan_text') {
    return { detected: Boolean(candContract.scanText(req.text)) };
  }

  if (req.action === 'oracle_scan_json_value') {
    return { detected: Boolean(candContract.scanJsonValue(req.value)) };
  }

  if (req.action === 'oracle_parse_board_strict') {
    try {
      candContract.parseBoardStrict(req.raw, req.now);
      return { accepted: true, errorText: '' };
    } catch (err) {
      return {
        accepted: false,
        errorText: (err && err.message ? String(err.message) : '') + ' ' + JSON.stringify(err),
      };
    }
  }

  if (req.action === 'oracle_claim_task') {
    const board = JSON.parse(JSON.stringify(req.board));
    try {
      candContract.claimTask(board, req.taskId, req.agentId, req.now);
      return { accepted: true, errorText: '' };
    } catch (err) {
      return {
        accepted: false,
        errorText: (err && err.message ? String(err.message) : '') + ' ' + JSON.stringify(err),
      };
    }
  }

  if (req.action === 'probe_scope') {
    const canonResults = req.canonInputs.map((x) => candBoard.canonicalScopeEntry(x));
    const overlapResults = req.overlapPairs.map(([a, b]) => candBoard.scopeOverlap(a, b));
    return { canonResults, overlapResults };
  }

  if (req.action === 'probe_lease_rfc3339') {
    const parsedTimes = req.timestamps.map((ts) => {
      const v = candBoard.parseRfc3339(ts);
      return Number.isFinite(v) ? v : null;
    });
    const nowMs = Date.parse('2026-12-28T02:00:00Z');
    const b1 = {
      version: 1,
      revision: 0,
      agents: [{ id: 'mese.mrbit', role: 'team_lead' }, { id: 'muse.h', role: 'member' }, { id: 'muse.sro', role: 'member' }],
      tasks: [
        { id: 'T1', title: 'Expired claim', status: 'claimed', owner: 'muse.h', leaseUntil: '2026-12-28T01:00:00Z', scope: ['team/a.md'], history: [] },
        { id: 'T2', title: 'Review task', status: 'review', owner: 'muse.h', leaseUntil: '2026-12-28T01:00:00Z', scope: ['team/b.md'], handoff: { summary: 's', evidence: 'e', nextStep: 'n' }, history: [] },
        { id: 'T3', title: 'Blocked task', status: 'blocked', owner: 'muse.h', leaseUntil: '2026-12-28T01:00:00Z', scope: ['team/c.md'], history: [] },
      ],
    };
    const renewed = candBoard.heartbeat(b1, 'muse.h', nowMs, 60);
    let transitionExpiredRejected = false;
    try { candBoard.transition(b1, 'T1', 'muse.h', 'in_progress', null, nowMs); } catch (_) { transitionExpiredRejected = true; }
    let reviewHijackRejected = false;
    try { candBoard.claimTask(b1, 'T2', 'muse.sro', nowMs, 60); } catch (_) { reviewHijackRejected = true; }
    let blockedHijackRejected = false;
    try { candBoard.claimTask(b1, 'T3', 'muse.sro', nowMs, 60); } catch (_) { blockedHijackRejected = true; }
    return {
      parsedTimes,
      renewed,
      transitionExpiredRejected,
      reviewHijackRejected,
      blockedHijackRejected,
    };
  }

  if (req.action === 'probe_state_replay_atomicity') {
    const boardVerdicts = req.boardCases.map((c) => {
      const errs = candBoard.validateBoard(c.board, c.now);
      return { id: c.id, valid: errs.length === 0, joined: errs.join('; ') };
    });
    const historyVerdicts = req.historyCases.map((c) => {
      const liveCopy = JSON.parse(JSON.stringify(c.initialBoard));
      let liveOk = true;
      for (const cmd of c.commands) {
        const snap = JSON.stringify(liveCopy);
        try {
          candBoard.executeOperation(liveCopy, cmd);
        } catch (_) {
          liveOk = false;
          if (JSON.stringify(liveCopy) !== snap) {
            return { id: c.id, atomicFailure: true };
          }
          break;
        }
      }
      let replayOk = true;
      let replayed = null;
      const initSnap = JSON.stringify(c.initialBoard);
      const initCopy = JSON.parse(initSnap);
      try {
        replayed = candBoard.replayCommands(initCopy, c.commands);
      } catch (_) {
        replayOk = false;
      }
      const initUntouched = JSON.stringify(initCopy) === initSnap;
      const equivalent = liveOk === replayOk && (!liveOk || JSON.stringify(liveCopy) === JSON.stringify(replayed));
      return {
        id: c.id,
        ok: liveOk,
        replayOk,
        initUntouched,
        equivalent,
        finalTask: liveOk ? liveCopy.tasks[0] : null,
      };
    });
    return { boardVerdicts, historyVerdicts };
  }

  if (req.action === 'probe_strict_json') {
    const results = req.jsonCases.map((c) => {
      try {
        const val = candContract.parseJsonStrict(c.raw, c.options);
        return {
          id: c.id,
          ok: true,
          hasOwnProto: Object.prototype.hasOwnProperty.call(val || {}, '__proto__'),
          polluted: ({}).safe !== undefined,
        };
      } catch (err) {
        return { id: c.id, ok: false, code: err && err.code ? err.code : 'UNKNOWN' };
      }
    });
    let invalidUtf8Rejected = false;
    try { candContract.parseJsonStrict(Buffer.from([0x7B, 0x22, 0x61, 0x22, 0x3A, 0xFF, 0x7D])); } catch (_) { invalidUtf8Rejected = true; }
    let depthRejected = false;
    try { candContract.parseJsonStrict('['.repeat(34) + '0' + ']'.repeat(34), { maxDepth: 32 }); } catch (_) { depthRejected = true; }
    let sizeRejected = false;
    try { candContract.parseJsonStrict('{"x":"' + 'a'.repeat(300) + '"}', { maxBytes: 128 }); } catch (_) { sizeRejected = true; }
    return { results, invalidUtf8Rejected, depthRejected, sizeRejected };
  }

  if (req.action === 'probe_canary_nonleak') {
    const canaryToken = req.canaryFull;
    const canaryShort = req.canaryShort;
    const badBoardObj = {
      version: 1,
      revision: 0,
      agents: [{ id: 'mese.mrbit', role: 'team_lead' }],
      tasks: [{
        id: 'T-1',
        title: 'Task ' + canaryToken,
        status: 'ready',
        owner: canaryShort,
        leaseUntil: null,
        scope: ['team/board.json'],
        secretExtra: canaryToken,
      }],
    };
    const badBoardJson = JSON.stringify(badBoardObj);
    const captured = [];
    let parseRejected = false;
    try {
      candContract.parseBoardStrict(badBoardJson, '2026-12-28T00:00:00Z');
    } catch (err) {
      parseRejected = true;
      captured.push(String(err && err.message ? err.message : ''), JSON.stringify(err));
    }
    const valErrs = candBoard.validateBoard(badBoardObj, '2026-12-28T00:00:00Z');
    captured.push(...valErrs);

    const dashPaste = await evalDashboardInVm(candidateDir, { pasteRaw: badBoardJson });
    captured.push(dashPaste.badge, dashPaste.alerts, dashPaste.tasksText, dashPaste.errorText);

    const dashFetch = await evalDashboardInVm(candidateDir, { fetchBoardRaw: badBoardJson });
    captured.push(dashFetch.badge, dashFetch.alerts, dashFetch.tasksText, dashFetch.errorText);

    const dashCorpus = [];
    for (const dc of req.dashboardCases || []) {
      const obs = await evalDashboardInVm(candidateDir, { now: dc.now, pasteRaw: dc.rawJson });
      dashCorpus.push({ id: dc.id, obs });
    }

    return {
      parseRejected,
      validateRejected: valErrs.length > 0,
      dashPasteRejected: dashPaste.badge.startsWith('Live Data') && !dashPaste.errorHidden,
      dashFetchRejected: !dashFetch.badge.startsWith('Live Data ('),
      capturedText: captured.join('\n'),
      dashCorpus,
    };
  }

  throw new Error('UNKNOWN_WORKER_ACTION');
}

async function main() {
  const args = process.argv.slice(2);
  const ipcMode = args.includes('--ipc');
  const candIdx = args.indexOf('--candidate');
  if (candIdx < 0 || !args[candIdx + 1]) {
    process.exit(2);
  }
  const candidateDir = path.resolve(args[candIdx + 1]);

  const candContract = require(path.join(candidateDir, 'team', 'contract', 'index.cjs'));
  const candBoard = require(path.join(candidateDir, 'team', 'lib', 'board.cjs'));

  if (!ipcMode) {
    const rawStdin = fs.readFileSync(0, 'utf8');
    const req = JSON.parse(rawStdin);
    const result = await handleAction(candidateDir, candContract, candBoard, req);
    rawStdoutWrite(JSON.stringify({ ok: true, result }));
    return;
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let envelope;
    try {
      envelope = JSON.parse(line);
    } catch (_) {
      rawStdoutWrite(JSON.stringify({ seq: 0, nonce: '', ok: false, error: { code: 'BAD_IPC_REQUEST', message: 'Invalid JSON request' } }) + '\n');
      process.exit(1);
    }
    const seq = envelope && typeof envelope.seq === 'number' ? envelope.seq : 0;
    const nonce = envelope && typeof envelope.nonce === 'string' ? envelope.nonce : '';
    try {
      if (envelope.action === 'shutdown') {
        rawStdoutWrite(JSON.stringify({ seq, nonce, ok: true, result: { bye: true } }) + '\n');
        rl.close();
        return;
      }
      const result = await handleAction(candidateDir, candContract, candBoard, envelope);
      rawStdoutWrite(JSON.stringify({ seq, nonce, ok: true, result }) + '\n');
    } catch (err) {
      const code = err && typeof err.message === 'string' && /^[A-Z0-9_]+$/.test(err.message)
        ? err.message
        : 'WORKER_ACTION_ERROR';
      rawStdoutWrite(JSON.stringify({ seq, nonce, ok: false, error: { code, message: code } }) + '\n');
    }
  }
}

main().catch((err) => {
  const code = err && typeof err.message === 'string' && /^[A-Z0-9_]+$/.test(err.message)
    ? err.message
    : 'WORKER_ERROR';
  process.stderr.write(code + '\n');
  process.exit(1);
});
