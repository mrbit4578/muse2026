'use strict';
/**
 * Untrusted Candidate Child Worker (Requirement 7 / TB4).
 * Spawned exclusively in a separate OS process (`spawnSync`) by
 * `trusted-harness/run-harness.cjs` so the trusted harness NEVER imports
 * candidate code into its own authoritative process.
 *
 * Accepts a JSON request on stdin, invokes candidate modules or boots
 * candidate `public/team.html` in a sandboxed `vm`, and writes JSON
 * observations to stdout for the trusted parent process to judge.
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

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

async function main() {
  const args = process.argv.slice(2);
  const candIdx = args.indexOf('--candidate');
  if (candIdx < 0 || !args[candIdx + 1]) {
    process.exit(2);
  }
  const candidateDir = path.resolve(args[candIdx + 1]);
  const rawStdin = fs.readFileSync(0, 'utf8');
  const req = JSON.parse(rawStdin);

  const candContract = require(path.join(candidateDir, 'team', 'contract', 'index.cjs'));
  const candBoard = require(path.join(candidateDir, 'team', 'lib', 'board.cjs'));

  if (req.action === 'probe_scope') {
    const canonResults = req.canonInputs.map((x) => candBoard.canonicalScopeEntry(x));
    const overlapResults = req.overlapPairs.map(([a, b]) => candBoard.scopeOverlap(a, b));
    process.stdout.write(JSON.stringify({ ok: true, canonResults, overlapResults }));
    return;
  }

  if (req.action === 'probe_lease_rfc3339') {
    const parsedTimes = req.timestamps.map((ts) => {
      const v = candBoard.parseRfc3339(ts);
      return Number.isFinite(v) ? v : null;
    });
    // Test expired lease non-resurrection and review/blocked anti-hijack
    const nowMs = Date.parse('2026-12-28T02:00:00Z');
    const b1 = {
      version: 1,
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
    process.stdout.write(JSON.stringify({
      ok: true,
      parsedTimes,
      renewed,
      transitionExpiredRejected,
      reviewHijackRejected,
      blockedHijackRejected,
    }));
    return;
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
          // Verify failed step was 100% atomic on liveCopy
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
    process.stdout.write(JSON.stringify({ ok: true, boardVerdicts, historyVerdicts }));
    return;
  }

  if (req.action === 'probe_strict_json') {
    const results = req.jsonCases.map((c) => {
      try {
        const val = candContract.parseJsonStrict(c.raw, c.options);
        return { id: c.id, ok: true, hasOwnProto: Object.prototype.hasOwnProperty.call(val || {}, '__proto__'), polluted: ({}).safe !== undefined };
      } catch (err) {
        return { id: c.id, ok: false, code: err && err.code ? err.code : 'UNKNOWN' };
      }
    });
    // Also test invalid UTF-8 buffer, maxDepth, and maxBytes
    let invalidUtf8Rejected = false;
    try { candContract.parseJsonStrict(Buffer.from([0x7B, 0x22, 0x61, 0x22, 0x3A, 0xFF, 0x7D])); } catch (_) { invalidUtf8Rejected = true; }
    let depthRejected = false;
    try { candContract.parseJsonStrict('['.repeat(34) + '0' + ']'.repeat(34), { maxDepth: 32 }); } catch (_) { depthRejected = true; }
    let sizeRejected = false;
    try { candContract.parseJsonStrict('{"x":"' + 'a'.repeat(300) + '"}', { maxBytes: 128 }); } catch (_) { sizeRejected = true; }
    process.stdout.write(JSON.stringify({ ok: true, results, invalidUtf8Rejected, depthRejected, sizeRejected }));
    return;
  }

  if (req.action === 'probe_canary_nonleak') {
    const canaryToken = req.canaryFull;
    const canaryShort = req.canaryShort;
    const badBoardObj = {
      version: 1,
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

    process.stdout.write(JSON.stringify({
      ok: true,
      parseRejected,
      validateRejected: valErrs.length > 0,
      dashPasteRejected: dashPaste.badge.startsWith('Live Data') && !dashPaste.errorHidden,
      dashFetchRejected: !dashFetch.badge.startsWith('Live Data ('),
      capturedText: captured.join('\n'),
      dashCorpus,
    }));
    return;
  }

  if (req.action === 'probe_property_suite') {
    // Run the trusted property logic injected via seeds against candidate contract
    const { runPropertySuite } = require(req.trustedOraclePath);
    const summary = runPropertySuite(candContract, {
      seeds: req.seeds,
      stepsPerSeed: req.stepsPerSeed,
      rootDir: candidateDir,
    });
    process.stdout.write(JSON.stringify({ ok: true, summary }));
    return;
  }

  throw new Error('Unknown worker action');
}

main().catch((err) => {
  process.stderr.write((err && err.code ? err.code : 'WORKER_ERROR') + '\n');
  process.exit(1);
});
